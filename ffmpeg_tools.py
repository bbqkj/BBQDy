# -*- coding: utf-8 -*-
"""ffmpeg / ffprobe 定位与调用。"""
from __future__ import annotations

import os
import re
import subprocess

_NO_WINDOW = 0x08000000 if os.name == "nt" else 0


class FfmpegError(RuntimeError):
    pass


def clean_path(path: str) -> str:
    p = (path or "").strip().strip('"').strip("'")
    if not p:
        return "ffmpeg"
    p = os.path.expandvars(os.path.expanduser(p))
    if os.path.isdir(p):
        for name in ("ffmpeg.exe", "ffmpeg"):
            cand = os.path.join(p, name)
            if os.path.isfile(cand):
                return cand
    return p


def probe_of(ffmpeg: str, explicit: str = "") -> str:
    e = (explicit or "").strip().strip('"')
    if e:
        return e
    ffmpeg = clean_path(ffmpeg)
    d, base = os.path.split(ffmpeg)
    low = base.lower()
    if low.startswith("ffmpeg"):
        stem = base[6:]                     # .exe 或 空
        cand = os.path.join(d, "ffprobe" + stem)
        if os.path.isfile(cand):
            return cand
    return "ffprobe"


def run(binary: str, args, timeout: float = 600) -> str:
    """执行并返回 stderr（ffmpeg 的信息都在 stderr）。失败抛 FfmpegError。"""
    cmd = [binary] + [str(a) for a in args]
    try:
        p = subprocess.run(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=timeout,
            creationflags=_NO_WINDOW,
        )
    except FileNotFoundError:
        raise FfmpegError("找不到可执行文件：%s" % binary)
    except subprocess.TimeoutExpired:
        raise FfmpegError("ffmpeg 执行超时（%.0fs）" % timeout)

    err = (p.stderr or b"").decode("utf-8", "replace")
    if p.returncode != 0:
        raise FfmpegError((err.strip() or "ffmpeg 退出码 %d" % p.returncode)[-1600:])
    return err


def check(ffmpeg: str) -> tuple:
    """自检：返回 (ok, 版本信息或错误)。"""
    binary = clean_path(ffmpeg)
    try:
        p = subprocess.run([binary, "-version"], stdout=subprocess.PIPE,
                           stderr=subprocess.PIPE, timeout=15,
                           creationflags=_NO_WINDOW)
    except FileNotFoundError:
        return False, "找不到 ffmpeg：%s\n请填绝对路径，或确认已加入 PATH" % binary
    except Exception as e:                                  # noqa: BLE001
        return False, "调用失败：%s" % e
    out = (p.stdout or b"").decode("utf-8", "replace").splitlines()
    if p.returncode != 0 or not out:
        return False, (p.stderr or b"").decode("utf-8", "replace")[-400:]
    return True, out[0].strip()


_DUR_RE = re.compile(r"Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)")


def duration(ffprobe: str, ffmpeg: str, path: str) -> float:
    """时长（秒）。优先 ffprobe，失败退回解析 ffmpeg -i。"""
    try:
        p = subprocess.run(
            [ffprobe, "-v", "error", "-show_entries", "format=duration",
             "-of", "default=nw=1:nk=1", path],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            timeout=60, creationflags=_NO_WINDOW)
        txt = (p.stdout or b"").decode("utf-8", "replace").strip()
        if p.returncode == 0 and txt:
            return float(txt)
    except Exception:
        pass
    try:
        p = subprocess.run([ffmpeg, "-hide_banner", "-i", path],
                           stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                           timeout=60, creationflags=_NO_WINDOW)
        m = _DUR_RE.search((p.stderr or b"").decode("utf-8", "replace"))
        if m:
            return int(m.group(1)) * 3600 + int(m.group(2)) * 60 + float(m.group(3))
    except Exception:
        pass
    return 0.0
