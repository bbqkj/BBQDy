# -*- coding: utf-8 -*-
"""合成核心：把抖音图文/实况素材还原成网页真实播放节奏，并混入背景音乐。

还原的是网页真实播放行为（Chrome DevTools 实测）：
  单段（1 张图）：
    完整播放 → 300ms 淡出，露出「封面原图」→ 定格 → 400ms 淡入重播，周期 5506ms
  多段（2 张以上）：
    横向滑动切换（250ms slide），每段展示 = 本段视频时长 + 50ms，
    最后一段回到第一段是「瞬间切」（不滑动），一轮 = Σ(dur+50) − 250ms
  音乐与图片各自独立循环，成品时长 = max(图片一轮, 音乐)，谁短谁重头播
"""
from __future__ import annotations

import os
import re
import shutil
import tempfile
import time
import urllib.request

import ffmpeg_tools as FT

TMP_ROOT = os.environ.get("DY_MERGE_TMP") or os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "data", "tmp")

UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36")


class MergeError(RuntimeError):
    pass


# ---------------------------------------------------------------- 小工具
def _scale(w: int, h: int) -> str:
    return ("scale=%d:%d:force_original_aspect_ratio=decrease,"
            "pad=%d:%d:(ow-iw)/2:(oh-ih)/2,setsar=1" % (w, h, w, h))


def _fit(w: int, h: int, max_short: int = 1080, max_long: int = 1920):
    """成品分辨率封顶。抖音图文原图动辄 2160×2938，直接按原尺寸跑 libx264
    会慢 5~8 倍、成品 20Mbps（21 秒 57MB）。成品是给人看的视频，
    短边 1080 已经和抖音网页播放清晰度相当，既不糊也快。"""
    w, h = max(2, int(w or 720)), max(2, int(h or 1280))
    short, long_ = min(w, h), max(w, h)
    k = 1.0
    if max_short and short > max_short:
        k = min(k, max_short / float(short))
    if max_long and long_ * k > max_long:
        k = min(k, max_long / float(long_))
    w, h = int(round(w * k)) & ~1, int(round(h * k)) & ~1
    return max(2, w), max(2, h)


def safe_name(name: str, fallback: str = "douyin") -> str:
    """Windows 文件名消毒（脚本已按模板生成，这里只是兜底）：
    点号原样保留，只把文件名不支持的字符替换成空格。"""
    s = (name or "").strip()
    s = re.sub(r'[\\/:*?"<>|\x00-\x1f\x7f]', " ", s)
    s = re.sub(r"\s{2,}", " ", s).strip(" .")
    if not s or s in (".", ".."):
        s = fallback
    return s[:120]


def download(url: str, out: str) -> int:
    req = urllib.request.Request(url, headers={
        "User-Agent": UA,
        "Referer": "https://www.douyin.com/",
        "Accept": "*/*",
    })
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            code = getattr(r, "status", 200)
            if code != 200:
                raise MergeError("下载失败 %s %s" % (code, url[:80]))
            with open(out, "wb") as f:
                shutil.copyfileobj(r, f, 1024 * 256)
    except MergeError:
        raise
    except Exception as e:                                    # noqa: BLE001
        raise MergeError("下载失败 %s（%s）" % (url[:80], e))
    return os.path.getsize(out)


# ---------------------------------------------------------------- 片段构建
def build_base(ff: str, src: str, out: str, w: int, h: int) -> None:
    FT.run(ff, ["-y", "-i", src, "-frames:v", "1",
                "-vf", _scale(w, h) + ",format=yuv420p", out])


def build_segment(ff: str, d: str, cur: dict, base_png: str,
                  w: int, h: int, slot_ms: int,
                  fade_in_ms: int, fade_out_ms: int) -> str:
    """单段：底层 = 封面原图（静止），上层 = 本段视频，带淡出/淡入。"""
    S = slot_ms / 1000.0
    frames = max(1, round(S * 30))
    real_s = frames / 30.0
    out = os.path.join(d, "norm0.mp4")

    is_video = cur["isVideo"]
    played = min(cur["dur"] / 1000.0, S) if is_video else S
    rest = max(0.0, real_s - played)
    fo = min(fade_out_ms / 1000.0, rest)
    fi = min(fade_in_ms / 1000.0, played * 0.6)

    inputs = ["-loop", "1", "-framerate", "30", "-i", base_png]
    if is_video:
        inputs += ["-i", cur["f"]]
    else:
        inputs += ["-loop", "1", "-framerate", "30", "-i", cur["f"]]

    sc = _scale(w, h)
    if is_video:
        top = ("[1:v]%s,fps=30,setpts=PTS-STARTPTS,"
               "trim=start=0:end=%.3f,setpts=PTS-STARTPTS," % (sc, played))
        if fo > 0.02:
            top += "tpad=stop_mode=clone:stop_duration=%.3f," % fo
        top += "format=yuva420p"
        if fi > 0.02:
            top += ",fade=t=in:st=0:d=%.3f:alpha=1" % fi
        if fo > 0.02:
            top += ",fade=t=out:st=%.3f:d=%.3f:alpha=1" % (played, fo)
        top += "[top]"
    else:
        top = "[1:v]%s,fps=30,setpts=PTS-STARTPTS,format=yuva420p" % sc
        if fo > 0.02:
            top += ",fade=t=out:st=%.3f:d=%.3f:alpha=1" % (max(0.0, real_s - fo), fo)
        top += "[top]"

    fc = ("[0:v]%s,fps=30,setpts=PTS-STARTPTS,format=yuv420p[bot];%s;"
          "[bot][top]overlay=format=auto:shortest=0:eof_action=pass,"
          "trim=duration=%.3f,setpts=PTS-STARTPTS,fps=30,format=yuv420p[out]"
          % (sc, top, real_s))

    FT.run(ff, ["-y"] + inputs + [
        "-filter_complex", fc, "-map", "[out]", "-an",
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "20",
        "-pix_fmt", "yuv420p", "-r", "30", "-frames:v", str(frames), out])
    return out


def build_clip(ff: str, d: str, i: int, cur: dict, w: int, h: int,
               len_ms: int, cover_png: str) -> dict:
    """把一段素材 normalize 成固定规格片段，长度 len_ms（视频不足则定格末帧）。"""
    out = os.path.join(d, "clip%d.mp4" % i)
    real_s = max(0.2, len_ms / 1000.0)
    frames = max(1, round(real_s * 30))
    sc = _scale(w, h)

    if not cur["isVideo"]:
        FT.run(ff, ["-y", "-loop", "1", "-framerate", "30", "-i", cover_png,
                    "-vf", "%s,fps=30,trim=duration=%.3f,setpts=PTS-STARTPTS,format=yuv420p"
                    % (sc, real_s),
                    "-c:v", "libx264", "-preset", "veryfast", "-crf", "20",
                    "-pix_fmt", "yuv420p", "-r", "30", "-frames:v", str(frames), out])
        return {"file": out, "len": frames / 30.0}

    played = min(cur["dur"] / 1000.0, real_s)
    pad = max(0.0, real_s - played)
    vf = ("%s,fps=30,setpts=PTS-STARTPTS,trim=start=0:end=%.3f,setpts=PTS-STARTPTS"
          % (sc, played))
    if pad > 0.02:
        vf += ",tpad=stop_mode=clone:stop_duration=%.3f" % pad
    vf += ",trim=duration=%.3f,setpts=PTS-STARTPTS,format=yuv420p" % real_s

    FT.run(ff, ["-y", "-i", cur["f"], "-an", "-vf", vf,
                "-c:v", "libx264", "-preset", "veryfast", "-crf", "20",
                "-pix_fmt", "yuv420p", "-r", "30", "-frames:v", str(frames), out])
    return {"file": out, "len": frames / 30.0}


def build_slide_cycle(ff: str, d: str, clips, slide_s: float, fp: str = "") -> str:
    """用 xfade slideleft 把各段串成一轮（首尾由外层循环实现 = 瞬间切）。

    🔴 offset 必须用**每个 clip 的实际时长**，不能用理论 `len`：`-frames:v` 里算出来的
    帧数并不总能落满（源 fps 转换 + tpad 补帧都会少几帧），理论值偏大时 offset 会越过
    第一个片段的结尾 —— xfade 这时直接截在第一段末尾，**后面几段整段丢失**
    （2026-11-23 实测：3.333+2.700 两段拼出 3.100s，第二段只剩 1 帧）。
    """
    out = os.path.join(d, "cycle.mp4")
    inputs = []
    for c in clips:
        inputs += ["-i", c["file"]]

    lens = []
    for c in clips:
        real = FT.duration(fp, ff, c["file"]) if fp else 0.0
        lens.append(real if real > 0.05 else c["len"])

    fc = ""
    prev = "[0:v]"
    offset = 0.0
    n = len(clips)
    for k in range(1, n):
        offset += lens[k - 1] - slide_s
        offset = max(0.0, offset)
        tag = "[vout]" if k == n - 1 else "[x%d]" % k
        fc += ("%s[%d:v]xfade=transition=slideleft:duration=%.3f:offset=%.3f%s;"
               % (prev, k, slide_s, offset, tag))
        prev = tag
    fc = fc.rstrip(";")

    FT.run(ff, ["-y"] + inputs + ["-filter_complex", fc, "-map", "[vout]", "-an",
                                  "-c:v", "libx264", "-preset", "veryfast", "-crf", "20",
                                  "-pix_fmt", "yuv420p", "-r", "30", out])
    return out


# ---------------------------------------------------------------- 主流程
def synthesize(job: dict, ffmpeg: str = "ffmpeg", ffprobe: str = "",
               save_dir: str = "", log=None) -> str:
    log = log or (lambda *a: None)
    ff = FT.clean_path(ffmpeg)
    fp = FT.probe_of(ff, ffprobe)

    segs = job.get("segments") or []
    if not segs:
        raise MergeError("缺少 segments")
    # 素材可以是线上地址（url）也可以是**本地归档文件**（file）：
    # 本地那批是下载时就地归的素材，没必要再走一遍网络。
    music = job.get("music") or job.get("musicFile")
    if not music:
        raise MergeError("缺少背景音乐地址")

    total_ms = int(job.get("totalMs") or 0)
    begin_ms = int(job.get("beginMs") or 0)
    # 音乐时长必须是一个像样的毫秒值。以前调用方把「秒」当毫秒传（33），
    # atrim 出来只有 33ms，循环铺满后成品是一条全静音音轨 —— 而且是**成功**返回，
    # 只能靠人耳发现。宁可这里直接失败，让调用方看到「合成失败」。
    if total_ms < 500:
        raise MergeError("音乐时长不合理（totalMs=%sms，疑似把秒当毫秒传）" % total_ms)
    volume = job.get("volume", 100)
    try:
        volume = max(0.0, min(2.0, float(volume) / 100.0))
    except Exception:
        volume = 1.0
    fade_in_ms = int(job.get("fadeInMs") or 394)
    fade_out_ms = int(job.get("fadeOutMs") or 298)
    slot_ms = int(job.get("slotMs") or (5506 if len(segs) == 1 else 3100))
    name = safe_name(job.get("name"))

    os.makedirs(TMP_ROOT, exist_ok=True)
    d = tempfile.mkdtemp(prefix="job-", dir=TMP_ROOT)
    t0 = time.time()
    log("─── 新任务 ───")
    log("段数 %d ｜ 音乐 %dms ｜ 槽位 %dms ｜ 淡入/淡出 %d/%dms"
        % (len(segs), total_ms, slot_ms, fade_in_ms, fade_out_ms))

    try:
        # 1. 下载素材（给了本地 file 就直接用；只读，不改归档目录里的原文件）
        files = []
        for i, seg in enumerate(segs):
            is_video = seg.get("type") != "image"
            f = os.path.join(d, "seg%d.%s" % (i, "mp4" if is_video else "jpg"))
            local = seg.get("file")
            if local:
                if not os.path.isfile(local):
                    raise MergeError("素材不见了：%s" % local)
                f = local
                size = os.path.getsize(local)
            else:
                size = download(seg["url"], f)
            dur = int(round(FT.duration(fp, ff, f) * 1000)) if is_video else 0
            cover = None
            src_cover = seg.get("cover")
            if src_cover and src_cover != seg.get("url"):
                try:
                    cf = os.path.join(d, "cover%d.img" % i)
                    download(src_cover, cf)
                    cover = cf
                except Exception as e:                        # noqa: BLE001
                    log("  封面下载失败，改用视频首帧：%s" % str(e)[:60])
            files.append({"f": f, "isVideo": is_video, "dur": dur, "cover": cover})
            log("  seg%d %s %.0fKB dur=%dms 封面=%s"
                % (i, "video" if is_video else "image", size / 1024.0, dur,
                   "有" if cover else "无"))

        if job.get("musicFile"):
            music_file = job["musicFile"]
            if not os.path.isfile(music_file):
                raise MergeError("背景音乐不见了：%s" % music_file)
        else:
            music_file = os.path.join(d, "music.mp3")
            download(music, music_file)
        log("  音乐 %.0fKB" % (os.path.getsize(music_file) / 1024.0))

        # 2. 统一分辨率（封顶，见 _fit）
        w, h = _fit(int(segs[0].get("w") or 720), int(segs[0].get("h") or 1280),
                    int(job.get("maxShort") or 1080), int(job.get("maxLong") or 1920))
        log("  输出 %d×%d" % (w, h))

        # 3. 每段底层静止图 = 封面原图（只有视频段需要：淡出时露出底图；
        #    图片段自己就是底图，不必再转一张 PNG —— 那是白等一次全尺寸解码）
        bases = []
        for i, it in enumerate(files):
            if it["isVideo"]:
                p = os.path.join(d, "base%d.png" % i)
                build_base(ff, it["cover"] or it["f"], p, w, h)
                bases.append(p)
            else:
                bases.append(it["f"])

        # 4. 合成一轮
        SLIDE = 0.25
        # 图片段没有自身时长（抖音图文就是轮播）→ 按总时长把时间均分给每张图。
        # 以前对纯图片算出 300ms/张，一轮 0.466s 循环 45 遍，切换快得看不清；
        # 均分之后「一轮 ≈ 音乐时长」，成品时长和抖音那条也对上了。
        n_img = sum(1 for it in files if not it["isVideo"])
        img_ms = 0
        if n_img:
            vid_ms = sum(it["dur"] for it in files if it["isVideo"])
            img_ms = int(round(max(1200.0, min(8000.0,
                                              (total_ms - vid_ms) / float(n_img)))))
            log("  图片 %d 张 ｜ 每张 %.2fs（按音乐时长均分）" % (n_img, img_ms / 1000.0))

        if len(files) == 1 and not files[0]["isVideo"]:
            # 单张图：一条静止画面铺满整首音乐（不再走 5.5s 淡出循环）。
            # **这里刻意保留「跟音乐等长」**：一张图没有自身时长，抖音这类作品本来就是
            # "一张图放完一首歌"；静止画面 x264 压得极狠，不存在循环膨胀的问题。
            round_file = build_clip(ff, d, 0, files[0], w, h,
                                    max(total_ms, 1000), bases[0])
            log("  单图静态 %.3fs" % FT.duration(fp, ff, round_file))
        elif len(files) == 1:
            round_file = build_segment(ff, d, files[0], bases[0], w, h,
                                       slot_ms, fade_in_ms, fade_out_ms)
            log("  单段周期 %.3fs（播放 %dms + 封面定格 + 淡入淡出）"
                % (FT.duration(fp, ff, round_file), files[0]["dur"]))
        else:
            clips = []
            last = len(files) - 1
            for i, it in enumerate(files):
                if it["isVideo"]:
                    len_ms = max(400, it["dur"] - 200) if i == last else it["dur"] + 300
                else:
                    # 图片：可见时长 img_ms，最后一张后面没有下一段滑动，不用补重叠
                    len_ms = img_ms + (0 if i == last else int(round(SLIDE * 1000)))
                c = build_clip(ff, d, i, it, w, h, len_ms, bases[i])
                clips.append(c)
                log("  seg%d 片段 %.3fs（%s %dms%s）"
                    % (i, c["len"], "视频" if it["isVideo"] else "图片", it["dur"],
                       "，末段回跳前少 200ms" if (i == last and it["isVideo"]) else ""))
            round_file = build_slide_cycle(ff, d, clips, SLIDE, fp)
            log("  一轮 = %.3fs（横向滑动 250ms/次，末段回跳为瞬间切）"
                % FT.duration(fp, ff, round_file))

        # 5. 成品时长 = **一轮素材**（不再跟着音乐拉长）
        #    旧逻辑 max(一轮, 音乐)：bgm 几分钟、素材只有几秒时，`-stream_loop -1`
        #    会把这一轮循环铺满整首音乐 —— 内容重复十几遍，成片和磁盘一起膨胀
        #    （2026-11-23 口径：以图和视频的长度为基准，音乐长了剪掉尾部、不循环）。
        #    音乐比一轮**短**时仍然循环铺满（那种情况不浪费空间，也没必要静音）。
        cycle_ms = int(round(FT.duration(fp, ff, round_file) * 1000))
        T = cycle_ms / 1000.0
        log("  一轮 %dms / 音乐 %dms → 成品总时长 %.0fms（素材为准%s）"
            % (cycle_ms, total_ms, T * 1000,
               "，音乐尾部剪掉 %dms" % (total_ms - cycle_ms) if total_ms > cycle_ms else ""))

        # 6. 音乐只取需要的那段：比一轮长的剪掉尾部（不循环），比一轮短的留全长、
        #    交给下面的 -stream_loop 铺满。剪在这里而不是靠 -t，省一次整首音频的编码。
        keep_ms = min(total_ms, cycle_ms)
        music_trim = os.path.join(d, "music_trim.m4a")
        FT.run(ff, ["-y", "-i", music_file,
                    "-af", "atrim=start=%.3f:end=%.3f,asetpts=PTS-STARTPTS"
                    % (begin_ms / 1000.0, (begin_ms + keep_ms) / 1000.0),
                    "-c:a", "aac", "-b:a", "192k", "-ar", "44100", music_trim])

        out_file = os.path.join(d, name + ".mp4")
        FT.run(ff, ["-y",
                    "-stream_loop", "-1", "-i", round_file,
                    "-stream_loop", "-1", "-i", music_trim,
                    "-map", "0:v:0", "-map", "1:a:0",
                    "-af", "volume=%.3f" % volume,
                    "-c:v", "libx264", "-preset", "veryfast", "-crf", "20",
                    "-pix_fmt", "yuv420p",
                    "-c:a", "aac", "-b:a", "192k", "-ar", "44100",
                    "-t", "%.3f" % T,
                    "-movflags", "+faststart", out_file])

        # 7. 可选：额外存一份到指定目录
        final = out_file
        if save_dir and os.path.isdir(save_dir):
            try:
                target = os.path.join(save_dir, name + ".mp4")
                if os.path.abspath(target) != os.path.abspath(out_file):
                    shutil.copy2(out_file, target)
                    final = target
                    log("  已另存：%s" % target)
            except Exception as e:                            # noqa: BLE001
                log("  另存失败：%s" % str(e)[:120])

        log("  完成 %.2fMB ｜ 用时 %.1fs"
            % (os.path.getsize(out_file) / 1048576.0, time.time() - t0))
        return out_file
    except Exception:
        try:
            shutil.rmtree(d, ignore_errors=True)
        except BaseException:                              # noqa: BLE001
            pass
        raise
