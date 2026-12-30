#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
本地抖音式短视频库 —— 单文件后端（Python 标准库，无第三方依赖）

用法:
    python app.py                 # 启动，默认 http://127.0.0.1:8765
    python app.py --port 9000
    python app.py --rescan        # 启动后强制全量重扫

目录结构:
    app.py            后端
    config.json       数据源目录（支持软链接 / junction）
    data/library.db   SQLite 索引
    data/thumbs/      缩略图缓存
    static/           前端
"""
import argparse
import base64
import copy
import ctypes
import hashlib
import json
import mimetypes
import os
import random
import re
import shutil
import socket
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from ctypes import wintypes
from pathlib import Path
from urllib.parse import urlparse, parse_qs, unquote, quote, urlencode
import urllib.error
import urllib.request

BASE = Path(__file__).resolve().parent
DATA = BASE / "data"
THUMBS = DATA / "thumbs"
FIXDIR = DATA / "fix"
VARDIR = DATA / "variants"     # 转码压缩后的多分辨率版本（data/variants/<视频id>/<720p>.mp4，不写库目录）
DB_PATH = DATA / "library.db"
CFG_PATH = BASE / "config.json"
STATIC = BASE / "static"
WEBPC = BASE / "web-pc"     # PC 网页版（唯一前端；旧手机版 web 已删除）
AVA_DIR = DATA / "dyava"    # 从抖音抓下来的真实头像
BG_DIR = DATA / "dybg"      # 从抖音抓下来的主页背景图
IMG_DIR = DATA / "dyimg"    # 抖音作品封面缓存（图床认 Referer，必须本地代取）
FRAMEQ = DATA / "frameq"    # 「识别画面」时抓的那一帧（结果页顶部回显，最多留 200 张）
WALL_EXT = DATA / "wall_ext"  # 从系统直接拖进大屏的外部视频（不在本地库里，仅大屏播放用）

VIDEO_EXT = {".mp4", ".mov", ".m4v", ".mkv", ".webm", ".flv", ".avi", ".ts", ".wmv", ".mpg", ".mpeg"}
# 图文作品的原始素材：图片（抖音给的是 webp，**后缀原样保留**，不转码也不改名）
# 与背景音乐。它们不是独立作品，扫盘时按「同一前缀」归到一个图文作品里。
IMG_EXT = {".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp", ".avif", ".heic"}
# Windows 的注册表 mime 表常常没有 webp / avif / heic 等新格式（Python 3.9 实测
# mimetypes.guess_type('a.webp') 返回 ('', None)）→ 静态与图片接口按后缀兜底时会把
# .webp 回成 image/jpeg，浏览器按 MIME 解码失败什么都不显示（2026-12-25 纯图看不出来）。
for _ext, _mt in ((".webp", "image/webp"), (".avif", "image/avif"), (".heic", "image/heic"),
                  (".m4a", "audio/mp4"), (".aac", "audio/aac"), (".flac", "audio/flac"),
                  (".webm", "video/webm"), (".mkv", "video/x-matroska")):
    mimetypes.add_type(_mt, _ext)
AUD_EXT = {".mp3", ".m4a", ".aac", ".wav", ".ogg", ".flac"}
# 素材文件名 = `{作品名}_{序号}.{ext}` / `{作品名}_bgm.{ext}`；`{作品名}（合成）.mp4` 是旧版合成品
MAT_ORD_RE = re.compile(r"^(?P<base>.+)_(?P<n>\d+)$")
MAT_BGM_RE = re.compile(r"^(?P<base>.+)_bgm$")
MAT_MIX_RE = re.compile(r"^(?P<base>.+?)[（(]合成[）)]$")
# 移档同名冲突 → 用户确认重命名后加在文件名末尾（扩展名前）的短唯一后缀：
# `xxx_dup_a1b2c3.mp4`。6 位小写 hex（uuid4 前 6 位）。`_dup_` 前缀是刻意选的：
# 几乎不可能和正常命名（号 / 序号 / 文案）撞上，解析时整段剥掉即还原原名。
DUP_TAIL_RE = re.compile(r"_dup_[0-9a-f]{6}$", re.I)


def _undup_stem(stem):
    """剥掉移档重名冲突加的后缀 `_dup_xxxxxx`（没有就原样返回）"""
    return DUP_TAIL_RE.sub("", stem or "")


def _dup_file_name(name, sid):
    """`{原名}_dup_{6位hex}{扩展名}`（原名已带 `_dup_xxx` 就先换掉，不叠两层）"""
    stem, ext = os.path.splitext(name or "")
    return "%s_dup_%s%s" % (_undup_stem(stem), sid, ext)


SKIP_DIRS = {"$recycle.bin", "system volume information", "node_modules", ".git", "__pycache__",
             ".cache", "thumbs", "lost+found", "#recycle"}

# 这些目录名明显不是作者，别拿来当昵称
JUNK_AUTHOR = {"新建文件夹", "未命名文件夹", "新建文件夹(2)", "视频", "我的视频", "下载",
               "downloads", "download", "videos", "video", "dcim", "camera", "手机相册",
               "其他", "temp", "tmp", "testtmp", "dy4", "gooiedownloads", "googledownloads"}

# 首次启动默认不预置任何个人目录；在页面「配置」或 config.json 中按需添加数据源。
# folder_author: "always" = 每个子文件夹即一个作者；"auto" = 从文件名解析作者。
DEFAULT_ROOTS = []

DEFAULT_CFG = {
    "host": "127.0.0.1",
    "port": 8765,
    # 作品下载归档：根目录下按抖音号建子文件夹（下载器 / 油猴接入共用这套规则）
    "download_root": str(BASE / "downloads"),
    "download_quality": "max",     # max | 1080P | 720P | 540P
    "download_merge": True,        # 图文/多视频要不要顺便合成一份
    # 注：下载完**一律不动文件时间**。库里 `videos.ntime` 存文件名里的发布时间，
    # 「列表时间用发布还是用文件属性」是前端开关（localStorage dylib_tsrc），
    # 关掉就等于什么都不启用，所以这里没有对应配置项。
    "ffmpeg": "ffmpeg",            # 合成用的 ffmpeg（PATH 里有就直接写名字）
    "ffprobe": "",                 # 留空 = 由 ffmpeg 路径自动推导
    # 鼠标悬浮即播：列表卡片悬浮自动播放预览
    "hover_play": True,
    # 列表悬浮预览默认有声吗（默认静音；用户在预览里点播放/喇叭开声后记住这个选择）
    "hover_sound": False,
    # 大屏：鼠标悬浮格子时自动开声（同一时间只有一格有声，移开静音）
    "wall_hover_sound": True,
    "roots": [{"path": p, "name": os.path.basename(p.rstrip("\\/")), "folder_author": fa}
              for p, fa in DEFAULT_ROOTS],
}

# 抖音作品 id 有两种形态：
#   老式 1m4conev1e06q  —— 数字开头、后面全是小写字母/数字，13~20 位
#   新式 19 位纯数字
# 注意：文件名里的 10 位纯数字（1110061744）是抖音号/uid，不是作品 id。
AWEME_ALNUM = re.compile(r"^[0-9][0-9a-z]{10,19}$")
AWEME_NUM = re.compile(r"^\d{19}$")
AWEME_RE = AWEME_ALNUM                              # 兼容旧引用
NUM_RE = re.compile(r"^\d{3,}$")                    # 纯数字 user id
# 抖音号形态：3-30 位，字母数字 _ . -，且至少含一个字母（纯数字是 uid，不是抖音号）
DOUYIN_RE = re.compile(r"^(?=.*[A-Za-z])[A-Za-z0-9_.\-]{3,30}$")
# 纯数字的「抖音号 / uid」：6~15 位。文件名第一段的 0、1 这种是序号，不算。
NUMID_RE = re.compile(r"^\d{6,15}$")
TRAIL_RE = re.compile(r"\s*[\(\（]\d+[\)\）]\s*$")  # 末尾的 (1) (2)
# 日期形态（0512 / 20240512）：油猴脚本会用下载日期当前缀
DATE_RE = re.compile(r"^(?:(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])"
                     r"|(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01]))$")
# 抖音网页「右键另存」的默认名：@昵称-· 4月26日-文案
AT_NAME_RE = re.compile(r"^@([^\-·\s]{1,24})[\-·]")
# 下载归档的「尾部元数据块」：`…_文案[202611151128·669].mp4`
#   开头**必须**是 12 位发布时间（YYYYMMDDHHMM），无时间的块一律不认 —— 否则文案里
#   结尾的 `[2026]`、`[1.2w]` 会被当成元数据块吃掉。括号内只用 `·` 分隔，
#   **绝不能用 `_`**：parse_media 是按 `_` 切段的，一旦切开就剥不掉整块，
#   `[202611151128` 会污染文案、甚至被当成别的东西。
#   12 位数字只有在括号里才安全：段首是 `[`，`_is_aweme` 匹配不上（裸的 12 位纯数字
#   会被 `^[0-9][0-9a-z]{10,19}$` 当成作品 id）。
#   老格式里的 `赞` 前缀仍然认（早期测试文件），新增一律不写。
META_TAIL_RE = re.compile(r"\s*[\[［](?=\d{12}[·\]］]|赞)[^\]］]*[\]］]\s*$")


def _is_aweme(seg):
    """这一段像不像抖音作品 id"""
    s = (seg or "").strip()
    if not s or s.isdigit() and len(s) != 19:
        return False
    return bool(AWEME_ALNUM.match(s) or AWEME_NUM.match(s))


def _as_douyin(s):
    """这一段能不能当「抖音号 / uid」。

    纯数字 6~15 位（uid，如 62944111711）可以；
    字母数字混合（如 zhaixingguai88、0826Xxxzm）可以；
    **纯字母（Freyaaa、Limn）不认** —— 那多半是昵称，硬记成抖音号会污染跨目录归并。
    """
    s = (s or "").strip()
    if not s:
        return ""
    if NUMID_RE.match(s):
        return s
    if DOUYIN_RE.match(s) and re.search(r"\d", s):
        return s
    return ""


def _is_junk_dir(name):
    """目录名是不是「不是作者名」的那种"""
    n = (name or "").strip()
    if not n:
        return True
    low = n.lower()
    if low in SKIP_DIRS or low in JUNK_AUTHOR:
        return True
    if n.startswith("新建文件夹") or low.startswith("temp") or low.startswith("未命名"):
        return True
    if DATE_RE.match(n) or NUMID_RE.match(n):
        return True
    return False


def _is_junk_name(s):
    """文件名里的一段是不是「明显不是昵称」的（下载 / 视频 / 新建文件夹 这类）"""
    n = (s or "").strip()
    return bool(n) and (n.lower() in JUNK_AUTHOR or n.startswith("新建文件夹"))

SCAN = {"running": False, "total": 0, "done": 0, "phase": "空闲", "started": 0,
        "finished": 0, "added": 0, "updated": 0, "skipped": 0, "filled": 0, "error": "",
        # again：扫描中又收到扫描请求（下载落盘后的自动扫描最常撞上）——
        # 直接 return 会让刚下载的文件一直留在索引外，所以记一笔，这轮完立刻补一轮。
        "again": False}
# 上一轮的数据源 + 排除规则签名：改了排除就得重做失效检测，
# 否则目录 mtime 没变、miss=0，被排除的存量永远清不掉。
_SCAN_SIG = {"sig": None}

_cfg_lock = threading.Lock()
_fix = {}
_fix_lock = threading.Lock()
_thumb_sem = threading.Semaphore(3)
_thumb_lock = threading.Lock()


# ---------------------------------------------------------------- config / db

_CFG_CACHE = {"key": None, "cfg": None}
_CFG_LOCK = threading.Lock()


def load_cfg():
    """读配置。带一层「mtime+size」缓存：列表接口每个 item 都要问一次归档根目录，
    8 万级库里一次请求能读几十上百遍 config.json（实测占搜索耗时的 3%）。
    返回的是深拷贝，调用方随手改不会污染缓存 —— 要落盘仍然走 save_cfg。"""
    if CFG_PATH.exists():
        try:
            st = CFG_PATH.stat()
            key = (st.st_mtime_ns, st.st_size)
            with _CFG_LOCK:
                if _CFG_CACHE["key"] == key and _CFG_CACHE["cfg"] is not None:
                    return copy.deepcopy(_CFG_CACHE["cfg"])
            cfg = json.loads(CFG_PATH.read_text("utf-8"))
            cfg.setdefault("host", "127.0.0.1")
            cfg.setdefault("port", 8765)
            cfg.setdefault("roots", [])
            cfg.setdefault("download_root", DEFAULT_CFG["download_root"])
            cfg.setdefault("download_quality", DEFAULT_CFG["download_quality"])
            cfg.setdefault("download_merge", DEFAULT_CFG["download_merge"])
            cfg.setdefault("hover_play", DEFAULT_CFG["hover_play"])
            cfg.setdefault("hover_sound", DEFAULT_CFG["hover_sound"])
            cfg.setdefault("wall_hover_sound", DEFAULT_CFG["wall_hover_sound"])
            # 老配置里遗留的 download_fix_ctime（曾经会改文件创建时间）直接丢掉
            cfg.pop("download_fix_ctime", None)
            with _CFG_LOCK:
                _CFG_CACHE["key"] = key
                _CFG_CACHE["cfg"] = copy.deepcopy(cfg)
            return cfg
        except Exception:
            pass
    CFG_PATH.write_text(json.dumps(DEFAULT_CFG, ensure_ascii=False, indent=2), "utf-8")
    return json.loads(json.dumps(DEFAULT_CFG))


def save_cfg(cfg):
    CFG_PATH.write_text(json.dumps(cfg, ensure_ascii=False, indent=2), "utf-8")
    with _CFG_LOCK:
        _CFG_CACHE["key"] = None
        _CFG_CACHE["cfg"] = None


_WAL_ON = {"done": False}


def connect():
    conn = sqlite3.connect(DB_PATH, timeout=30)
    conn.row_factory = sqlite3.Row
    # journal_mode 只在进程内第一次连接时设：这条 PRAGMA 要拿**写锁**，启动后扫描/
    # 补全正在写的时候，每个请求都来一次会白排队（timeout=30 → 第一个请求能卡住几十秒，
    # 表现成「刚启动第一次打开作者列表超时」，2026-11-19）。库本身已经是 WAL，重复设无意义。
    if not _WAL_ON["done"]:
        conn.execute("PRAGMA journal_mode=WAL")
        _WAL_ON["done"] = True
    conn.execute("PRAGMA synchronous=NORMAL")
    # 排序/临时表走内存：系统盘满了会报 "database or disk is full"（2026-11-18 踩到）
    conn.execute("PRAGMA temp_store=MEMORY")
    return conn


def analyze_db(why=""):
    """给优化器更新索引统计（= MySQL 的 ANALYZE TABLE）。

    **必须做**：SQLite 不像 InnoDB 会自动维护统计（innodb_stats_persistent 自己采样），
    它没统计时只能退回内置猜测 —— 非唯一索引的等值查询一律假设只返回 10 行。于是
    `INDEXED BY idx_videos_missing (missing=0)` 和 `idx_videos_author (author=?)` 在优化器
    眼里都是「10 行」，平手时取了先命中的 missing 索引，实际每次要扫 4.4 万行。

    2026-11-17 实测：`/api/dy/review` 那条 SQL 因此跑了 207 秒（2920 个作者 × 全扫 videos）；
    跑完 ANALYZE 后同一句 SQL 0.05 秒，执行计划自动改走 idx_videos_author。
    所以「索引/数据量变了」之后都要再来一次，否则慢查询随时复发。
    """
    try:
        conn = connect()
        t = time.time()
        conn.execute("ANALYZE")
        conn.commit()
        conn.close()
        cost = time.time() - t
        if cost >= 0.5:
            print("[analyze] 更新统计 %.1fs%s" % (cost, (" · " + why) if why else ""), flush=True)
    except Exception as e:
        # 统计只影响快慢，不该因为它失败而中断扫描 / 启动
        print("[analyze] 跳过：%s" % e, flush=True)


def snapshot_db(keep=10):
    """给 library.db 留一份日快照（每天第一次启动时做），误删/误改可以从这里捞回来。

    备份在 data/backups/library-YYYYMMDD.db，保留最近 keep 份。
    """
    try:
        if not DB_PATH.exists():
            return
        bdir = DATA / "backups"
        bdir.mkdir(parents=True, exist_ok=True)
        dst = bdir / ("library-%s.db" % time.strftime("%Y%m%d"))
        if not dst.exists() or dst.stat().st_size < DB_PATH.stat().st_size:
            shutil.copy2(DB_PATH, dst)
        olds = sorted(bdir.glob("library-*.db"))
        for f in olds[:-keep]:
            try:
                f.unlink()
            except Exception:
                pass
    except Exception:
        pass


def init_db():
    DATA.mkdir(parents=True, exist_ok=True)
    THUMBS.mkdir(parents=True, exist_ok=True)
    FIXDIR.mkdir(parents=True, exist_ok=True)
    VARDIR.mkdir(parents=True, exist_ok=True)
    conn = connect()
    conn.executescript("""
    CREATE TABLE IF NOT EXISTS videos(
        id TEXT PRIMARY KEY,
        path TEXT UNIQUE NOT NULL,
        root TEXT,
        name TEXT,
        author TEXT,
        title TEXT,
        aweme TEXT,
        douyin TEXT,
        size INTEGER,
        mtime REAL,
        rnd INTEGER DEFAULT 0,
        added REAL,
        dur REAL,
        w INTEGER,
        h INTEGER,
        missing INTEGER DEFAULT 0,
        alt_ids TEXT DEFAULT '',
        ntime REAL DEFAULT 0,
        ndigg REAL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_videos_author ON videos(author);
    CREATE INDEX IF NOT EXISTS idx_videos_mtime ON videos(mtime);
    CREATE INDEX IF NOT EXISTS idx_videos_missing ON videos(missing);
    -- 内容判重第一步就是「同字节大小有哪些」：没这个索引要全表扫 8.6 万行（实测 500ms/次）
    CREATE INDEX IF NOT EXISTS idx_videos_size ON videos(size);
    -- 关键词搜索要把「多号共有文件」的 alt_ids 跟命中号比对：只有 5 千多行非空，
    -- 部分索引（author, alt_ids 覆盖）让整表扫 8.9 万行（37ms）变成扫索引（<1ms）
    CREATE INDEX IF NOT EXISTS idx_videos_alt ON videos(author, alt_ids)
        WHERE alt_ids IS NOT NULL AND alt_ids <> '';
    -- 转码压缩版本（多分辨率）：一个视频可有多档；文件放 data/variants/<vid>/<res>.mp4
    CREATE TABLE IF NOT EXISTS variants(
        vid TEXT NOT NULL,
        res TEXT NOT NULL,
        path TEXT NOT NULL,
        w INTEGER DEFAULT 0,
        h INTEGER DEFAULT 0,
        size INTEGER DEFAULT 0,
        dur REAL DEFAULT 0,
        added REAL DEFAULT 0,
        PRIMARY KEY(vid, res)
    );
    CREATE TABLE IF NOT EXISTS fav(
        id TEXT PRIMARY KEY,
        ts REAL
    );
    CREATE TABLE IF NOT EXISTS liked(
        id TEXT PRIMARY KEY,
        ts REAL
    );
    CREATE TABLE IF NOT EXISTS followed(
        author TEXT PRIMARY KEY,
        ts REAL
    );
    -- 「待更新」队列：油猴悬浮球右侧「加入追更」往这里塞号；
    -- 首页点一项 = 开本地主页 + 线上主页，然后从队列里删掉（看过就算处理过）
    CREATE TABLE IF NOT EXISTS watch(
        author TEXT PRIMARY KEY,
        ts REAL
    );
    CREATE TABLE IF NOT EXISTS history(
        id TEXT PRIMARY KEY,
        ts REAL,
        pos REAL DEFAULT 0,
        dur REAL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_history_ts ON history(ts);
    -- 自定义收藏夹（归档用）：一个收藏项最多归到一个夹，没记录 = 未分类
    CREATE TABLE IF NOT EXISTS collections(
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE,
        ord INTEGER,
        ts REAL
    );
    CREATE TABLE IF NOT EXISTS coll_items(
        vid TEXT PRIMARY KEY,
        coll_id INTEGER NOT NULL,
        ts REAL
    );
    CREATE INDEX IF NOT EXISTS idx_coll_items_coll ON coll_items(coll_id);
    -- 大屏面板：自定义的「无缝拼接多画面」面板（增删切换都在「大屏」页）
    --   layout：auto = 按视频个数自动排列；1/2/3/4/6/9 = 手动固定档位
    --   vids：面板里的本地作品 id 列表（JSON 数组，顺序即加入顺序，最多 9 个）
    CREATE TABLE IF NOT EXISTS wall_panels(
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL DEFAULT '',
        layout TEXT NOT NULL DEFAULT 'auto',
        vids TEXT NOT NULL DEFAULT '[]',
        geo TEXT NOT NULL DEFAULT '{}',
        sizes TEXT NOT NULL DEFAULT '{}',
        ord INTEGER NOT NULL DEFAULT 0,
        updated_at REAL NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS profiles(
        author TEXT PRIMARY KEY,
        sec_uid TEXT,
        dy_id TEXT,
        nickname TEXT,
        signature TEXT,
        avatar_file TEXT,
        avatar_remote TEXT,
        follower INTEGER DEFAULT 0,
        following INTEGER DEFAULT 0,
        likes INTEGER DEFAULT 0,
        works INTEGER DEFAULT 0,
        ip_loc TEXT,
        age INTEGER DEFAULT 0,
        gender TEXT,
        city TEXT,
        raw TEXT,
        fail INTEGER DEFAULT 0,
        fail_reason TEXT,
        review INTEGER DEFAULT 0,
        review_reason TEXT,
        bg TEXT,
        verify TEXT,
        school TEXT,
        cover_color TEXT,
        live INTEGER DEFAULT 0,
        secret INTEGER DEFAULT 0,
        follow_status INTEGER DEFAULT 0,
        mix_count INTEGER DEFAULT 0,
        favoriting INTEGER DEFAULT 0,
        updated_at REAL
    );
    """)
    cols = {r[1] for r in conn.execute("PRAGMA table_info(videos)")}
    if "douyin" not in cols:
        conn.execute("ALTER TABLE videos ADD COLUMN douyin TEXT")
    # manual=1：作者是人工归档的，重新扫描/重解析时不许覆盖
    if "manual" not in cols:
        conn.execute("ALTER TABLE videos ADD COLUMN manual INTEGER DEFAULT 0")
    # ord：拖拽排序用的手动顺序（NULL = 没拖过，排在拖过的后面）
    if "ord" not in cols:
        conn.execute("ALTER TABLE videos ADD COLUMN ord INTEGER")
    # alt_ids：文件名里出现过**多个抖音号**（`zkhyy99 1314yaoyaomei (13).mp4`，
    # 同一个人的几个号被下载脚本合并在一起）时，把除 author 外的号都记在这，
    # JSON 数组；单号文件留空。多账号关联（同人异号切换 / 共有作品）靠它溯源。
    if "alt_ids" not in cols:
        conn.execute("ALTER TABLE videos ADD COLUMN alt_ids TEXT DEFAULT ''")
    # ntime：文件名尾部元数据块里的**发布时间**（`[202611151128·669]` → 时间戳）。
    # 0 = 文件名里没有（老文件 / 详情没给）。它只是从文件名读出来的缓存，丢了也不怕：
    # 重新扫盘会从名字里再解析一遍。列表「时间用发布还是用文件属性」由前端开关决定。
    if "ntime" not in cols:
        conn.execute("ALTER TABLE videos ADD COLUMN ntime REAL DEFAULT 0")
    # ndigg：文件名元数据块里的**点赞数**（`[202611151128·669]` → 669），下载那一刻的快照。
    # 和 ntime 一样只是从文件名读出来的缓存，0 = 没有（老文件 / 下载时确实没赞）。
    if "ndigg" not in cols:
        conn.execute("ALTER TABLE videos ADD COLUMN ndigg REAL DEFAULT 0")
    # album：图文作品的素材清单（JSON）。纯图片 / 图文带视频段的作品**不再合成 mp4**，
    # 原图 + 背景音乐原样落盘，由本地播放器还原轮播。一行代表一个作品，
    # 素材（`_1.webp` `_2.webp` `_3.mp4` `_bgm.mp3`）都挂在这一行下面，
    # 不再各自变成一条作品（以前「作品 2」就是素材和成品各算一条）。
    # 空字符串 = 普通视频作品。
    if "album" not in cols:
        conn.execute("ALTER TABLE videos ADD COLUMN album TEXT DEFAULT ''")
    # 老库补列：wall_panels.geo = 自定义排列下每个播放框的归一化位置/大小 + 宽高比
    wcols = {r[1] for r in conn.execute("PRAGMA table_info(wall_panels)")}
    if wcols and "geo" not in wcols:
        conn.execute("ALTER TABLE wall_panels ADD COLUMN geo TEXT NOT NULL DEFAULT '{}'")
    # sizes：勾了「记住自定义大小」时，手动放大/缩小过的视频记住它相对舞台宽度的占比
    # （JSON：{vid: {"w": 0.42}}）。之后点任意规则排列（自动/档位），记住过大小的视频按记忆大小
    # 摆成一簇（大的居中、小的放外围），没设定过的视频按档位规则在四周排。
    if wcols and "sizes" not in wcols:
        conn.execute("ALTER TABLE wall_panels ADD COLUMN sizes TEXT NOT NULL DEFAULT '{}'")
    # hidden：自定义排列下被拖进右上角卡牌库隐藏的视频 id 列表（JSON 数组）；拖回舞台 / 换回框时移出
    if wcols and "hidden" not in wcols:
        conn.execute("ALTER TABLE wall_panels ADD COLUMN hidden TEXT NOT NULL DEFAULT '[]'")
    # trims：每个视频在大屏里的播放起止点（JSON：{vid: {"s": 起, "e": 止}}），播到止点自动回起点循环
    if wcols and "trims" not in wcols:
        conn.execute("ALTER TABLE wall_panels ADD COLUMN trims TEXT NOT NULL DEFAULT '{}'")
    # feats：勾选为「精选」的视频 id 列表（JSON 数组）：点排列时优先把更大的播放框让给它们
    if wcols and "feats" not in wcols:
        conn.execute("ALTER TABLE wall_panels ADD COLUMN feats TEXT NOT NULL DEFAULT '[]'")
    conn.execute("""CREATE TABLE IF NOT EXISTS person_links(
        a TEXT NOT NULL, b TEXT NOT NULL, manual INTEGER DEFAULT 0, PRIMARY KEY(a, b))""")
    # 主动断开过的同人异号对（用户口径：关联是机器按文件名/关联边推的，但人也能断）。
    # 存**规范化后的无序对**（_unlink_pair）；rebuild_person_links 见到这里的对不再连回去。
    # 在主页「＋加关联账号」重新关联同一对时清掉；改名/改号/删号时跟着迁/清。
    conn.execute("""CREATE TABLE IF NOT EXISTS person_unlinks(
        a TEXT NOT NULL, b TEXT NOT NULL, ts REAL DEFAULT 0, PRIMARY KEY(a, b))""")
    # 历史签名集：签名被新值替换时，把被换下的旧签名记在这里（当前签名仍只在 profiles.signature）。
    # 只存旧值、不设上限（作者不会频繁改签名）；同一文本一条，ts = 最近一次被换下来的时间。
    # 作者 key 改名/改号/合并时跟着迁（_sig_hist_move），删号/清资料时一起清。
    conn.execute("""CREATE TABLE IF NOT EXISTS profile_sigs(
        author TEXT NOT NULL, sig TEXT NOT NULL, ts REAL DEFAULT 0,
        PRIMARY KEY(author, sig))""")
    # manual = 1 是用户在主页「＋ 加关联账号」手动加的，rebuild 不许冲掉
    pc = {r[1] for r in conn.execute("PRAGMA table_info(person_links)")}
    if "manual" not in pc:
        conn.execute("ALTER TABLE person_links ADD COLUMN manual INTEGER DEFAULT 0")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_videos_douyin ON videos(douyin)")
    # 作品 id 判重：arch_index / _dup_row_of_aweme 每次都按 aweme 取行。
    # 没索引时 8.7 万行全表扫（油猴切一条作品就付一次），2026-12-05 补上。
    conn.execute("CREATE INDEX IF NOT EXISTS idx_videos_aweme ON videos(aweme)")
    # 点赞/收藏/关注三个表的拖拽排序列
    for tb in ("fav", "liked", "followed"):
        c = {r[1] for r in conn.execute(f"PRAGMA table_info({tb})")}
        if "ord" not in c:
            conn.execute(f"ALTER TABLE {tb} ADD COLUMN ord INTEGER")
        # info：抖音线上作品（dy_<id>）标记时存的快照（标题/昵称/封面/链接），
        # 有了它「我的点赞/收藏」不用连抖音也能把线上作品摆出来
        if "info" not in c:
            conn.execute(f"ALTER TABLE {tb} ADD COLUMN info TEXT")
    # 老库补列（抖音主页那一排信息 + 补全失败标记 + 接口里白给的那几个）
    pcols = {r[1] for r in conn.execute("PRAGMA table_info(profiles)")}
    for c, t in (("ip_loc", "TEXT"), ("age", "INTEGER DEFAULT 0"),
                 ("gender", "TEXT"), ("city", "TEXT"),
                 ("fail", "INTEGER DEFAULT 0"), ("fail_reason", "TEXT"),
                 # review / review_reason：游客接口没查到 —— 留着等登录接口复核（待细查），
                 # 不是「待人工」。两个状态分开记，前端各显示各的。
                 ("review", "INTEGER DEFAULT 0"), ("review_reason", "TEXT"),
                 ("bg", "TEXT"), ("verify", "TEXT"), ("school", "TEXT"),
                 ("cover_color", "TEXT"), ("live", "INTEGER DEFAULT 0"),
                 ("secret", "INTEGER DEFAULT 0"), ("follow_status", "INTEGER DEFAULT 0"),
                 ("mix_count", "INTEGER DEFAULT 0"), ("favoriting", "INTEGER DEFAULT 0"),
                 ("uid", "TEXT"), ("short_id", "TEXT"),
                 # new_id：账号改过抖音号时的新号（旧号留在 dy_id/key 不变）。
                 # 主页抖音号显示新号，后面挂淡色徽章备注旧号（old_id → new_id）。
                 ("new_id", "TEXT DEFAULT ''"),
                 # old_id：**改号前的旧抖音号**（key 已经改成新号了，旧号只留这一列作备注）。
                 # 两个方向都要支持，但都只是备注、**都不是身份**：
                 #   · 抖音号栏填新号 → key 迁成新号，旧号进 old_id（2026-11-20 用户口径：
                 #     「旧号 old_example 对应的新号是 new_example」——这是**同一个号改名**，
                 #     不能当成多出来的一个账号挂进「同人异号」）；
                 #   · 新抖音号栏填新号 → key 不动，新号进 new_id（老路子）。
                 ("old_id", "TEXT DEFAULT ''"),
                 # gone=1：抖音线上已经注销（主页接口回 user_deleted / 「账号已经注销」）。
                 # sec_uid 照存（账号曾经存在，再查也不会变），作者页挂「线上已注销」徽章，
                 # 补全时不再反复重试这个人。
                 ("gone", "INTEGER DEFAULT 0"),
                 # nf=1：人工查无 —— 人工确认过这个号在抖音查不到（号错/注销搜不出/
                 # 纯本地人）。批量补全、补缺字段、待细查、待补计数全部跳过，
                 # 作者页挂「人工查无」徽章；人工补全弹窗里可一键取消。
                 ("nf", "INTEGER DEFAULT 0"),
                 # note：人工补全弹窗里的「自定义备注」。只人工写、自动补全不碰
                 # （save_profile 不含此列），顶部搜索和作者筛选都能按备注搜到人。
                 ("note", "TEXT DEFAULT ''")):
        if c not in pcols:
            conn.execute(f"ALTER TABLE profiles ADD COLUMN {c} {t}")
    conn.commit()
    conn.close()


# ---------------------------------------------------------------- name parsing

def clean_title(s):
    if not s:
        return ""
    s = s.replace("_", " ")
    s = re.sub(r"\s+", " ", s).strip()
    return s


def read_sidecar(path_real):
    """读取同名 .json 里的作者 / 文案（兼容 f2、TikTokDownloader 等常见结构）"""
    j = os.path.splitext(path_real)[0] + ".json"
    if not os.path.exists(j):
        return None, None
    try:
        with open(j, "r", encoding="utf-8", errors="ignore") as f:
            data = json.load(f)
    except Exception:
        return None, None

    found = {}

    def walk(node, depth=0):
        if depth > 4:
            return
        if isinstance(node, dict):
            for k, v in node.items():
                lk = str(k).lower()
                if lk in ("nickname", "author_name", "authorname", "username", "unique_id"):
                    if isinstance(v, str) and v.strip() and "author" not in found:
                        found["author"] = v.strip()
                if lk in ("desc", "description", "caption", "video_caption", "title", "video_title"):
                    if isinstance(v, str) and v.strip() and "title" not in found:
                        found["title"] = v.strip()
                walk(v, depth + 1)
        elif isinstance(node, list):
            for v in node[:5]:
                walk(v, depth + 1)

    walk(data)
    return found.get("author"), found.get("title")


def _ancestor_author(path_real, root_real):
    """文件名认不出来时，沿父目录往上找第一个不像「垃圾目录」的名字当作者。

    例：dy4\\____jing\\新建文件夹 (杂)\\新建文件夹\\00222G.mp4 → `____jing`
    """
    root_abs = os.path.abspath(root_real)
    d = os.path.dirname(path_real)
    for _ in range(8):
        if not d or len(d) <= len(root_abs) or os.path.normcase(d) == os.path.normcase(root_abs):
            break
        pname = os.path.basename(d)
        if not _is_junk_dir(pname):
            return _dy_unwrap(pname) if "[" in pname else pname
        nd = os.path.dirname(d)
        if nd == d:
            break
        d = nd
    return None


def parse_media(path_real, root_real, folder_author="auto"):
    """返回 (author, title, aweme, douyin)。

    覆盖库里实际存在的几种命名（油猴脚本 / 手动改名 / 各种下载器）：

      1. `{ID}_{昵称}_{作品id}_{文案}_{#话题}`   —— 油猴脚本默认命名
         （ID 是剪贴板里手抄的那串数字，通常**没有**，有就一定在最左边；
           它可能是抖音号，也可能是数字 ID，真正的抖音号以接口抓到的 unique_id 为准）
      2. `{昵称}_{作品id}_{文案}`                    —— 没抓 ID 前缀
      3. `{作品id}_{文案}`
      4. `{日期}_{昵称}` / `{ID}_{昵称}` / 单段 `{昵称或ID}`
      5. 文件名实在认不出 → 沿祖先目录往上找作者名（跳过「新建文件夹」这类）

    优先级：同名 json > 文件名 > 上级文件夹名 > 祖先目录 > 空
    folder_author: always 用文件夹名当作者 / auto 仅当文件名与文件夹同名 / never 不用
    """
    fname = os.path.basename(path_real)
    stem = _undup_stem(os.path.splitext(fname)[0])   # 移档改名后缀 `_dup_xxx` 不算名字一部分
    # 老下载器格式标记：文件名以 ` (n)` 结尾。这种文件名里 ` (n)` 前面的**整串**
    # 就是一个抖音号 —— 号本身可以带下划线和点（Kitty_7830 / kitty_Enqi / Sweet_yu /
    # ting0228_），绝不能按 _ 拆成「号_昵称」（2026-11-15 用户确认：拆开就是把一个号
    # 认成两个人）。模板格式（油猴复制）带短 id 段，不适用本规则。
    old_fmt = bool(re.search(r"\s*[\(（]\d+[\)）]\s*$", stem) or stem != stem.rstrip())
    base = TRAIL_RE.sub("", stem).strip()
    # 下载归档的尾部元数据块（[发布时间·赞N]）先整块剥掉，再按 `_` 切身份段：
    # 它只承载归档信息，不是作者/作品 id 的一部分，留着会把文案尾巴弄脏。
    base = META_TAIL_RE.sub("", base).strip()
    # 下载落盘对尾点号用 [] 包壳（[ZiXin221.]，规避 Windows 静默截尾点）；
    # 文件名/整串在这里剥壳还原成真号（壳内串必须以 . 结尾才剥，元数据块等
    # 其它 [] 段不受影响）。
    base = _dy_unwrap(base)
    # 空格分隔的**多号文件**：`L_yx513 94638547531 (1).mp4`、
    # `965135209 98887114651 ___xhhdhrkggff (1).mp4`。
    # 用户口径（2026-11-19）：文件名里空格分段的每一段整串都是一个号，
    # 这种文件**归属于这几个号**，主号取第一段。
    # 老代码会挑其中一段当号、另一段当昵称，取到的是第二段 —— 一扫描就把
    # author 改成错的号（`[35188057180][ljq_00000]` 整组被改成 ljq_00000）。
    # 要求**每段都是纯号字符**才认多号：`大王 她们说臣妾祸国殃民` 这种空格属于文案。
    _sp = [x.strip() for x in base.split(" ") if x.strip()]
    if len(_sp) >= 2 and all(re.match(r"^[A-Za-z0-9_.\-]+$", x) for x in _sp):
        k = _dy_unwrap(_sp[0])
        if k:
            # 沿用既有约定（审计用例 lbs333_ 那条）：author = 第一段，
            # douyin 字段记第二段（并列号），这样 alt_ids 之外还有一处能看出是双号
            return k, None, None, _dy_unwrap(_sp[1]) or k
    parent = os.path.dirname(path_real)
    at_root = os.path.normcase(parent) == os.path.normcase(os.path.abspath(root_real))

    s_author, s_title = read_sidecar(path_real)

    author, title, aweme, douyin = None, None, None, None
    # 号位壳 `[Liuuu_6]` / `[ZiXin221.]`（_dy_wrap 落的盘）：**整段先摘出来再按 `_` 切**，
    # 否则壳里那条下划线会把号切成 `[Liuuu` + `6]`，两个残段都不像号，号就丢了。
    shell = ""
    ms = re.match(r"^\[([^\[\]]{1,40})\](?=[_\s]|$)", base)
    if ms and re.match(r"^[A-Za-z0-9_.\-]+$", ms.group(1)):
        shell = ms.group(1)
        rest = base[ms.end():].lstrip("_")
    else:
        rest = base
    segs = [x.strip() for x in rest.split("_")]
    if shell:
        segs = [shell] + segs
    if segs:
        segs[0] = _dy_unwrap(segs[0])    # 文件名首段 = 号位：剥尾点壳
    live = [x for x in segs if x]           # 去掉连续下划线造成的空段
    # 文件名以下划线开头有两种含义，必须分开：
    #   ① 整串只剩一段（`_SinYo (1).mp4`）→ 这个下划线是**抖音号本身的一部分**
    #      （号就叫 `_SinYo`），2026-11-14 事故就是把它当分隔符吃掉，库里的号全错；
    #   ② 有多段（`_昵称_作品id_文案`）→ 油猴模板的「空 ID」占位，不能加回来。
    # 单段时把**前导**下划线补回来（`_SinYo`），**尾部**下划线也要补回来 ——
    # `ting0228_ (163).mp4` 的号就叫 `ting0228_`（用户有些目录不支持特殊符号，
    # 会把号里的字符替换成 _ 这类），2026-11-15 用户纠错：把尾巴当模板空段丢掉，
    # `ting0228_` 就被认成了毫无关联的 `ting0228`。只有多段时尾部 _ 才是模板空段。
    if len(live) == 1:
        lead = len(rest) - len(rest.lstrip("_"))
        trail = len(rest) - len(rest.rstrip("_"))
        live = ["_" * lead + live[0] + "_" * trail]

    # ---- 0) 空格分隔的 `{抖音号} {昵称}`（另一款下载器的命名）
    #        以及抖音网页「右键另存」出来的 `@昵称-· 4月26日-文案`
    preset = False
    if len(live) == 1:
        one = live[0]
        m = AT_NAME_RE.match(one)
        if m:
            author = (m.group(1) or "").strip() or None
            title = clean_title(one) or None
            live, segs, preset = ([author] if author else []), [], True
        elif " " in one:
            tk = [x for x in one.split(" ") if x]
            if len(tk) >= 2:
                # 纯数字那串（6~15 位）是 uid，剩下的才是昵称：
                # `yzy728xu 28677952692` / `46449342519 zhaixingguai88`
                num = next((x for x in tk if NUMID_RE.match(x)), None)
                if num:
                    douyin = num
                    # 剩下的取第一个「不是纯数字」的当昵称（`L_yx513 94638547531`）。
                    # 但 1~2 位的纯字母数字段是整理时的**分组记号**（`… 3m (1).mp4` /
                    # `… 1j (9).mp4`）：`343904733 1127475986 3m` 是两个号 + 记号，
                    # 记号当昵称会造出 3m/1j 假作者、还被 refresh_alt_ids 当号推假关联
                    # （2026-11-18 用户指定归属处理）。记号跳过；没有真昵称就用第一个号。
                    pick = next((t for t in tk if t != num and not t.isdigit()
                                 and not (len(t) <= 2
                                          and re.fullmatch(r"[0-9A-Za-z]{1,2}", t))), None)
                    author = pick or num
                elif _as_douyin(tk[0]):
                    douyin = tk[0]
                    author = " ".join(tk[1:]).strip() or tk[0]
                else:
                    author = tk[0]
                title = clean_title(one) or None
                live, segs, preset = ([author] if author else []), [], True

    # ---- 1) 找作品 id
    # 从右往左找：`{ID}_{昵称}_{作品id}_{文案}` 里最左边那串 ID 也可能符合作品 id 形态，
    # 取最靠右的那段才不会把 ID 误当作品 id。
    idx = None
    if not preset and len(live) >= 2:
        for i in range(len(segs) - 1, -1, -1):
            if _is_aweme(segs[i]):
                idx = i
                break

    if preset:
        pass
    elif idx is not None:
        aweme = segs[idx]
        before = [x for x in segs[:idx] if x]
        after = segs[idx + 1:]
        if len(before) >= 2:
            joined = "_".join(before)
            dotted = ".".join(before)
            # 模板 `${ID}_${昵称}_…` 里 ID 本身带尾下划线（号就叫 ting0228_）→
            # 拼出来是 `ting0228__婷不秃`，第 2 段是空段。segs[1]=='' 就是这个信号：
            # ID = 第一段 + 一个尾下划线（2026-11-15 婷不秃事故：号被吃成昵称 key）。
            if (len(segs) > 1 and segs[1] == "" and segs[0] == before[0]
                    and not re.search(r"[\u4e00-\u9fa5]", before[0])
                    and DOUYIN_RE.match(before[0] + "_")):
                author = douyin = before[0] + "_"
            # 「整串其实是一个抖音号」：号本身带下划线（Jessie_880818、L_J030706），
            # 机械按 _ 切会把号拆成「昵称 + 尾巴」——author 变成尾巴数字、号还丢了，
            # 补全时拿个残缺的号去搜，就抓错人（2026-11-14 SinYo 事故）。
            # 只在两条强信号下合并（都不是「昵称」该有的样子）：
            #   ① 最后一段是纯数字（880818 / 25）—— 昵称极少是纯数字；
            #   ② 第一段只有 1~2 个字符（L / __）—— 明显是号码被下划线截断。
            # 「数字uid_昵称」模板（62944111711_Fery5670）第一段是纯数字 uid，绝不合并。
            # ① 老下载器把号里的 `.` 洗成了 `_`：`kk6.25` → `kk6_25`。
            #    **不再自动还原**（2026-11-15 用户纠错：Liuuu_6 / Hhhxx_821 这些真号
            #    就是下划线，被拼成 Liuuu.6 / Hhhxx.821 后永远查不到）——文件名字符串
            #    原样当号，点↔下划线的歧义交给补全流程：联想按互换版当**查询变体**
            #    找卡，验号仍只认 dy_id 与文件名原样一字不差，对不上进待细查。
            elif (not NUMID_RE.match(before[0])
                  and not re.search(r"[\u4e00-\u9fa5]", joined)
                  and (NUMID_RE.match(before[-1])
                       # 首段只有 1~2 个字符、且昵称那段带数字 → 号被下划线截断（L_J030706）。
                       # 纯字母的短前缀（e_Dayuu 里的 e）不当号，那多半是下载器标记。
                       or (len(before[0]) <= 2 and not before[0].isdigit()
                           and re.search(r"\d", before[-1])))
                  and DOUYIN_RE.match(joined)):
                author = douyin = joined
            else:
                # 号位原本就是 `{号}_{昵称}`：**原样用下划线拼回**，绝不把下划线换成点
                # （2026-11-19 Liuuu_6 事故：`".".join` 把号拼成 Liuuu.6，跟档案里的
                # Liuuu_6 对不上，下载归档就挂到昵称名下了。硬规则：文件名字符串原样
                # 就是抖音号，不做点号还原）。
                head = "_".join(before[:-1])
                douyin = None if DATE_RE.match(head) else (_as_douyin(head) or None)
                author = before[-1] or before[0]
        elif len(before) == 1:
            one = before[0]
            if DATE_RE.match(one):
                pass                             # 日期前缀（下载归档的 日期_作品ID_标题），不是作者
            elif NUMID_RE.match(one):
                author = douyin = one            # 纯数字 6+ 位：没昵称，用它当作者 key
            elif one.isdigit():
                pass                             # `1_` `0_` 这种是序号，不是作者
            else:
                author = one
                douyin = _as_douyin(one) or None
        # 文案：作品 id 后面全部（含 #话题）
        tail = " ".join(x for x in after if x)
        title = clean_title(tail) or None
    else:
        # ---- 2) 没有作品 id：整串当作者 / 抖音号
        # 老下载器格式 `X (n).mp4` 且 X 不含空格：整串 X 就是一个抖音号。
        # 号本身可以带下划线/点（Kitty_7830、kitty_Enqi、Sweet_yu、ting0228_、
        # Emma_yu.），机械按 _ 拆会把一个号认成「号 + 昵称」两个人 —— 全库 579 组
        # 9371 条文件曾因此挂错 key（2026-11-15 用户确认这是标准格式）。
        # 不含中文（抖音号不会有中文）、不含短 id 段（那是模板格式）、不含 15 位以上
        # 长数字（那是作品 id 残段）；含空格的是多号文件，走下面的既有逻辑。
        if (old_fmt and len(live) >= 1 and " " not in base
                and not re.search(r"[\u4e00-\u9fa5]", base)
                and not re.search(r"1[0-9a-z]{12}", base)
                and not re.search(r"\d{15,}", base)):
            # 整串就是抖音号，**原样保留**（含 _ / . / 尾下划线），不做点号还原 ——
            # 2026-11-15 用户纠错：Liuuu_6 被拼成 Liuuu.6，真号永远查不到。
            one = base
            author = one
            douyin = _as_douyin(one) or (
                one if re.search(r"[_.\d]", one) and DOUYIN_RE.match(one) else None)
            title = None
        elif (len(segs) > 1 and segs[0] and segs[1] == ""
              and not re.search(r"[\u4e00-\u9fa5]", segs[0])
              and _idlike(segs[0] + "_")):
            # 模板 `${ID}_${昵称}_…`：ID 本身带尾下划线（号就叫 ting0228_）→
            # 拼出来 `ting0228__婷不秃` 中间出现空段。ID = 第一段 + 一个尾下划线。
            author = douyin = segs[0] + "_"
            title = None
        else:
            # 空格分隔的**多号文件名**（老下载器 `号1 号2 (n).mp4`）：每个空格段整串
            # 就是一个号，**绝不能再按 _ 拆**。2026-11-15 lbs333 事故：`lbs333_`
            # 被 `_` 拆成 `lbs333`，正好撞上另一个真账号 lbs333（3cho）→ 抓错人，
            # 而且 key 永远改不回 lbs333_（用户人工改抖音号也没用）。
            if old_fmt and " " in base and not re.search(r"[\u4e00-\u9fa5]", base):
                tokens = [t for t in base.split(" ") if t]
            else:
                # 先把「不含中文但含空格」的段再拆开：`{昵称} {uid}` / `{uid} {昵称}` 这类命名
                tokens = []
                for x in live:
                    if " " in x and not re.search(r"[\u4e00-\u9fa5]", x):
                        tokens += [t for t in x.split(" ") if t]
                    else:
                        tokens.append(x)
            cand = [x for x in tokens if not x.startswith("#") and not x.startswith("@")
                    and not _is_junk_name(x)]
            # 油猴脚本的 ID 只会出现在最左边两段：
            #   `{剪贴板ID}_{昵称}_…`（有就一定是第 1 段）或 `{昵称}_{数字ID}_…`
            # 再往后的数字是文案 / 话题 / 序号，一律不当 ID。
            num = None
            for x in cand[:2]:
                if NUMID_RE.match(x):
                    num = x
                    break
            if num and len(cand) >= 2:
                # 纯数字那串是 uid：`L_yx513 94638547531` / `46449342519 zhaixingguai88`
                douyin = num
                others = [x for x in cand if x != num and not x.isdigit()]
                author = "_".join(others) if others else (cand[0] if cand[0].isdigit() else num)
            elif len(cand) == 1:
                author = cand[0]
                # 单段文件名就是用户手抄/下载器写下的那串号：带下划线、点或数字的
                # 直接当抖音号（`_SinYo`、`Jessie_880818`）。纯字母又没分隔符的仍不认，
                # 免得把纯昵称当号污染跨目录归并。
                douyin = _as_douyin(cand[0]) or (
                    cand[0] if re.search(r"[_.\d]", cand[0]) and DOUYIN_RE.match(cand[0])
                    else None)
            elif len(cand) >= 2:
                rest = [x for x in cand if not DATE_RE.match(x)] or cand
                if len(rest) == 1:
                    # 日期被滤掉只剩一段（yiyi1_0111 (1)）：当普通作者名
                    author = rest[0]
                    douyin = _as_douyin(rest[0]) or None
                elif _as_douyin(rest[0]) and not _as_douyin(rest[1]):
                    # `tmbaobao9 CttY08`：前面那串像抖音号，后面才是昵称
                    douyin, author = rest[0], rest[1]
                else:
                    # 昵称 = 第一个「不是纯数字」的段（跳过日期、序号、uid、抖音号）
                    parts2 = [x for x in rest if not x.isdigit()] or rest
                    nick = parts2[0]
                    # `L_J030706` / `YTao_Endlesslo`：前缀太短基本是「昵称里带下划线」被拆开，拼回去
                    if len(nick) <= 3 and len(parts2) > 1 and len(parts2[1]) <= 20:
                        nick = nick + "_" + parts2[1]
                    author = nick
                    douyin = _as_douyin(author) or None
            title = clean_title(" ".join(live)) or None

    # 解析出「下载」「视频」这种容器名一律不算作者（先记着，实在没别的再退回它）
    junk_author = None
    if author and _is_junk_name(author):
        junk_author, author = author, None

    # ---- 3) 文件夹名当作者（dy4 这种一人一目录的）
    if not author and not at_root and folder_author != "never":
        pname = os.path.basename(parent)
        pname = _dy_unwrap(pname) if "[" in pname else pname   # 号目录的尾点壳
        if not _is_junk_dir(pname):
            if folder_author == "always":
                author = pname
            else:
                pn, sn = pname.lower(), stem.lower()
                if sn.startswith(pn) or pn in sn:
                    author = pname
            if not douyin and _as_douyin(pname or ""):
                douyin = pname          # 文件夹名像抖音号（纯数字 uid / kk6.25 这种）也认

    # ---- 4) 仍认不出：沿祖先目录找
    if not author:
        author = _ancestor_author(path_real, root_real)

    # ---- 5) 只剩抖音号时，用抖音号当作者 key（至少能归到一起）
    if not author and douyin:
        author = douyin

    # ---- 6) 实在没别的，退回那个容器名（宁可归错一组，也好过散成上千个未知）
    if not author and junk_author:
        author = junk_author

    if not title:
        title = clean_title(base) or fname

    if s_author:
        author = s_author
    if s_title:
        title = s_title
    else:
        # 文件名里没有文案（老命名格式 `_SinYo (1).mp4`）时，兜底出来的「标题」
        # 其实就是号/昵称本身 —— 几十条全叫同一个号，页面上看着像「文案被改成
        # 了抖音号」。这种情况当**没有文案**，前端会退回显示完整文件名，
        # 每条都靠 (1)(2) 序号区分。同名 json 里带的文案是真数据，不在这里清。
        if title and (_norm_key(title) == _norm_key(author)
                      or _norm_key(title) == _norm_key(douyin)):
            title = None

    return author, title, aweme, douyin



# ---------------------------------------------------------------- author crossfill

def crossfill():
    """扫描后的离线互填，不访问抖音：

    1) 同一个抖音号在别的目录解析出过昵称 → 补上没有作者的那条
    2) 同一个作者在别的文件里解析出过抖音号 → 补上没抖音号的那条
       （例：`Freyaaa_xxx` 没前缀，`62944111711_Freyaaa_xxx` 有前缀，同一个人）
    """
    conn = connect()
    try:
        n = conn.execute("""
            UPDATE videos SET author = (
                SELECT v2.author FROM videos v2
                WHERE v2.douyin = videos.douyin
                  AND v2.author IS NOT NULL AND v2.author <> ''
                LIMIT 1
            )
            WHERE (author IS NULL OR author = '')
              AND douyin IS NOT NULL AND douyin <> ''
        """).rowcount
        m = conn.execute("""
            UPDATE videos SET douyin = (
                SELECT v2.douyin FROM videos v2
                WHERE v2.author = videos.author
                  AND v2.douyin IS NOT NULL AND v2.douyin <> ''
                LIMIT 1
            )
            WHERE (douyin IS NULL OR douyin = '')
              AND author IS NOT NULL AND author <> ''
              AND EXISTS (SELECT 1 FROM videos v3
                          WHERE v3.author = videos.author
                            AND v3.douyin IS NOT NULL AND v3.douyin <> '')
        """).rowcount
        conn.commit()
        n += m
    except Exception as e:
        print("[crossfill]", e, flush=True)
        n = 0
    finally:
        conn.close()
    return max(n, 0)


# ---------------------------------------------------------------- scanning

def walk_media(root_path):
    """递归遍历，跟随软链接 / junction，带环路保护"""
    seen = set()
    stack = [root_path]
    while stack:
        d = stack.pop()
        try:
            real = os.path.realpath(d)
        except OSError:
            continue
        key = os.path.normcase(real)
        if key in seen:
            continue
        seen.add(key)
        try:
            it = os.scandir(d)
        except OSError:
            continue
        with it:
            for e in it:
                try:
                    if e.is_dir(follow_symlinks=True):
                        n = e.name
                        if n.startswith(".") or n.lower() in SKIP_DIRS:
                            continue
                        stack.append(e.path)
                    elif e.is_file(follow_symlinks=True):
                        if os.path.splitext(e.name)[1].lower() in VIDEO_EXT:
                            yield e.path
                except OSError:
                    continue


# ---------------------------------------------------------------- 目录缓存
# 扫描慢的真凶是「每个文件都 stat 一次」：8.7 万个文件 = 近 20 万次 syscall，
# 机械盘上单次 0.6ms，一轮就是两分钟。改成按**目录**判断：
#   dirs 表存每个目录的 mtime + 文件名清单 + 子目录名，
#   目录 mtime 没变（里面没新建/删除/改名）就直接拿清单用，一个文件都不 stat。
# 参考同类向量检索服务的 ingest 思路：258k 文件 161s → 0.9s。
# 盲区跟那边一样：原地覆盖同名文件不会改目录 mtime，靠「全量重扫」兜底。

_DIRS = {"loaded": False, "map": {}, "touched": set()}
# 缓存格式版本：清单里开始收「图文素材」（`_1.webp` `_bgm.mp3`）之后，
# 老缓存里的 files 只有视频文件。版本对不上就把 dirs 表整个丢掉重枚举一次，
# 否则增量扫描永远看不见老目录里的图片，图文作品全靠用户手动「全量重扫」才出来。
_DIRS_VER = "2"


def _dirs_load():
    if _DIRS["loaded"]:
        return
    conn = connect()
    conn.execute("CREATE TABLE IF NOT EXISTS dirs("
                 "path TEXT PRIMARY KEY, mtime REAL, files TEXT, subs TEXT)")
    conn.execute("CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, v TEXT)")
    row = conn.execute("SELECT v FROM kv WHERE k='dirs_ver'").fetchone()
    if not row or (row[0] or "") != _DIRS_VER:
        conn.execute("DELETE FROM dirs")
        conn.execute("INSERT OR REPLACE INTO kv(k,v) VALUES('dirs_ver',?)", (_DIRS_VER,))
        conn.commit()
        print("[scan] 目录缓存升级（v%s）：下次扫描重枚举全部目录" % _DIRS_VER, flush=True)
    for r in conn.execute("SELECT path, mtime, files, subs FROM dirs"):
        try:
            _DIRS["map"][r["path"]] = (float(r["mtime"] or 0),
                                       json.loads(r["files"] or "[]"),
                                       json.loads(r["subs"] or "[]"))
        except Exception:
            pass
    conn.commit()
    conn.close()
    _DIRS["loaded"] = True


def _dirs_flush():
    """只把本轮真正枚举过的目录写回库（全命中时一条都不写）"""
    if not _DIRS["touched"]:
        return
    conn = connect()
    conn.execute("CREATE TABLE IF NOT EXISTS dirs("
                 "path TEXT PRIMARY KEY, mtime REAL, files TEXT, subs TEXT)")
    rows = []
    for d in _DIRS["touched"]:
        mt, files, subs = _DIRS["map"][d]
        rows.append((d, mt, json.dumps(files, ensure_ascii=False),
                     json.dumps(subs, ensure_ascii=False)))
    conn.executemany("INSERT INTO dirs(path,mtime,files,subs) VALUES(?,?,?,?) "
                     "ON CONFLICT(path) DO UPDATE SET mtime=excluded.mtime, "
                     "files=excluded.files, subs=excluded.subs", rows)
    conn.commit()
    conn.close()
    _DIRS["touched"].clear()


def root_excludes(root, items):
    """把配置里的「排除目录」归一成 (前缀元组, 裸名元组)。

    支持三种写法：
      · 绝对路径 <媒体目录>            → 前缀匹配那一棵子树
      · 相对路径 2024\\旧片            → 拼在数据源根目录下，前缀匹配
      · 只写一个目录名 已删除          → **任意深度**按目录名匹配（配置页就是这么写的）
    前缀项都带尾分隔符，用 startswith 判断就不会把「dyn2」误当成「dyn」的子目录。
    裸名单独放一份，遍历时按 basename 比对 —— 只拼成 root/名字 会导致
    「配了排除却没生效」（用户 2026-11-17 报的就是这个）。
    """
    out, names = [], []
    for s in items or []:
        s = str(s or "").strip().strip('"')
        if not s:
            continue
        s = os.path.expandvars(os.path.expanduser(s)).replace("/", os.sep)
        bare = s.strip(os.sep)
        if os.path.isabs(s):
            cand = [s]
        elif os.sep in bare:
            cand = [os.path.join(root, bare)]       # 带层级的相对路径：只认这一处
        else:
            cand = []                               # 单段名字：交给 names 任意深度匹配
            if bare and bare.lower() not in names:
                names.append(bare.lower())
        for c in cand:
            # 两种写法都留着：realpath（junction / 8.3 短名解析后）和普通 abspath。
            # 遍历时的基准串是配置里那个路径，未必等于 realpath（临时目录就是短名），
            # 只留一种会出现「配了排除但没生效」。
            forms = [os.path.abspath(c)]
            try:
                forms.append(os.path.realpath(c))
            except OSError:
                pass
            for f in forms:
                k = os.path.normcase(f).rstrip("\\/") + os.sep
                if k not in out:
                    out.append(k)
    return tuple(out), tuple(names)


def _excl_matcher(root, excl):
    """返回 skip(path) -> bool：判断某个路径要不要整棵子树跳过。

    excl 是 `root_excludes()` 的 (前缀, 裸名)；根目录自己永远不跳
    （排除名叫 "dyn" 的目录不该把整个数据源 dyn 干掉）。
    """
    pre, names = (excl if excl else ((), ()))
    rootk = os.path.normcase(root).rstrip("\\/")

    def skip(p):
        if not pre and not names:
            return False
        k = os.path.normcase(p).rstrip("\\/")
        if k == rootk:
            return False
        if names:
            # 裸名要匹配「根目录以下任意一层」：只看 basename 的话，
            # 传进来的是文件路径（…\已删除\a.mp4）就永远匹配不上，
            # prune 也就认不出这行属于被排除的目录（2026-11-17 踩到）。
            rel = k[len(rootk):].lstrip("\\") if k.startswith(rootk) else k
            if any(seg in names for seg in rel.split("\\") if seg):
                return True
        return any((k + os.sep).startswith(x) for x in pre)

    return skip


def _scan_scope(roots):
    """把 roots（配置行 dict，或老式的纯路径字符串）归一成 [(根, skip)]。

    skip(path) 为真 = 这个路径落在某个数据源目录里、但被排除规则挡掉了。
    """
    out = []
    for r in roots or []:
        if isinstance(r, dict):
            p, exc = r.get("path"), r.get("exclude")
        else:
            p, exc = r, None
        p = (p or "").strip()
        if not p:
            continue
        out.append((p, _excl_matcher(p, root_excludes(p, exc))))
    return out


def _excluded_from_scan(path, scope):
    """这个路径是不是「在数据源目录里、却被排除规则挡住」，永远不会被扫到。"""
    k = os.path.normcase(path)
    for root, skip in scope:
        rk = os.path.normcase(os.path.abspath(root)).rstrip("\\/")
        if k == rk or k.startswith(rk + os.sep):
            return bool(skip(path))
    return False


def excl_check(root, items, cap=200000):
    """配置页「检查」用：只遍历目录，看看排除规则到底命中了几个目录。

    配了排除却没反应是最容易糊涂的地方（名字写错一层、路径是绝对但盘符不同），
    所以直接把命中的目录名回给前端看。
    """
    root = os.path.expandvars(os.path.expanduser(str(root or "").strip().strip('"')))
    if not root or not os.path.isdir(root):
        return {"ok": False, "error": "数据源目录不存在", "n": 0, "hits": []}
    excl = root_excludes(root, items)
    if not excl[0] and not excl[1]:
        return {"ok": True, "n": 0, "dirs": 0, "hits": [], "empty": True}
    skip = _excl_matcher(root, excl)
    hits, dirs, stack = [], 0, [root]
    while stack and dirs < cap:
        d = stack.pop()
        dirs += 1
        if skip(d):
            try:
                hits.append(os.path.relpath(d, root))
            except ValueError:
                hits.append(d)
            continue
        try:
            it = os.scandir(d)
        except OSError:
            continue
        with it:
            for e in it:
                try:
                    if e.is_dir(follow_symlinks=True) and not e.name.startswith(".") \
                            and e.name.lower() not in SKIP_DIRS:
                        stack.append(e.path)
                except OSError:
                    pass
    hits.sort()
    return {"ok": True, "n": len(hits), "dirs": dirs, "hits": hits[:12],
            "truncated": dirs >= cap}


def _walk_cached(root, force, stats, excl=()):
    """遍历视频文件，目录 mtime 没变就不 scandir。

    yield (path, cached)：cached=True 表示「这份清单来自缓存，内容没变过」。
    excl = `root_excludes()` 的返回值 (前缀, 裸名)，命中就整棵子树都不进去；
    缓存命中时也照样过滤 —— 改排除配置不用等目录 mtime 变化就立刻生效。
    """
    skip = _excl_matcher(root, excl)

    stack = [root]
    while stack:
        d = stack.pop()
        if skip(d):
            continue
        try:
            mt = os.stat(d).st_mtime
        except OSError:
            continue
        hit = _DIRS["map"].get(d)
        if not force and hit and abs(hit[0] - mt) <= 0.001:
            stats["hit"] += 1
            for name in hit[1]:
                p = os.path.join(d, name)
                if not skip(p):
                    yield p, True
            for sub in hit[2]:
                p = os.path.join(d, sub)
                if not skip(p):
                    stack.append(p)
            continue
        files, subs = [], []
        try:
            it = os.scandir(d)
        except OSError:
            continue
        with it:
            for e in it:
                try:
                    if e.is_dir(follow_symlinks=True):
                        n = e.name
                        if n.startswith(".") or n.lower() in SKIP_DIRS:
                            continue
                        subs.append(n)
                        stack.append(e.path)
                    elif e.is_file(follow_symlinks=True):
                        # 视频以外，`{作品}_1.webp` / `_bgm.mp3` 这类图文素材也要收：
                        # 它们不单独成作品，但要靠它们把整个图文作品还原出来。
                        ext = os.path.splitext(e.name)[1].lower()
                        if ext in VIDEO_EXT or _is_mat_name(e.name):
                            files.append(e.name)
                            yield e.path, False
                except OSError:
                    continue
        stats["miss"] += 1
        files.sort()
        subs.sort()
        if not hit or hit[1] != files or hit[2] != subs or abs(hit[0] - mt) > 0.001:
            _DIRS["map"][d] = (mt, files, subs)
            _DIRS["touched"].add(d)


def prune_library(conn=None, roots=None, remove_links=True):
    """把「磁盘上已经没了」的视频彻底清掉：索引行 + 缩略图 + 失效软链接。

    重新扫描（重建索引）时自动跑一遍，避免删了文件库里还留一堆幽灵记录。
    只清 missing=1 的行；只删「是软链接且目标不存在」的链接，真实文件一个都不碰。

    roots 要传**完整的配置行**（含 exclude），只传路径会丢掉排除信息：
    被排除目录里的文件还在磁盘上，老逻辑会把它们当成「重新下载回来了」恢复成正常，
    于是排除永远生效不了（用户 2026-11-17 报的「配了排除没反应」就是这个）。
    """
    st = {"rows": 0, "thumbs": 0, "links": 0, "orphan_thumbs": 0, "excluded": 0, "paths": []}
    own = conn is None
    conn = conn or connect()
    scope = _scan_scope(roots)
    try:
        cur = conn.cursor()
        for r in cur.execute("SELECT id, path FROM videos WHERE missing=1").fetchall():
            vid, p = r["id"], (r["path"] or "")
            if p and scope and _excluded_from_scan(p, scope):
                # 在排除目录里 → 扫描永远看不到它，但源文件没动过。
                # ① 不能复活（复活了排除就白配）；② 也不抢着删（排除一旦写错就是毁索引），
                # 就让它保持失效状态：列表不显示，取消排除后重扫会自动恢复。
                st["excluded"] += 1
                continue
            # 文件又回来了（重新下载到同一路径）→ 恢复，不删。
            # 但**图文素材**（`_1.webp` / `_1.mp4` / `（合成）.mp4` / `_bgm.mp3`）例外：
            # 它们已经不单独占一行了，整个作品由 album 那一行代表；留着就会
            # 「作者页多出几条作品、点开还是单独播放页」。所以直接删行（文件不碰）。
            if p and os.path.exists(p):
                if _is_mat_name(os.path.basename(p)):
                    cur.execute("DELETE FROM videos WHERE id=?", (vid,))
                    for t in ("fav", "liked", "history"):
                        cur.execute(f"DELETE FROM {t} WHERE id=?", (vid,))
                    try:
                        (THUMBS / f"{vid}.jpg").unlink()
                    except OSError:
                        pass
                    st["rows"] += 1
                    continue
                cur.execute("UPDATE videos SET missing=0 WHERE id=?", (vid,))
                continue
            cur.execute("DELETE FROM videos WHERE id=?", (vid,))
            for t in ("fav", "liked", "history"):
                cur.execute(f"DELETE FROM {t} WHERE id=?", (vid,))
            try:
                (THUMBS / f"{vid}.jpg").unlink()
                st["thumbs"] += 1
            except OSError:
                pass
            st["rows"] += 1
            if len(st["paths"]) < 20:
                st["paths"].append(p)
        conn.commit()

        # 失效软链接（只删链接，不删内容）。只在真删过记录时才扫 ——
        # 这一步是全盘 os.walk，跟「没有删除」的日常更新完全无关，白跑很贵。
        # roots 现在可能是配置行 dict，统一从 scope 拿根路径；排除目录整个不碰。
        if remove_links and scope and st["rows"]:
            for root, skip in scope:
                if not root or not os.path.isdir(root):
                    continue
                for dp, dns, fns in os.walk(root):
                    if skip(dp):
                        dns[:] = []
                        continue
                    for name in list(dns) + fns:
                        fp = os.path.join(dp, name)
                        try:
                            if os.path.islink(fp) and not os.path.exists(fp):
                                os.unlink(fp)
                                st["links"] += 1
                        except OSError:
                            continue

        # 缩略图孤儿（含上次中断留下的 .part.jpg）。同样只在删过记录时才扫，
        # 否则 8.7 万张图每次都要 glob 一遍，纯浪费。
        if not st["rows"]:
            return st
        alive = {r[0] for r in cur.execute("SELECT id FROM videos")}
        for f in THUMBS.glob("*.jpg"):
            if f.stem in alive:
                continue
            try:
                f.unlink()
                st["orphan_thumbs"] += 1
            except OSError:
                pass
    except Exception as e:
        print("[prune]", e, flush=True)
    finally:
        if own:
            conn.close()
    return st


def do_scan(force=False):
    """更新索引：只重新枚举「目录 mtime 变了」的目录。

    force=True 是「全量重扫」：无视缓存，每个目录都重新枚举、每个文件都重新 stat
    并与库里比对（覆盖原地覆盖同名文件的盲区，慢但彻底）。
    """
    global SCAN
    if SCAN["running"]:
        # 正在扫的时候又来了请求（下载落盘后的自动扫描最容易撞上）→ 记一笔，
        # 这轮结束立刻补一轮。原来直接 return，刚下载的文件就永远漏在索引外。
        SCAN["again"] = True
        return
    SCAN.update(running=True, total=0, done=0, phase="检查目录", started=time.time(),
                finished=0, added=0, updated=0, skipped=0, error="", again=False)
    try:
        cfg = load_cfg()
        # 一个能用的数据源都没有就直接退出：否则 seen_ids 为空 → 全库标 missing=1
        # → prune 把 8 万多行连同缩略图一起删掉（2026-11-17 配置被清空时踩到过）。
        live_roots = [r for r in cfg.get("roots", [])
                      if (r.get("path") or "").strip() and os.path.isdir(r.get("path"))]
        if not live_roots:
            SCAN.update(running=False, phase="没有数据源目录", finished=time.time(),
                        error="没有可用的数据源目录，这次不扫描（不会把全库标成失效）")
            print("[scan] 没有可用的数据源目录，跳过", flush=True)
            return
        _dirs_load()
        conn = connect()
        cur = conn.cursor()
        existing = {}
        for row in cur.execute("SELECT id, path, mtime, size FROM videos"):
            existing[row["path"]] = (row["id"], row["mtime"], row["size"])
        # 历史遗留：曾被当成新作品扫进库的版本文件（`_转码480p.mp4` / `_弹幕版.mp4` / `_转码480p_弹幕版.mp4`）
        # 归并进原视频的 variants 并删掉重复行（不然主页还会多出一条同名「弹幕版」作品）
        try:
            if migrate_variant_rows(conn):
                existing = {}
                for row in cur.execute("SELECT id, path, mtime, size FROM videos"):
                    existing[row["path"]] = (row["id"], row["mtime"], row["size"])
        except Exception as _e:                              # noqa: BLE001
            print("[scan] 版本文件归并跳过：%s" % str(_e)[:120], flush=True)
        # 抖音号 → 档案 key（同一个号有多份档案时，key 就是号的那份优先）。
        # 下载归档的文件名第一段就是身份键（见下面 `_dl_name_ym` 的注释），
        # 解析器却按 `{ID}_{昵称}` 模板把昵称当 author，这里用档案把身份扳回来。
        prof_key, prof_names = {}, set()
        for row in cur.execute("SELECT author, COALESCE(dy_id,'') dy FROM profiles"):
            a = (row["author"] or "").strip()
            if not a:
                continue
            prof_names.add(a)
            d = (row["dy"] or "").strip()
            if d and (d not in prof_key or a == d):
                prof_key[d] = a

        def _fix_dl_author(author, douyin, fname, dirpath, root_real):
            """下载归档 `{号}_{昵称}_{作品id}_…`：第一段是身份键，解析器却按油猴模板把
            昵称当 author。库里已有这个号的档案、而昵称又没有档案时，author 跟档案 key 走
            —— 否则刚归档的作品挂在只有一两条的昵称名下，按抖音号进作者页根本看不到。
            两个信号：① parse_media 认出的 douyin；② **归档目录第一层就是作者 key**
            （下载器按号建目录）。纯字母号（wszdtynl）会被「纯字母不认号」的老规则拒绝
            （防昵称污染，不能删），douyin=None → 只能靠目录兜底（2026-11-18 钻石阳少事故：
            下载后没入库、凭空多出个昵称主页）。要求文件名以号 + `_` 开头才动手，
            号本身带下划线的（ting0228_）parse 信号已经能认，目录信号不会误伤。

            🔴 2026-12-26 Yyyy 事故：昵称恰好**也是另一个号的抖音号**时，昵称在
            profiles 里有一份自己的档案（哪怕是 review=1 的无效占位档），上面那句
            「作者已在档案里就原样放行」会把 `{349671904}_{Yyyy}_…` 整个挂在昵称
            Yyyy 名下，下载完成的 2 条作品跑到无关的 Yyyy 作者页；视频本身又在
            `349671904/` 目录里。修正：**号信号先算**，文件名首段就是号（号在
            prof_key 里有档案）时一律以号的 key 为准，不被同名昵称劫走。"""
            dkey = None
            try:
                rel = os.path.relpath(dirpath, root_real)
            except ValueError:
                rel = ""
            if rel and rel not in (".", ".."):
                top = rel.split(os.sep)[0]
                if top and (top in prof_key or top in prof_names):
                    dkey = top
                else:
                    # 号目录可能带尾点壳（[ZiXin221.]，下载落盘保留尾点的方案）
                    tu = _dy_unwrap(top) if "[" in top else top
                    if tu != top and (tu in prof_key or tu in prof_names):
                        dkey = tu
            cand = douyin or dkey
            # 目录第一层（下载器按号建目录）比文件名里的 douyin 更可信：
            # 文件名首段可能被模板拆过、也可能被「点↔下划线」改写（Liuuu.6 vs Liuuu_6）。
            if dkey and dkey in prof_key and (not douyin or douyin not in prof_key):
                cand = dkey
            # 文件名首段可能是**历史裁剪产物**（19.06 vs 库里 key 19.06.）：
            # 带点版才是真号，douyin 的无点版不能盖过 dkey
            if douyin and douyin not in prof_key and (douyin + ".") in prof_key:
                cand = douyin + "."
            key = None
            if cand and cand != author:
                # 文件名首段 = 号：尾点号/特殊符号号落盘是 [号]_ 前缀；
                # 历史目录没有壳，而且可能是「下划线版 vs 点号版」中的任一种写法。
                alts = {cand, cand.replace("_", "."), cand.replace(".", "_")}
                # `号 (N)_昵称_…` 也是号打头（老下载器合并下载的括号序号），一并认
                if any(fname.startswith(x + "_") or fname.startswith(x + " (")
                       or fname.startswith("[" + x + "]_")
                       for x in alts if x):
                    key = prof_key.get(cand) or (cand if cand in prof_names else None)
                    if not key:
                        # 档案里的写法跟文件名不同（kk6_25 vs kk6.25 / Liuuu.6 vs Liuuu_6）：
                        # 只在**互换版唯一命中档案**时扳回，避免把两个真不同的人并掉
                        for x in alts:
                            if x in prof_key:
                                key = prof_key[x]
                                break
            if key and key != author:
                # 号有档案 → 以号为准（昵称可能是别人的号 / 已失效的占位档）
                return key
            if not author or author in prof_names:
                return author
            return key or author

        todo = []
        touched = set()           # 本轮真正重新解析/写入的行：收尾只对这些行重算 alt_ids
        seen_ids = set()
        seen_paths = set()
        seen_by_root = {}          # 每个根这次到底遍历到几个文件（0 = 盘没挂/权限不对）
        stats = {"hit": 0, "miss": 0}
        # 图文素材先按「目录 + 作品前缀」攒着（`_1.webp` `_2.mp4` `_bgm.mp3`），
        # 遍历完再决定：是一个图文作品（一行 + album 清单），还是普通视频。
        mgroups = {}
        for r in cfg.get("roots", []):
            p = r.get("path", "")
            if not p or not os.path.isdir(p):
                continue
            name = r.get("name") or os.path.basename(p.rstrip("\\/"))
            fa = r.get("folder_author") or "auto"
            root_real = os.path.realpath(p)
            rk = os.path.normcase(os.path.abspath(p))
            seen_by_root.setdefault(rk, 0)
            excl = root_excludes(p, r.get("exclude"))
            for fp, cached in _walk_cached(p, force, stats, excl):
                if _is_variant_file(fp):
                    # 版本文件（`xxx_转码480p.mp4` / `xxx_弹幕版.mp4` / `xxx_转码480p_弹幕版.mp4`）：
                    # 只在播放页「清晰度」菜单切换播放时用，不是新作品，主页/列表/搜索都不收录
                    continue
                seen_by_root[rk] += 1
                # root 已经是 realpath，子路径直接拼出来就是真路径；
                # 再逐文件 os.path.realpath 一次要多花好几秒（Windows 上每个都要解析）
                rp = fp
                key = os.path.normcase(rp)
                if key in seen_paths:      # 目录互相嵌套 / 软链接重复时只收一次
                    continue
                seen_paths.add(key)
                prev = existing.get(rp)
                bn0 = os.path.basename(rp)
                mat = _mat_of_name(bn0) if _is_mat_name(bn0) else None
                if mat:
                    # 素材（含旧的 `_1.mp4` / `（合成）.mp4`）**不单独占一行**：
                    # 以前它们自己入库，作者页就显示「作品 2、作品 3」，点开还是几个
                    # 播放页。归组后只留一条图文作品，多余的旧行交给失效检测清掉。
                    base, no, kind = mat
                    gk = (os.path.normcase(os.path.dirname(rp)), base)
                    g = mgroups.get(gk)
                    if g is None:
                        g = mgroups[gk] = {"dir": os.path.dirname(rp), "base": base,
                                           "root_name": name, "root_real": root_real,
                                           "fa": fa, "files": []}
                    g["files"].append((no, kind, bn0, rp))
                    continue
                if prev:
                    seen_ids.add(prev[0])
                if cached and prev and not force:
                    continue               # 目录没动过、库里也有记录 → 完全跳过
                todo.append((rp, root_real, name, fa, prev))

        # 遍历完先把素材分组定下来：是图文作品（一行 + 清单），还是普通视频。
        # 这张表要在 todo 处理**之前**定，孤零零的 `_1.mp4` 才能回到普通队列里。
        albums = []
        for g in mgroups.values():
            gfiles = g["files"]
            imgs = sorted([x for x in gfiles if x[1] == "img"], key=lambda x: x[0])
            vids = sorted([x for x in gfiles if x[1] == "video"], key=lambda x: x[0])
            mixs = sorted([x for x in gfiles if x[1] == "mix"], key=lambda x: x[0])
            bgms = [x for x in gfiles if x[1] == "bgm"]
            members = sorted(imgs + vids, key=lambda x: (x[0], 0 if x[1] == "img" else 1))
            if not members:
                # 只有旧版合成品 / 只有 bgm：合成品按普通视频入库，bgm 丢掉
                if mixs:
                    rp = mixs[0][3]
                    todo.append((rp, g["root_real"], g["root_name"], g["fa"],
                                 existing.get(rp)))
                continue
            # 图文作品 = 有图片，或不止一个视频段，或有背景音乐
            if not (imgs or len(members) > 1 or bgms):
                rp = members[0][3]
                todo.append((rp, g["root_real"], g["root_name"], g["fa"],
                             existing.get(rp)))
                continue
            albums.append({
                "main": (imgs or members)[0][3],
                "dir": g["dir"], "base": g["base"],
                "root_name": g["root_name"], "root_real": g["root_real"], "fa": g["fa"],
                "members": [(n, k, f) for n, k, f, _ in members],
                "bgm": bgms[0][2] if bgms else "",
                "paths": [x[3] for x in gfiles],
            })
        SCAN["total"] = len(seen_paths)
        SCAN["phase"] = "更新索引"

        added = updated = skipped = 0
        buf = []
        for i, (real, root_real, root_name, fa, prev) in enumerate(todo):
            if i % 50 == 0:
                SCAN["done"] = i
            try:
                st = os.stat(real)
            except OSError:
                continue
            vid = prev[0] if prev else hashlib.sha1(
                os.path.normcase(real).encode("utf-8")).hexdigest()[:16]
            seen_ids.add(vid)
            # 增量模式：没动过的文件直接跳过；全量重扫（force）必须每个文件都重新
            # 解析 —— 解析器升级后（比如 kk6.25 点号拆段这类规则修复）老行才能跟着修正
            if prev and not force and int(prev[1]) == int(st.st_mtime) and prev[2] == st.st_size:
                skipped += 1
                continue
            try:
                author, title, aweme, douyin = parse_media(real, root_real, fa)
            except Exception as e:                                # noqa: BLE001
                # 单个文件解析失败不能拖死整个扫描（全量重扫会撞到各种奇葩名字）
                print("[scan] parse fail %s: %s" % (real, e), flush=True)
                author, title, aweme, douyin = None, os.path.basename(real), None, None
            bn = os.path.basename(real)
            # 下载归档身份扳回：见 _fix_dl_author（douyin 信号 + 目录第一层兜底）
            author = _fix_dl_author(author, douyin, bn, os.path.dirname(real), root_real)
            buf.append((vid, real, root_name, bn, author, title, aweme, douyin,
                        st.st_size, st.st_mtime, random.randint(0, 997), time.time(),
                        _dl_name_time(bn), _dl_name_cnt(bn), ""))
            touched.add(vid)
            if prev is None:
                added += 1
            else:
                updated += 1
            if len(buf) >= 300:
                _flush(cur, buf)
                buf.clear()
                conn.commit()

        if buf:
            _flush(cur, buf)
        conn.commit()

        # ---- 图文作品入库：一个作品一行，素材清单进 album 列 ----
        # 素材（图片/视频段/bgm）**不单独占一条作品**：以前 `_1.mp4` 和 `（合成）.mp4`
        # 各算一条，作者页显示「作品 2」，点开还是两个播放页 —— 现在都在同一个播放页里。
        abuf = []
        for a in albums:
            main = a["main"]
            try:
                st_main = os.stat(main)
            except OSError:
                continue
            ext = os.path.splitext(main)[1].lower()
            # 库里的名字用「前缀 + 主素材扩展名」：`_1` 这种序号不进名字，
            # 解析出的 author / 作品 id / 发布时间 / 赞数 跟普通视频作品完全一致
            disp = a["base"] + ext
            try:
                author, title, aweme, douyin = parse_media(
                    os.path.join(a["dir"], disp), a["root_real"], a["fa"])
            except Exception:                              # noqa: BLE001
                author, title, aweme, douyin = None, disp, None, None
            # 下载归档身份扳回：见 _fix_dl_author（douyin 信号 + 目录第一层兜底）
            author = _fix_dl_author(author, douyin, disp, a["dir"], a["root_real"])
            size, mt = 0, 0.0
            # 只算真正属于这个作品的素材（图片 / 视频段 / bgm）。
            # 旧版 `（合成）.mp4` 不算进去 —— 它已经不用了，再算就把大小撑到 58MB。
            for nm in [f for _, _, f in a["members"]] + ([a["bgm"]] if a["bgm"] else []):
                try:
                    s = os.stat(os.path.join(a["dir"], nm))
                except OSError:
                    continue
                size += s.st_size
                mt = max(mt, s.st_mtime)
            prev = existing.get(main)
            vid = prev[0] if prev else hashlib.sha1(
                os.path.normcase(main).encode("utf-8")).hexdigest()[:16]
            seen_ids.add(vid)
            abuf.append((vid, main, a["root_name"], disp, author, title, aweme, douyin,
                         size, mt or st_main.st_mtime, random.randint(0, 997), time.time(),
                         _dl_name_time(disp), _dl_name_cnt(disp),
                         album_manifest(a["members"], a["bgm"])))
            touched.add(vid)
            if prev is None:
                added += 1
            else:
                updated += 1
        if abuf:
            _flush(cur, abuf)
        conn.commit()

        # 清掉「素材被单独当成一条作品」的历史行（`_1.mp4` / `（合成）.mp4` / 老 `_1.jpg`）。
        # 文件一个都不动，只是别再让它们在作者页里各占一格、各开一个播放页。
        stale = []
        for a in albums:
            mn = os.path.normcase(a["main"])
            stale += [p for p in a["paths"] if os.path.normcase(p) != mn]
        if stale:
            dead = []
            for i in range(0, len(stale), 400):
                chunk = stale[i:i + 400]
                dead += [r["id"] for r in cur.execute(
                    "SELECT id FROM videos WHERE path IN (%s)"
                    % ",".join("?" * len(chunk)), chunk).fetchall()]
            for i in range(0, len(dead), 400):
                chunk = dead[i:i + 400]
                ph = ",".join("?" * len(chunk))
                cur.execute("DELETE FROM videos WHERE id IN (%s)" % ph, chunk)
                for t in ("fav", "liked", "history"):
                    cur.execute("DELETE FROM %s WHERE id IN (%s)" % (t, ph), chunk)
            if dead:
                conn.commit()
                print("[scan] 素材旧行清理 %d 条（素材已并入图文作品）" % len(dead), flush=True)
        SCAN["done"] = len(todo)

        # 上面那条「身份跟档案走」的规则只对**这轮重新解析过**的文件生效。
        # 下载归档的行一旦入库、mtime 没变，增量扫描是直接跳过的 —— 所以这里把
        # 已经错挂在昵称上的行一次性扳回来（关掉重下也修不了已存在的错行，只能靠这一步）。
        # 🔴 2026-12-26 Yyyy 事故：昵称可能**撞了另一个号的抖音号**、在 profiles 里
        # 有一份 invalid 占位档 —— 不能因为「昵称在 prof_names 里」就放行，只要文件名
        # 首段那个号在 prof_key 里有档案，就以号的 key 为准（manual=1 的人工归属不动）。
        fixed = 0
        # 🔴 fetchall 再循环：同一个 cursor 一边 SELECT 一边 UPDATE 会重置结果集，
        # 表现为「只修了第一行」，剩下的静默漏掉。
        for row in cur.execute(
                "SELECT id, author, douyin FROM videos "
                "WHERE COALESCE(manual,0)=0 "
                "  AND COALESCE(douyin,'')<>'' AND COALESCE(author,'')<>douyin "
                "  AND substr(name,1,length(douyin)+1) = douyin || '_'").fetchall():
            k = prof_key.get(row["douyin"])
            a = row["author"] or ""
            if not k or k == a:
                continue
            cur.execute("UPDATE videos SET author=? WHERE id=?", (k, row["id"]))
            fixed += 1
        if fixed:
            conn.commit()
            print("[scan] 下载归档身份修正 %d 行（昵称 → 抖音号）" % fixed, flush=True)
        # 同一条规则的目录兜底版：douyin 列为空（纯字母号 parse 认不出号）、或 douyin
        # 已被同名昵称污染（`349671904_Yyyy_…` 被别的流程写成 douyin=Yyyy）的行，
        # 用 path 的第一层目录名当号 —— 下载归档一定按「号」建目录，且文件名以号 + `_`
        # 开头；只认目录名在 prof_key 里有档案的（昵称目录不动）。
        fixed2 = 0
        for row in cur.execute(
                "SELECT id, author, douyin, path FROM videos "
                "WHERE COALESCE(manual,0)=0 AND COALESCE(author,'')<>''").fetchall():
            d = os.path.basename(os.path.dirname(row["path"] or ""))
            if not d or d not in prof_key:
                continue
            if not os.path.basename(row["path"] or "").startswith(d + "_"):
                continue
            key = prof_key.get(d) or d
            if key == row["author"]:
                continue
            cur.execute("UPDATE videos SET author=?, douyin=? WHERE id=?",
                        (key, key, row["id"]))
            fixed2 += 1
        if fixed2:
            conn.commit()
            print("[scan] 下载归档身份修正（目录兜底）%d 行" % fixed2, flush=True)

        # 失效检测（哪些行这轮没见到 → missing=1）。什么时候必须跑：
        #   · force 全量         —— 本来就该比对全库
        #   · 有目录重新枚举过    —— 说明磁盘上确实有增删
        #   · 排除规则变过        —— 排除是「配置层面让文件消失」，目录 mtime 一个都没变，
        #                            miss 也是 0，只看 miss 就永远清不掉（2026-11-17 踩到）。
        # 判定范围按根切开：某个根这轮一个文件都没遍历到（盘没挂 / 权限不对）就跳过它下面的行，
        # 绝不能把「盘掉了」当成「文件全没了」。
        scope_sig = tuple(
            (os.path.normcase(os.path.abspath(r.get("path") or "")), tuple(r.get("exclude") or []))
            for r in cfg.get("roots", []) if (r.get("path") or "").strip())
        excl_changed = scope_sig != _SCAN_SIG["sig"]
        _SCAN_SIG["sig"] = scope_sig
        if force or stats["miss"] or excl_changed:
            cur.execute("CREATE TEMP TABLE IF NOT EXISTS seen(id TEXT PRIMARY KEY)")
            cur.execute("DELETE FROM seen")
            cur.executemany("INSERT OR IGNORE INTO seen VALUES(?)", [(v,) for v in seen_ids])
            scopes = []
            for r in cfg.get("roots", []):
                rp = (r.get("path") or "").strip()
                if not rp or not os.path.isdir(rp):
                    continue
                scopes.append((os.path.abspath(rp),
                               seen_by_root.get(os.path.normcase(os.path.abspath(rp)), 0)))
            gone, blind = [], []
            for row in cur.execute("SELECT id, path FROM videos WHERE missing=0 "
                                   "AND id NOT IN (SELECT id FROM seen)"):
                p = row["path"] or ""
                k = os.path.normcase(p)
                for rp, n in scopes:
                    rk = os.path.normcase(rp).rstrip("\\/")
                    if k == rk or k.startswith(rk + os.sep):
                        # n == 0：这个数据源这轮什么都没扫到，宁可少标也不能误标
                        if n:
                            gone.append(row["id"])
                        elif rp not in blind:
                            blind.append(rp)
                        break
            if gone:
                cur.executemany("UPDATE videos SET missing=1 WHERE id=?", [(v,) for v in gone])
            conn.commit()
            if gone:
                print("[scan] 标为失效 %d 行" % len(gone), flush=True)
            for rp in blind:
                print("[scan] 跳过失效判定：%s 这轮一个文件都没扫到（盘没挂 / 权限？）" % rp,
                      flush=True)
        SCAN["done"] = len(seen_ids)
        _dirs_flush()

        # 删掉的视频：索引 + 缩略图 + 失效软链接一起清，别留幽灵记录。
        # 传完整配置行（不只是路径）—— prune 要靠 exclude 认出「被排除但文件还在」的行。
        pr = prune_library(conn, cfg.get("roots", []), remove_links=True)
        conn.close()
        if pr["rows"] or pr["thumbs"] or pr["links"] or pr["orphan_thumbs"] or pr["excluded"]:
            print("[prune] rows=%d thumbs=%d links=%d orphan=%d excluded=%d"
                  % (pr["rows"], pr["thumbs"], pr["links"], pr["orphan_thumbs"],
                     pr["excluded"]), flush=True)

        SCAN["phase"] = "补全作者"
        filled = crossfill()
        # 只对本轮重新解析过的行重算 alt_ids（全库逐行 parse_media 要 4s，
        # 增量扫描命中缓存时这 4s 是白花的，2026-12-05）
        refresh_alt_ids(touched)
        rebuild_person_links()

        SCAN.update(added=added, updated=updated, skipped=skipped, filled=filled,
                    phase="完成", running=False, finished=time.time(),
                    dirs_hit=stats["hit"], dirs_miss=stats["miss"])
        # 纯图是现扫现算（不写 videos），扫描完必须把纯图缓存作废，
        # 否则用户新丢进目录/根目录的图点「重新扫描」后 60~300 秒内还是看不到
        _PURE_CACHE.update(key=None, ts=0.0, res=None)
        _PURE_ONLY["ts"] = 0.0
        arch_touch()          # 归档目录里的文件变了 → 「已归档」判重缓存作废
        # 增删了几万行之后索引选择性变了，统计必须跟上（否则优化器又按「10 行」瞎猜）
        analyze_db("扫描后")
        print("[scan] total=%d todo=%d added=%d updated=%d skipped=%d dirs=%d+%d "
              "crossfilled=%d in %.1fs"
              % (len(seen_paths), len(todo), added, updated, skipped,
                 stats["hit"], stats["miss"], filled,
                 SCAN["finished"] - SCAN["started"]), flush=True)
    except Exception as e:
        SCAN.update(running=False, phase="出错", error=str(e), finished=time.time())
        print("[scan] error:", e, flush=True)
    # 扫描期间攒下的请求：这轮一结束立刻补一轮（下载落盘后的自动扫描常与
    # 定时/手动扫描撞车，原来会被静默吃掉 —— 表现就是"下载完了但没入库"）
    if SCAN.get("again"):
        SCAN["again"] = False
        threading.Thread(target=do_scan, daemon=True).start()


def _flush(cur, rows):
    cur.executemany("""
        INSERT INTO videos(id, path, root, name, author, title, aweme, douyin, size, mtime, rnd, added, ntime, ndigg, album, missing)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0)
        ON CONFLICT(path) DO UPDATE SET
            root=excluded.root, name=excluded.name,
            author=CASE WHEN COALESCE(videos.manual,0)=1 AND COALESCE(videos.author,'')<>''
                        THEN videos.author ELSE excluded.author END,
            douyin=CASE WHEN COALESCE(videos.manual,0)=1 AND COALESCE(videos.douyin,'')<>''
                        THEN videos.douyin ELSE excluded.douyin END,
            title=excluded.title,
            aweme=excluded.aweme,
            ntime=excluded.ntime,
            ndigg=excluded.ndigg,
            album=excluded.album,
            size=excluded.size, mtime=excluded.mtime, missing=0
    """, rows)


# ---------------------------------------------------------------- 图文素材（album）
def _mat_of_name(name):
    """素材文件名 → (作品前缀, 序号, 类型)；不是素材返回 None。

    类型：`img` 图片 / `video` 夹在图文里的视频段（实况）/ `bgm` 背景音乐 /
    `mix` 旧版合成品（`{前缀}（合成）.mp4`）。
    普通视频（`{前缀}.mp4`，没有 `_序号`）返回 None —— 那些是独立作品。
    """
    stem, ext = os.path.splitext(name)
    stem = _undup_stem(stem)                        # 移档改名后缀先剥掉，素材分组按原名
    ext = ext.lower()
    if ext in IMG_EXT:
        kind = "img"
    elif ext in AUD_EXT:
        kind = "aud"
    elif ext in VIDEO_EXT:
        kind = "video"
    else:
        return None
    if kind == "aud":
        m = MAT_BGM_RE.match(stem)
        return (m.group("base"), 0, "bgm") if m else None
    if kind == "video":
        m = MAT_MIX_RE.match(stem)
        if m:
            return (m.group("base"), 0, "mix")
    m = MAT_ORD_RE.match(stem)
    if m:
        return (m.group("base"), int(m.group("n")), kind)
    return None


def _is_mat_name(name):
    """目录遍历时要收进来的素材（图片 / 音乐 / 带序号的视频段 / 旧合成品）。

    **必须带下载命名特征**才认：尾部有 `[发布时间·赞N]` 元数据块，或者某一段像作品 id。
    否则手机相册的 `IMG_20240101_123456.jpg` 也会被当成 `{前缀}_{序号}` 素材，
    整库扫成一堆假图文作品（真踩到过这种命名）。
    """
    r = _mat_of_name(name)
    if not r:
        return False
    base, _n, kind = r
    if kind == "mix":
        return True
    if META_TAIL_RE.search(base):
        return True
    return any(_is_aweme(t) for t in base.split("_"))


def album_manifest(members, bgm_name=""):
    """素材清单 → 存进 videos.album 的 JSON。

    members = [(序号, 类型, 文件名)]，按序号排好。前端拿它拼 `/media/<id>?n=<下标>`
    依次取素材，在同一个播放页里轮播还原（视频段也在这一页里，不单独成作品）。
    """
    files = [{"n": int(n), "k": ("video" if k == "video" else "img"), "f": f}
             for n, k, f in members]
    return json.dumps({"files": files, "bgm": bgm_name or ""}, ensure_ascii=False)


def album_parse(raw):
    """videos.album → dict（坏数据当普通视频处理，不让播放页崩）"""
    if not raw:
        return None
    try:
        d = json.loads(raw)
    except Exception:                                      # noqa: BLE001
        return None
    files = d.get("files") or []
    if not isinstance(files, list) or not files:
        return None
    return {"files": [x for x in files if isinstance(x, dict) and x.get("f")],
            "bgm": (d.get("bgm") or "")}


_ALBUM_ORD_LOCK = threading.Lock()
_MIX_JOB_LOCK = threading.Lock()
_MIX_JOBS = {}          # 作品id → 最近一次后台合成任务（_album_mix_start 建，album_mix_status 查）
_MIX_KLOCKS = {}        # 作品前缀 key → 锁：同一个作品的「改名」和「后台合成」互斥，不边合边改名


def _album_mix_key(d, base):
    return os.path.normcase(os.path.join(d, base))


def _album_mix_klock(key):
    with _MIX_JOB_LOCK:
        lk = _MIX_KLOCKS.get(key)
        if lk is None:
            lk = _MIX_KLOCKS[key] = threading.Lock()
        return lk


def _album_mix_files(d, base):
    """目录里属于这个作品前缀的合成视频：`{前缀}（合成）.mp4`（半角括号 / 带 `_dup_` 后缀也算）"""
    out = []
    if not base:
        return out
    try:
        names = sorted(os.listdir(d))
    except OSError:
        return out
    for fn in names:
        p = os.path.join(d, fn)
        try:
            if not os.path.isfile(p):
                continue
        except OSError:
            continue
        stem, ext = os.path.splitext(fn)
        if ext.lower() not in VIDEO_EXT:
            continue
        m = MAT_MIX_RE.match(_undup_stem(stem))
        if m and m.group("base") == base:
            out.append(fn)
    return out


def _album_mix_needed(d, base, files):
    """重排后要不要重做合成视频：目录里本来就有 `{前缀}（合成）.mp4`（含半角 / `_dup_` 变体），
    或「当前配置要合成且素材里有视频段」。纯图片且没有旧合成 → 不做。"""
    if not base:
        return False
    if _album_mix_files(d, base):
        return True
    if not any((x.get("k") == "video") for x in files):
        return False
    try:
        return bool(load_cfg().get("download_merge", True))
    except Exception:                                      # noqa: BLE001
        return True


def _album_recompose_after_reorder(d, base, files, bgm=""):
    """素材顺序改了之后：按新顺序重新生成合成视频 `{前缀}（合成）.mp4`，并清掉旧合成品。

    规则和归档时同一套 `_dl_merge_album`（图+视频混排只合视频段；全视频段配 bgm 还原节奏；
    纯图片不合成）。只有 `_album_mix_needed` 为真（有旧合成，或配置要合成且含视频段）才做：
    · 旧合成先改成不占视频后缀的临时备份（`.mixbak_…`，扫描不会当成作品）；
    · 新成品成功 → 删备份，并把其它旧命名变体（半角括号等）一并清理；
    · 失败 → 删掉写了一半的新成品、把旧合成恢复回原名，返回 ok=False + error（重排本身不回滚）。
    返回 {ok, done, file, removed, error}；不抛异常。
    **同步函数**（会跑 ffmpeg，可能很慢）：服务端由 _album_mix_start 放后台线程调用。"""
    info = {"ok": True, "done": False, "file": "", "removed": [], "error": ""}
    if not _album_mix_needed(d, base, files):
        return info
    old = _album_mix_files(d, base)
    backups = []
    token = "%d_%d" % (os.getpid(), int(time.time() * 1000))
    try:
        for k, fn in enumerate(old):
            bk = os.path.join(d, ".mixbak_%s_%d.bin" % (token, k))
            os.replace(os.path.join(d, fn), bk)
            backups.append((fn, bk))
        members = [("video" if x.get("k") == "video" else "img", x["f"]) for x in files]
        nm = os.path.basename(_dl_merge_album({"msg": ""}, d, base, members, bgm or ""))
        removed = []
        for fn, bk in backups:
            try:
                os.remove(bk)
                if fn != nm:
                    removed.append(fn)
            except OSError:
                pass
        for fn in _album_mix_files(d, base):
            if fn == nm:
                continue
            try:
                os.remove(os.path.join(d, fn))
                removed.append(fn)
            except OSError:
                pass
        info.update({"done": True, "file": nm, "removed": removed})
        return info
    except Exception as e:                                 # noqa: BLE001
        try:
            part = os.path.join(d, base + "（合成）.mp4")
            if os.path.exists(part):
                os.remove(part)
        except OSError:
            pass
        for orig, bk in backups:
            try:
                if os.path.exists(bk):
                    dst = os.path.join(d, orig)
                    if os.path.exists(dst):
                        os.remove(dst)
                    os.replace(bk, dst)
            except OSError:
                pass
        info.update({"ok": False, "error": str(e)[:200]})
        return info


def _album_mix_start(vid, key, klock, d, base, files, bgm):
    """后台重做合成视频（不占着 HTTP 请求，前端不卡）：登记一条 queued 任务后起线程，
    线程里先拿该作品的锁（上一个合成 / 改名做完才轮到它），再调 _album_recompose_after_reorder。
    状态用 album_mix_status(vid) 查；返回任务 dict（调用方已持有 klock，线程会等它释放）。"""
    job = {"state": "queued", "ok": True, "done": False,
           "file": "", "removed": [], "error": ""}
    with _MIX_JOB_LOCK:
        _MIX_JOBS[str(vid)] = job

    def run():
        with klock:
            with _MIX_JOB_LOCK:
                job["state"] = "running"
            info = _album_recompose_after_reorder(d, base, files, bgm)
            with _MIX_JOB_LOCK:
                job.update(state="done" if info.get("ok") else "error",
                           ok=bool(info.get("ok")), done=bool(info.get("done")),
                           file=info.get("file") or "",
                           removed=list(info.get("removed") or []),
                           error=info.get("error") or "")

    try:
        threading.Thread(target=run, name="album-mix", daemon=True).start()
    except Exception as e:                                 # noqa: BLE001
        with _MIX_JOB_LOCK:
            job.update(state="error", ok=False, error=str(e)[:200])
        print("[album-mix] 启动后台合成线程失败:", e, flush=True)
    return job


def album_mix_status(vid):
    """重排后的后台合成状态（GET /api/album/mix?id=）：
    state = none（没任务 / 服务重启过）| queued（排队等锁）| running（正在合成）
            | done（合成成功，file/removed 有值）| error（失败，旧合成已恢复，error 给原因）
    ok/done/file/removed/error 字段含义与 reorder_album 的 mix 一致。"""
    with _MIX_JOB_LOCK:
        j = _MIX_JOBS.get(str(vid or "").strip())
        if not j:
            return {"state": "none", "ok": True, "done": False,
                    "file": "", "removed": [], "error": ""}
        return {"state": j["state"], "ok": bool(j.get("ok")), "done": bool(j.get("done")),
                "file": j.get("file") or "", "removed": list(j.get("removed") or []),
                "error": j.get("error") or ""}


def reorder_album(vid, order):
    """已归档图文作品：按 order 重排素材，并支持删除个别素材。

    order = 保留下来的**旧素材下标**按新顺序排成的列表（完整排列 = 只重排；
    没列出来的下标 = 那些素材要删除）。至少要留 1 个素材。
    素材顺序由**文件名里的 `_序号`** 决定（扫描按序号排），所以必须真改磁盘文件名：
    新顺序第 pos 位（0 基）的素材重命名为 `{前缀}_{pos+1}{原扩展名}`，连续排 1..K；
    再同步 videos.album 清单（顺序/n/文件名）、path（主素材变了）、name/size/mtime，
    并删掉缩略图缓存让它按新主素材重新生成。背景音乐不动。
    被删除的素材**进回收站**（`_recycle_one`，可还原，绝不直接删磁盘）；移不进去的
    （被占用等）尽量放回原文件名并记进 `trash_failed`，不拖累重排结果。
    两阶段改名（先全改临时名再落最终名）避免互换/轮转/删除补位时互相覆盖；中途失败回滚。
    顺序/素材真变了的话，原有的合成视频（或配置要合成且含视频段时）按新顺序重做、旧成品清理：
    **合成放后台线程跑**（ffmpeg 慢活不占着请求/不卡前端），本函数立刻返回，
    返回的 `mix` = {ok, done:False, pending:True, file:"", removed:[], error:""}；
    之后用 album_mix_status(vid) / GET /api/album/mix?id= 轮询（queued→running→done|error），
    合成失败不回滚重命名，旧合成恢复原名。
    返回 {ok, id, album, path, name, size, renamed, deleted, trash_failed, changed, mix}。
    """
    vid = str(vid or "").strip()
    if not vid:
        raise RuntimeError("缺少作品 id")
    try:
        ords = [int(x) for x in (order or [])]
    except Exception:                                      # noqa: BLE001
        raise RuntimeError("顺序参数不对")
    with _ALBUM_ORD_LOCK:
        conn = connect()
        row = conn.execute("SELECT path, album, name, size FROM videos WHERE id=?",
                           (vid,)).fetchone()
        conn.close()
        if not row:
            raise RuntimeError("作品不存在")
        al = album_parse(row["album"])
        if not al or len(al["files"]) < 2:
            raise RuntimeError("这条作品没有多个素材，不用排序")
        files = al["files"]
        n = len(files)
        if not ords:
            raise RuntimeError("至少要保留 1 个素材")
        if len(set(ords)) != len(ords) or any(x < 0 or x >= n for x in ords):
            raise RuntimeError("顺序参数不对（素材下标不能重复或越界）")
        d = os.path.dirname(row["path"] or "")
        if not d or not os.path.isdir(d):
            raise RuntimeError("素材目录不存在")
        olds = []
        for x in files:
            nm = os.path.basename(str(x.get("f") or ""))
            if not nm or not os.path.isfile(os.path.join(d, nm)):
                raise RuntimeError("素材文件不在磁盘上：" + (nm or "?"))
            olds.append(nm)
        kept_set = set(ords)
        dropped = [i for i in range(n) if i not in kept_set]
        if not dropped and ords == list(range(n)):
            return {"ok": True, "id": vid, "album": al, "path": row["path"],
                    "name": row["name"], "size": row["size"], "renamed": 0,
                    "deleted": [], "trash_failed": [], "changed": False}
        # 每个保留素材的新文件名（新顺序第 pos 位 = 旧下标 ords[pos]，序号 pos+1）
        new_for_old = {}
        for pos, oi in enumerate(ords):
            stem, ext = os.path.splitext(olds[oi])
            mdup = DUP_TAIL_RE.search(stem)
            dup = mdup.group(0) if mdup else ""
            m = MAT_ORD_RE.match(_undup_stem(stem))
            if not m:
                raise RuntimeError("素材文件名不是「前缀_序号」形式：" + olds[oi])
            new_for_old[oi] = "%s_%d%s%s" % (m.group("base"), pos + 1, dup, ext)
        own = {os.path.normcase(x) for x in olds}
        taken = set()
        for oi in ords:
            nn = new_for_old[oi]
            key = os.path.normcase(nn)
            if key in taken:
                raise RuntimeError("重命名后文件名冲突：" + nn)
            taken.add(key)
            if key not in own and os.path.exists(os.path.join(d, nn)):
                raise RuntimeError("目标文件名已被占用：" + nn)
        moves = [(olds[oi], new_for_old[oi]) for oi in ords if olds[oi] != new_for_old[oi]]
        token = "%d_%d" % (os.getpid(), int(time.time() * 1000))
        # 新主素材（新顺序第 1 位）前缀就是合成视频前缀 base，也是「改名 ↔ 后台合成」的互斥 key
        new_first = new_for_old[ords[0]]
        mb0 = MAT_ORD_RE.match(_undup_stem(os.path.splitext(new_first)[0]))
        base = mb0.group("base") if mb0 else ""
        mkey = _album_mix_key(d, base) if base else ""
        klock = _album_mix_klock(mkey) if mkey else None
        if klock:
            # 同一个作品上一轮后台合成还在跑（连续两次保存同一条）才需要等，普通保存不等；
            # 等它收尾再改名，避免一边 ffmpeg 读素材一边把素材改名 / 删素材。
            klock.acquire()
        try:
            state = []
            trash_state = []
            kk = 0
            try:
                for a, b in moves:
                    op = os.path.join(d, a)
                    tp = os.path.join(d, ".rotmp_%s_%d" % (token, kk))
                    while os.path.exists(tp):
                        tp += "_"
                    os.rename(op, tp)
                    state.append({"orig": op, "tmp": tp, "final": os.path.join(d, b),
                                  "placed": False})
                    kk += 1
                # 要删除的素材也先挪成临时名（让出文件名，好让保留素材往前补位）
                for i in dropped:
                    op = os.path.join(d, olds[i])
                    tp = os.path.join(d, ".rotmp_%s_%d" % (token, kk))
                    while os.path.exists(tp):
                        tp += "_"
                    os.rename(op, tp)
                    trash_state.append({"orig": op, "tmp": tp, "name": olds[i]})
                    kk += 1
                for st in state:
                    os.rename(st["tmp"], st["final"])
                    st["placed"] = True
            except Exception as e:                         # noqa: BLE001
                # 回滚：已落位的保留素材先挪回临时名，再把所有临时名（保留 + 待删）挪回原名
                for st in reversed(state):
                    try:
                        if st["placed"] and os.path.exists(st["final"]):
                            os.rename(st["final"], st["tmp"])
                    except Exception:                      # noqa: BLE001
                        pass
                for st in list(reversed(state)) + list(reversed(trash_state)):
                    try:
                        if os.path.exists(st["tmp"]) and not os.path.exists(st["orig"]):
                            os.rename(st["tmp"], st["orig"])
                    except Exception:                      # noqa: BLE001
                        pass
                raise RuntimeError("重命名素材失败：" + str(e)[:100])
            # 被删素材进回收站（可还原）；进不去的尽量放回原名并如实上报，不拖累重排
            deleted, trash_failed = [], []
            for st in trash_state:
                okr, why = _recycle_one(st["tmp"])
                if okr:
                    deleted.append(st["name"])
                    continue
                try:
                    if not os.path.exists(st["orig"]):
                        os.replace(st["tmp"], st["orig"])
                except OSError:
                    pass
                trash_failed.append("%s（%s）" % (st["name"], (why or "回收站失败")[:60]))
            new_files = []
            for pos, oi in enumerate(ords):
                x = dict(files[oi])
                x["n"] = pos + 1
                x["f"] = new_for_old[oi]
                new_files.append(x)
            new_album = {"files": new_files, "bgm": al.get("bgm") or ""}
            raw = json.dumps(new_album, ensure_ascii=False)
            main_f = new_files[0]["f"]
            new_main = os.path.join(d, main_f)
            m0 = MAT_ORD_RE.match(_undup_stem(os.path.splitext(main_f)[0]))
            disp = (m0.group("base") if m0 else os.path.splitext(main_f)[0]) \
                + os.path.splitext(main_f)[1].lower()
            size, mt = 0, 0.0
            for nm in [x["f"] for x in new_files] + ([al["bgm"]] if al.get("bgm") else []):
                try:
                    s_ = os.stat(os.path.join(d, nm))
                except OSError:
                    continue
                size += s_.st_size
                mt = max(mt, s_.st_mtime)
            conn = connect()
            try:
                conn.execute(
                    "UPDATE videos SET album=?, path=?, name=?, size=?, mtime=? WHERE id=?",
                    (raw, new_main, disp, size, mt, vid))
                conn.commit()
            finally:
                conn.close()
            try:
                (THUMBS / ("%s.jpg" % vid)).unlink()       # 主素材可能换了 → 重新生成缩略图
            except OSError:
                pass
            # 合成视频按新顺序重做：慢活放后台线程（不占着这次请求），结果用 mix 状态查
            mix = {"ok": True, "done": False, "pending": False,
                   "file": "", "removed": [], "error": ""}
            if base and _album_mix_needed(d, base, new_files):
                # 调用方此时还拿着 klock，后台线程会等本函数收尾（finally 释放）再跑
                _album_mix_start(vid, mkey, klock, d, base, new_files, al.get("bgm") or "")
                mix["pending"] = True
            return {"ok": True, "id": vid, "album": new_album, "path": new_main,
                    "name": disp, "size": size, "renamed": len(moves),
                    "deleted": deleted, "trash_failed": trash_failed, "changed": True,
                    "mix": mix}
        finally:
            if klock:
                klock.release()


# ---------------------------------------------------------------- reparse

REPARSE = {"running": False, "total": 0, "done": 0, "changed": 0, "added": 0,
           "phase": "空闲", "started": 0, "finished": 0, "error": ""}


def _roots_by_name():
    out = {}
    for r in load_cfg().get("roots", []):
        p = r.get("path", "")
        if p and os.path.isdir(p):
            name = r.get("name") or os.path.basename(p.rstrip("\\/"))
            out[name] = (os.path.realpath(p), r.get("folder_author") or "auto")
    return out


def do_reparse(only_empty=True):
    """按新的命名规则把库里记录的 author / 抖音号 / 作品号重算一遍。

    不动文件、不动 mtime，纯读库改库。
    only_empty=True（默认）只补「作者为空」的，已有的不碰 —— 免得把补全过的
    抖音号关系冲掉；only_empty=False 才全量重算（人工归档过的 manual=1 始终保护）。
    """
    global REPARSE
    if REPARSE["running"]:
        return
    REPARSE.update(running=True, total=0, done=0, changed=0, added=0,
                   phase="读取索引", started=time.time(), finished=0, error="")

    def run():
        try:
            roots = _roots_by_name()
            conn = connect()
            rows = conn.execute(
                "SELECT id, path, root, author, COALESCE(manual,0) AS manual FROM videos").fetchall()
            REPARSE["total"] = len(rows)
            buf = []
            for i, r in enumerate(rows):
                if i % 500 == 0:
                    REPARSE["done"] = i
                    REPARSE["phase"] = "重解析文件名"
                if r["manual"]:
                    continue
                cur_a = (r["author"] or "").strip()
                if only_empty and cur_a:
                    continue
                p = r["path"]
                root_real, fa = roots.get(r["root"] or "", (os.path.dirname(p), "auto"))
                if not p.lower().startswith(root_real.lower()):
                    root_real, fa = os.path.dirname(p), "auto"
                try:
                    a, t, aw, dy = parse_media(p, root_real, fa)
                except Exception:
                    continue
                a = (a or "").strip()
                if not a and not dy and not aw:
                    continue
                buf.append((a, t or "", aw or "", dy or "", _dl_name_time(os.path.basename(p)),
                            _dl_name_cnt(os.path.basename(p)), r["id"]))
                if not cur_a and a:
                    REPARSE["added"] += 1
                REPARSE["changed"] += 1
                if len(buf) >= 500:
                    conn.executemany(
                        "UPDATE videos SET author=?, title=?, aweme=?, douyin=?, ntime=?, ndigg=? "
                        "WHERE id=?", buf)
                    conn.commit()
                    buf.clear()
            if buf:
                conn.executemany(
                    "UPDATE videos SET author=?, title=?, aweme=?, douyin=?, ntime=?, ndigg=? "
                    "WHERE id=?", buf)
                conn.commit()
            REPARSE.update(done=len(rows), phase="补全作者")
            filled = crossfill()
            refresh_alt_ids()
            rebuild_person_links()
            conn.close()
            analyze_db("重解析后")   # author 大面积改过 → 分组统计变了
            REPARSE.update(phase="完成", running=False, finished=time.time(), filled=filled)
            print(f"[reparse] total={len(rows)} changed={REPARSE['changed']} "
                  f"added={REPARSE['added']} crossfilled={filled} "
                  f"in {REPARSE['finished'] - REPARSE['started']:.1f}s", flush=True)
        except Exception as e:
            REPARSE.update(running=False, phase="出错", error=str(e), finished=time.time())
            print("[reparse] error:", e, flush=True)

    threading.Thread(target=run, daemon=True).start()


# ---------------------------------------------------------------- queries

def _row_to_item(r, counts):
    """videos 行 → 前端卡片字典（q_items / 点赞收藏混排共用）"""
    return {
        "id": r["id"],
        "author": r["author"] or "",
        "douyin": r["douyin"] or "",
        # 作品短码（1mkad9r760gju）：前端「分享」要拼线上链接，短码在 JS 里转 19 位 id
        "aweme": (r["aweme"] if "aweme" in r.keys() else "") or "",
        "title": r["title"] or r["name"],
        "name": r["name"] or "",
        "path": r["path"] if "path" in r.keys() else "",
        "root": r["root"] or "",
        "size": r["size"],
        "mtime": r["mtime"],
        # 文件名里的发布时间（`[202611151128·669]` 的第一段），0 = 文件名里没有。
        # 前端「时间用发布」开关打开时优先用它，否则用 mtime（文件属性时间）。
        "ntime": (r["ntime"] if "ntime" in r.keys() else 0) or 0,
        # 文件名里的点赞数（块的第二段，下载那一刻的快照），0 = 没有 / 下载时没赞。
        # 只用于展示和「按点赞」排序 —— 线上真实值要再发详情请求，不做。
        "ndigg": (r["ndigg"] if "ndigg" in r.keys() else 0) or 0,
        # 点赞/收藏的「标记那一刻」（fav/liked.ts）：收藏页/点赞页卡片显示它，
        # 默认排序也按它。其它列表没有这一列 → 0。
        "mark_ts": (r["mark_ts"] if "mark_ts" in r.keys() else 0) or 0,
        # 已经在归档目录里了吗（按作品 id 判，不看文件名）→ 播放页显示「已归档」并禁止再归档
        "archived": _is_archived(r["path"] if "path" in r.keys() else "",
                                 r["aweme"] if "aweme" in r.keys() else "",
                                 r["root"] if "root" in r.keys() else ""),
        "fav": bool(r["fav"]),
        "liked": bool(r["likedf"]),
        "followed": bool(r["fwed"]),
        "pos": r["pos"] or 0,
        "dur": r["dur"] or 0,
        # 图文作品（纯图片 / 图文带视频段）：素材清单原样给前端，播放页据此还原轮播。
        # 普通视频是 None，前端照旧走 <video>。
        "album": (album_parse(r["album"]) if "album" in r.keys() else None),
        "author_count": counts.get(r["author"], 0),
        # 抖音补全后的资料（没补过就是空的，前端会回落到首字头像）
        "nickname": r["p_nick"] or "",
        "avatar_file": r["p_ava"] or "",
        "follower": r["p_fans"] or 0,
        "dy_id": r["p_dy"] or "",
        "sec_uid": r["p_sec"] or "",
        "signature": r["p_sig"] or "",
        "following": r["p_follow"] or 0,
        "likes": r["p_likes"] or 0,
        "works": r["p_works"] or 0,
        "ip_loc": r["p_ip"] or "",
        "age": r["p_age"] or 0,
        "gender": r["p_gender"] or "",
        "city": r["p_city"] or "",
        "fail": bool(r["p_fail"]),
        "fail_reason": r["p_fail_msg"] or "",
        "bg": r["p_bg"] or "",
        "profile_at": r["p_at"] or 0,
        "verify": r["p_verify"] or "",
        "school": r["p_school"] or "",
        "cover_color": r["p_color"] or "",
        "live": bool(r["p_live"]),
        "secret": bool(r["p_secret"]),
        "follow_status": r["p_fstat"] or 0,
        "mix_count": r["p_mix"] or 0,
        "uid": r["p_uid"] or "",
    }


def _q_dy_marks(mode, sort, limit, offset, coll="", direction="desc"):
    """「抖音点赞 / 抖音收藏」：只看抖音线上作品的本地标记（id = dy_<作品id>）。
    和本地作品列表彻底分开——这是另一本账，数量也单独算。
    展示信息与播放地址全部来自标记时存的 info 快照（不联网、不调抖音接口）。
    coll：'' / 'all' 全部、'0' 未分类、数字 = 某个收藏夹。
    direction：asc = 倒序（再点一次当前排序项），desc = 默认单向。"""
    conn = connect()
    rows = conn.execute(
        f"SELECT id, ts, ord, COALESCE(info,'') info FROM {mode} "
        "WHERE id GLOB 'dy_*'").fetchall()
    local_total = conn.execute(
        f"SELECT COUNT(*) FROM {mode} WHERE id NOT GLOB 'dy_*'").fetchone()[0]
    if mode == "fav" and coll and coll != "all":
        if coll == "0":
            filed = {r[0] for r in conn.execute("SELECT vid FROM coll_items").fetchall()}
            rows = [r for r in rows if r["id"] not in filed]
        else:
            filed = {r[0] for r in conn.execute(
                "SELECT vid FROM coll_items WHERE coll_id=?", (int(coll),)).fetchall()}
            rows = [r for r in rows if r["id"] in filed]
    # 作者在本地库有没有档案：有就允许点作者进本地主页
    keys = sorted({(json.loads(r["info"]) if r["info"] else {}).get("author_key") or ""
                   for r in rows} - {""})
    have = set()
    if keys:
        ph = ",".join("?" * len(keys))
        have = {r[0] for r in conn.execute(
            f"SELECT author FROM profiles WHERE author IN ({ph})", keys)}
    conn.close()

    items = []
    for r in rows:
        try:
            info = json.loads(r["info"]) if r["info"] else {}
        except Exception:                                     # noqa: BLE001
            info = {}
        aid = (r["id"] or "")[3:]
        key = info.get("author_key") or ""
        cv = (info.get("raw_cover") or info.get("cover") or "").strip()
        # 封面统一走本地代理（抖音图床校验 Referer，直连一半是空白）
        if cv.startswith("http"):
            cv = "/dyimg?u=" + quote(cv, safe="")
        items.append({
            "id": r["id"], "_dy": True, "aweme_id": aid,
            "title": info.get("desc") or ("抖音作品 " + aid),
            "name": info.get("desc") or "",
            "desc": info.get("desc") or "",          # 播放队列用（与 dy_posts 同名字段）
            "author": key,
            "author_ok": bool(key and key in have),
            "nickname": info.get("nickname") or "",
            "avatar": info.get("avatar") or "",
            "sec_uid": info.get("sec_uid") or "",
            "cover": cv,
            "raw_cover": info.get("raw_cover") or "",
            "url": info.get("url") or ("https://www.douyin.com/video/" + aid),
            "digg": info.get("digg") or 0,
            "digged": bool(info.get("digged")),
            "dur": info.get("duration") or 0,
            "mtime": info.get("at") or r["ts"],
            "at": info.get("at") or 0,
            "liked": mode == "liked", "fav": mode == "fav",
            "faved": mode == "fav",
            # 这条线上作品是否已经被归档到本地归档目录（按作品 id 判；幽灵行不算）
            "archived": bool(arch_has_id(aid)),
            # 点赞那一刻存下的播放地址（本地代理路径，过期与否都直接试播，不再拉抖音列表）
            "src": info.get("src") or "",
            "imgs": info.get("imgs") or [],
            "music": info.get("music") or "",
            "music_title": info.get("music_title") or "",
            "_ts": r["ts"], "_ord": r["ord"],
        })

    rev = direction == "asc"
    if sort in ("time", "default"):
        # 「按时间」= **标记那一刻**（点赞/收藏的时间），不是作品发布时间。
        # 以前这里用 mtime（对 dy 项 = info.at = 作品发布时间），和本地账的 f.ts
        # 不是一回事，用户看着就像「按时间没生效」。
        items.sort(key=lambda x: (x["_ts"] or 0), reverse=rev)
    else:
        # 自定义拖拽序：null(1000000000) 永远在末尾，不跟着方向翻；
        # 只在 ord 内部按方向排，ts 兜底同向。这样倒序仍是「有排过序的在前、没排过的在后」。
        items.sort(key=lambda x: (x["_ord"] is None,
                                  (x["_ord"] if x["_ord"] is not None else 0) * (-1 if rev else 1),
                                  x["_ts"] * (-1 if rev else 1)))

    total = len(items)
    return {"items": items[offset:offset + limit], "total": total, "mode": mode,
            "offset": offset, "scope": "dy",
            "local_total": local_total, "dy_total": total}


def _day_ts(s, end=False):
    """'YYYY-MM-DD' → 本地时区当天 0 点的时间戳（end=True 时 +1 天，作开区间上界）。

    非法 / 空值返回 None（= 这一端不限）。日期筛选是「人按日历点的」，
    所以用本地时区切天，不用 UTC —— 否则东八区会整体偏 8 小时，
    「今天」的作品在早上 8 点前全被算到昨天。
    """
    s = (s or "").strip()
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", s):
        return None
    try:
        t = time.mktime(time.strptime(s, "%Y-%m-%d"))
    except (ValueError, OverflowError):
        return None
    return t + (86400 if end else 0)


def q_items(params):
    mode = (params.get("mode", ["rec"])[0] or "rec").lower()
    limit = min(int(params.get("limit", ["24"])[0] or 24), 200)
    offset = max(int(params.get("offset", ["0"])[0] or 0), 0)
    seed = int(params.get("seed", ["0"])[0] or 0)
    author = params.get("author", [""])[0]
    q = params.get("q", [""])[0].strip()
    one_id = params.get("id", [""])[0].strip()   # 按视频 id 精确取一条（刷新后定位到那个视频）
    # 按 id 清单批量取（「识别画面」的相似结果：顺序由调用方按相似度排，这里只负责取数）
    id_list = [x.strip() for x in (params.get("ids", [""])[0] or "").split(",") if x.strip()]
    sort = (params.get("sort", ["custom"])[0] or "custom").lower()
    if sort not in ("custom", "time", "default", "digg"):
        sort = "custom"
    # 排序方向：desc = 原来的单向（默认），asc = 再点一次当前排序项翻过来的倒序。
    # D 管原来写死 DESC 的那几段，A 管原来隐式 ASC 的（拖拽序 / 随机序）。
    direction = (params.get("dir", ["desc"])[0] or "desc").lower()
    if direction not in ("asc", "desc"):
        direction = "desc"
    D = "ASC" if direction == "asc" else "DESC"
    A = "DESC" if direction == "asc" else "ASC"
    # 收藏夹筛选：''/'all' 全部、'0' 未分类、数字 = 自定义夹
    coll = (params.get("coll", [""])[0] or "").strip()
    if coll != "0" and not coll.isdigit():
        coll = ""
    # 作者页作品列表的「已点赞 / 已收藏」过滤（收藏模式还能再按收藏夹筛）
    mark = (params.get("mark", [""])[0] or "").lower()
    if mark not in ("liked", "fav"):
        mark = ""
    # 时间基准：tsrc=name（前端「时间用发布」开关打开）时优先文件名里的发布时间，
    # 没有就回落文件属性 mtime；关掉开关就是纯 v.mtime，跟以前一模一样。
    # 排序和「按时间筛选」必须跟着同一个基准走 —— 否则显示的是发布时间、筛的却是下载时间。
    tm = ("COALESCE(NULLIF(v.ntime,0), v.mtime)"
          if (params.get("tsrc", [""])[0] or "").lower() == "name" else "v.mtime")
    # ── 通用筛选：日期区间 / 时长 / 图文 / 横竖屏 / 看过（+「更多筛选」新增项）──
    # 这些不依赖 mode，作者页筛选面板在用；收藏/点赞/搜索带同样参数也生效。
    # 日期一律按**本地时区当天 0 点**切，dto 含当天（+86400 作为开区间上界）。
    dfrom = _day_ts(params.get("dfrom", [""])[0])
    dto = _day_ts(params.get("dto", [""])[0], end=True)
    durf = (params.get("dur", [""])[0] or "").strip()
    alb = (params.get("alb", [""])[0] or "").strip()
    hz = (params.get("hz", [""])[0] or "").strip()
    seen = (params.get("seen", [""])[0] or "").strip()
    altf = (params.get("alt", [""])[0] or "").strip()
    ntf = (params.get("nt", [""])[0] or "").strip()
    # 条件筛选（可以任意组合，全部走 SQL，翻页/总数一致）。
    # 「关键字 / 赞数档 / 时间档 / 归档 / 大小 / 作品id」这六项原来只认作者页；
    # 2026-11-21 推荐页也加了同一套筛选面板，这里一并放行（search / fav / liked
    # 不带这些参数，多读几个空串不影响什么）。
    AF_KEYS = {"kw": "", "dg": "", "age": "", "arch": "", "mb": "", "aw": ""}
    af = {}
    if not one_id:
        for k in AF_KEYS:
            af[k] = (params.get(k, [""])[0] or "").strip()

    # 点赞/收藏：本地作品 和 抖音线上标记（dy_<id>）是**两本账**，用 scope 分开取
    if mode in ("fav", "liked") and not one_id:
        scope = (params.get("scope", ["local"])[0] or "local").lower()
        if scope == "dy":
            return _q_dy_marks(mode, sort, limit, offset, coll, direction)

    where = ["v.missing=0"]
    args = []
    join = ""
    if one_id:
        where.append("v.id = ?")
        args.append(one_id)
    elif id_list:
        where.append("v.id IN (%s)" % ",".join("?" * len(id_list)))
        args += id_list
    elif mode == "author" and author:
        scope = (params.get("scope", ["all"])[0] or "all").lower()
        if scope not in ("all", "mine", "shared"):
            scope = "all"
        if scope == "mine":
            where.append("v.author = ? AND (v.alt_ids IS NULL OR v.alt_ids = '')")
            args.append(author)
        elif scope == "shared":
            where.append("v.alt_ids LIKE ? ESCAPE '\\'")
            args.append(f'%"{_like_escape(author)}"%')
        else:
            # 全部 = 本号 + 共有 + **所有「同人异号」关联号自己的作品**。
            # 原来只拼了本号，关联号（如 29017216537 ↔ miemie_yy. 的 113 条）一条都
            # 不出来 —— 用户报「同人异号后面的『全部』不生效」就是这个。
            like = f'%"{_like_escape(author)}"%'
            conds, cargs = ["v.author = ?", "v.alt_ids LIKE ? ESCAPE '\\'"], [author, like]
            try:
                cn = connect()
                try:
                    # 集合互联：整个同人组都算（不是只看直接相邻的那一个号）
                    for x in _person_group(cn, author):
                        if _norm_key(x) == _norm_key(author):
                            continue
                        conds.append("v.author = ?")
                        cargs.append(x)
                finally:
                    cn.close()
            except Exception:                                 # noqa: BLE001
                pass
            where.append("(" + " OR ".join(conds) + ")")
            args += cargs
    elif mode == "search" and q:
        # 关键词搜索：标题 / 文件名 / 作者键 LIKE，加上「作者资料（昵称或备注）命中的号」。
        # 2026-12-20 用户：「搜索没有关联到 备注」还要支持「翠花 → 26966478774」这种
        # 多号文件第二段号（自己 0 条作品，139 条挂在主号 29401579653 名下、alt_ids 带它，
        # person_links 关联）→ 命中号的作品范围先在这里圈好，SQL 里只留一个 IN。
        # 🔴 不能把 json_each(v.alt_ids) / person_links 放在 OR 里逐行 EXISTS：
        #    8.9 万行每行都跑一遍 json_each + 两个子查询，实测 117ms（原来 24ms）。
        like = f"%{q}%"
        _c = connect()
        try:
            hits = {r[0] for r in _c.execute(
                "SELECT author FROM profiles WHERE nickname LIKE ? OR COALESCE(note,'') LIKE ?",
                (like, like))}
            scope = set(hits)
            if hits:
                # 多号共有：alt_ids 里含任一命中号 → 这条作品的 author 也算命中
                # （只加 author，不把 alt 里其它号也扩进来，避免误伤只挂那一个号的别条作品）
                for a, alt in _c.execute(
                        "SELECT DISTINCT author, alt_ids FROM videos "
                        "WHERE alt_ids IS NOT NULL AND alt_ids <> ''"):
                    try:
                        ids = json.loads(alt)
                    except Exception:
                        continue
                    if isinstance(ids, list) and hits.intersection(ids):
                        scope.add(a)
                # 同人关联号（集合互联：沿 person_links 传递闭包，多跳的整个组都拉齐）
                if scope:
                    todo = set(scope)
                    while todo:
                        batch = sorted(todo)
                        todo = set()
                        _ph = ",".join("?" * len(batch))
                        for (x,) in _c.execute(
                                f"SELECT b FROM person_links WHERE a IN ({_ph}) "
                                f"UNION SELECT a FROM person_links WHERE b IN ({_ph})",
                                batch + batch):
                            if x and x not in scope:
                                scope.add(x)
                                todo.add(x)
        finally:
            _c.close()
        if scope:
            where.append("(v.title LIKE ? OR v.author LIKE ? OR v.name LIKE ? "
                         "OR v.author IN (SELECT value FROM json_each(?)))")
            args += [like, like, like, json.dumps(sorted(scope), ensure_ascii=False)]
        else:
            where.append("(v.title LIKE ? OR v.author LIKE ? OR v.name LIKE ?)")
            args += [like, like, like]
    elif mode == "fav":
        join = "JOIN fav f ON f.id = v.id"
    elif mode == "liked":
        join = "JOIN liked f ON f.id = v.id"

    # 作者页 + 已点赞/已收藏过滤：跟收藏页同款 JOIN，只是排序仍走作者页规则
    if mode == "author" and mark:
        join = "JOIN fav f ON f.id = v.id" if mark == "fav" else "JOIN liked f ON f.id = v.id"

    # 收藏夹归档筛选（收藏页 / 作者页的已收藏过滤）
    if coll and (mode == "fav" or (mode == "author" and mark == "fav")):
        if coll == "0":
            where.append("NOT EXISTS(SELECT 1 FROM coll_items ci WHERE ci.vid = v.id)")
        else:
            where.append("EXISTS(SELECT 1 FROM coll_items ci "
                         "WHERE ci.vid = v.id AND ci.coll_id = ?)")
            args.append(int(coll))

    # ── 作者页条件筛选：关键字 / 赞数档 / 时间档 / 归档 / 大小 / 有无作品id ──
    # 全部塞进 WHERE，COUNT 与分页用同一套条件，翻页不会前后不一致。
    if af:
        if af["kw"]:
            k = f"%{af['kw']}%"
            where.append("(v.title LIKE ? OR v.name LIKE ?)")
            args += [k, k]
        dg = af["dg"]
        if dg == "0":
            where.append("COALESCE(v.ndigg,0) <= 0")
        elif dg == "1k":
            where.append("COALESCE(v.ndigg,0) > 0 AND COALESCE(v.ndigg,0) < 1000")
        elif dg == "10k":
            where.append("COALESCE(v.ndigg,0) >= 1000 AND COALESCE(v.ndigg,0) < 10000")
        elif dg == "100k":
            where.append("COALESCE(v.ndigg,0) >= 10000")
        age = af["age"]
        if age in ("7", "30", "90", "365"):
            where.append(f"{tm} >= ?")
            args.append(time.time() - int(age) * 86400)
        elif age == "old":
            where.append(f"{tm} < ?")
            args.append(time.time() - 365 * 86400)
        if af["arch"] in ("1", "0"):
            aroot = _arch_root()
            if not aroot:
                where.append("1=0" if af["arch"] == "1" else "1=1")
            else:
                pre = _like_escape(aroot.rstrip("\\/") + os.sep) + "%"
                rn = os.path.basename(aroot.rstrip("\\/"))
                cond = "(v.path LIKE ? ESCAPE '\\' OR v.root = ?)"
                if af["arch"] == "1":
                    where.append(cond)
                    args += [pre, rn]
                else:
                    where.append("NOT " + cond)
                    args += [pre, rn]
        mb = af["mb"]
        if mb == "10":
            where.append("v.size < 10485760")
        elif mb == "100":
            where.append("v.size >= 10485760 AND v.size < 104857600")
        elif mb == "gt100":
            where.append("v.size >= 104857600")
        if af["aw"] == "1":
            where.append("COALESCE(v.aweme,'') <> ''")
        elif af["aw"] == "0":
            where.append("COALESCE(v.aweme,'') = ''")

    # ── 作者主页作品区专用筛选：文件名搜索（fname）/ 根目录下拉（root）──
    # 两个都是通用条件（不看 mode），只对传了参数的请求生效；作者页工具条上用。
    fname = (params.get("fname", [""])[0] or "").strip()
    if fname:
        where.append("v.name LIKE ? ESCAPE '\\'")
        args.append("%" + _like_escape(fname) + "%")
    rootf = (params.get("root", [""])[0] or "").strip()
    if rootf:
        where.append("v.root = ?")
        args.append(rootf)

    # ── 通用筛选条件（任何 mode 都认）──
    if dfrom is not None:
        where.append(f"{tm} >= ?")
        args.append(dfrom)
    if dto is not None:
        where.append(f"{tm} < ?")
        args.append(dto)
    if durf in ("0", "s", "m", "l", "xl"):
        if durf == "0":       # 时长没探到（老文件 / 图文）
            where.append("COALESCE(v.dur,0) <= 0")
        elif durf == "s":
            where.append("v.dur > 0 AND v.dur < 15")
        elif durf == "m":
            where.append("v.dur >= 15 AND v.dur < 60")
        elif durf == "l":
            where.append("v.dur >= 60 AND v.dur < 180")
        else:
            where.append("v.dur >= 180")
    if alb == "1":
        where.append("COALESCE(v.album,'') <> ''")
    elif alb == "0":
        where.append("COALESCE(v.album,'') = ''")
    if hz == "v":
        where.append("v.w > 0 AND v.h > 0 AND v.h > v.w")
    elif hz == "h":
        where.append("v.w > 0 AND v.h > 0 AND v.w > v.h")
    elif hz == "s":
        where.append("v.w > 0 AND v.h > 0 AND v.w = v.h")
    if seen == "1":
        where.append("EXISTS(SELECT 1 FROM history hs WHERE hs.id = v.id)")
    elif seen == "0":
        where.append("NOT EXISTS(SELECT 1 FROM history hs WHERE hs.id = v.id)")
    if altf == "1":
        # 多号共有：文件名里带过不止一个抖音号（老下载器把几个号合并下载的）
        where.append("COALESCE(v.alt_ids,'') <> ''")
    elif altf == "0":
        where.append("COALESCE(v.alt_ids,'') = ''")
    if ntf == "1":
        # 有没有文件名里的发布时间（尾部元数据 / 油猴模板带进来的）
        where.append("COALESCE(v.ntime,0) > 0")
    elif ntf == "0":
        where.append("COALESCE(v.ntime,0) <= 0")

    w = " AND ".join(where)
    # 点赞/收藏的「标记那一刻」（fav/liked.ts）：这一页要显示、也要按它排序。
    # 只有 JOIN 了 fav/liked 的查询才有这一列，其它列表补 0 占位。
    mark_sel = (", COALESCE(f.ts,0) AS mark_ts"
                if ("JOIN fav f" in join or "JOIN liked f" in join) else ", 0 AS mark_ts")
    if sort == "digg":
        # 按点赞（下载那一刻的快照，来自文件名）。没赞数的（0）统一排最后，
        # 同赞数再按时间 —— 否则几万个 0 赞文件之间顺序随机，翻页会来回跳。
        order = f"ORDER BY COALESCE(v.ndigg,0) {D}, {tm} {D}"
    elif sort == "time" and mode in ("fav", "liked") and not one_id:
        # 点赞/收藏的「按时间」= **标记那一刻**（fav/liked.ts），不是作品发布时间；
        # 也不能让拖拽序 f.ord 压在前头 —— 否则跟「自定义排序」一模一样，看着像没生效。
        order = f"ORDER BY f.ts {D}, v.id {A}"
    elif sort == "time" and mode in ("author", "rec", "new", "search"):
        # 「按时间」在推荐页也要认（推荐默认是 rnd 打散）；作者页另有拖拽序，见下面
        order = f"ORDER BY {tm} {D}"
    else:
        order = {
            "rec": f"ORDER BY ((v.rnd + {seed}) % 997) {A}, v.id {A}",
            "new": f"ORDER BY {tm} {D}",
            # 作者页本地作品：手动拖拽顺序优先（ord NULL = 没排过，按时间兜底）
            "author": f"ORDER BY COALESCE(v.ord, 1000000000) {A}, {tm} {D}",
            "search": f"ORDER BY {tm} {D}",
            # 精确取一条时点赞/收藏也可能走到这（刷新定位），拖拽序优先
            "fav": f"ORDER BY COALESCE(f.ord, 1000000000) {A}, f.ts {D}",
            "liked": f"ORDER BY COALESCE(f.ord, 1000000000) {A}, f.ts {D}",
        }.get(mode, f"ORDER BY {tm} {D}")

    conn = connect()
    # 搜索（2026-12-20 用户：「搜索变慢了 优化」）一次全表扫把「总分页数 + 本页 id」
    # 一起算出来（COUNT(*) OVER()），不用先 COUNT 再取行两遍扫描。ORDER BY 写成
    # `(tm)+0` 禁掉 idx_videos_mtime 倒序逐条回表 —— 命中稀有时走索引要走完 8.9 万条
    # （实测 100~130ms），全表扫只要 ~30ms（宽命中如 mp4 排序 8.9 万条约 90ms，仍可接受）。
    # profiles/history/fav 的 JOIN 挪到按 id 取整行那一步（只跑本页几十行）。
    _search_ids = None
    if mode == "search" and q:
        _r = conn.execute(
            f"SELECT v.id, COUNT(*) OVER() AS _total FROM videos v {join} WHERE {w} "
            f"ORDER BY ({tm})+0 {D} LIMIT ? OFFSET ?",
            args + [limit, offset]).fetchall()
        total = _r[0]["_total"] if _r else None
        if total is None:
            total = conn.execute(
                f"SELECT COUNT(*) FROM videos v {join} WHERE {w}", args).fetchone()[0]
        else:
            _search_ids = [r["id"] for r in _r]
    else:
        # 计数不需要 profiles（WHERE 里的资料条件已经改成 IN 子查询了），去掉这个 LEFT JOIN
        total = conn.execute(
            f"SELECT COUNT(*) FROM videos v {join} WHERE {w}", args).fetchone()[0]
    _sel = f"""SELECT v.id, v.author, v.title, v.root, v.size, v.mtime, v.name, v.douyin, v.aweme, v.path,
               COALESCE(v.album,'') AS album,
               COALESCE(v.ntime,0) AS ntime,
               COALESCE(v.ndigg,0) AS ndigg{mark_sel},
               EXISTS(SELECT 1 FROM fav WHERE fav.id=v.id) AS fav,
               EXISTS(SELECT 1 FROM liked WHERE liked.id=v.id) AS likedf,
               EXISTS(SELECT 1 FROM followed WHERE followed.author=v.author) AS fwed,
               COALESCE(h.pos,0) AS pos, COALESCE(h.dur,0) AS dur,
               COALESCE(p.nickname,'') AS p_nick, COALESCE(p.avatar_file,'') AS p_ava,
               COALESCE(p.follower,0) AS p_fans, COALESCE(p.dy_id,'') AS p_dy,
               COALESCE(p.sec_uid,'') AS p_sec, COALESCE(p.signature,'') AS p_sig,
               COALESCE(p.following,0) AS p_follow, COALESCE(p.likes,0) AS p_likes,
               COALESCE(p.works,0) AS p_works, COALESCE(p.ip_loc,'') AS p_ip,
               COALESCE(p.age,0) AS p_age, COALESCE(p.gender,'') AS p_gender,
               COALESCE(p.city,'') AS p_city,
               COALESCE(p.fail,0) AS p_fail, COALESCE(p.fail_reason,'') AS p_fail_msg,
               COALESCE(p.bg,'') AS p_bg, COALESCE(p.updated_at,0) AS p_at,
               COALESCE(p.verify,'') AS p_verify, COALESCE(p.school,'') AS p_school,
               COALESCE(p.cover_color,'') AS p_color, COALESCE(p.live,0) AS p_live,
               COALESCE(p.secret,0) AS p_secret, COALESCE(p.follow_status,0) AS p_fstat,
               COALESCE(p.mix_count,0) AS p_mix, COALESCE(p.favoriting,0) AS p_fav_n,
               COALESCE(p.uid,'') AS p_uid"""
    _tail = f"""FROM videos v {join} LEFT JOIN history h ON h.id = v.id
        LEFT JOIN profiles p ON p.author = v.author"""
    if _search_ids is not None:
        # 搜索：id 顺序已经定好（含排序/分页），这里只按 id 取整行再按原顺序排回
        rows = []
        if _search_ids:
            _ph = ",".join("?" * len(_search_ids))
            _got = {r["id"]: r for r in conn.execute(
                _sel + " " + _tail + f" WHERE v.id IN ({_ph})", _search_ids).fetchall()}
            rows = [_got[i] for i in _search_ids if i in _got]
    else:
        rows = conn.execute(
            _sel + " " + _tail + f" WHERE {w} {order} LIMIT ? OFFSET ?",
            args + [limit, offset]).fetchall()
    # 顺手补上「每个作者共有多少个作品」，前端资料页要显示「作品 N」
    counts = {}
    auths = sorted({r["author"] for r in rows if r["author"]})
    if auths:
        ph = ",".join("?" * len(auths))
        for a, n in conn.execute(
                f"SELECT author, COUNT(*) FROM videos WHERE missing=0 AND author IN ({ph}) "
                "GROUP BY author", auths):
            counts[a] = n
    conn.close()

    items = [_row_to_item(r, counts) for r in rows]
    out = {"items": items, "total": total, "mode": mode, "offset": offset}
    if mode in ("fav", "liked"):
        conn = connect()
        try:
            dy_total = conn.execute(
                f"SELECT COUNT(*) FROM {mode} WHERE id GLOB 'dy_*'").fetchone()[0]
            # 本地那条账的总数（不受收藏夹筛选影响，页签上要显示整本账）
            local_total = conn.execute(
                f"SELECT COUNT(*) FROM {mode} WHERE id NOT GLOB 'dy_*'").fetchone()[0]
        finally:
            conn.close()
        out.update({"scope": "local", "local_total": local_total, "dy_total": dy_total})
    return out


# ---------------------------------------------------------------- 大屏面板
# 「大屏」页的自定义面板：无缝拼接多个本地视频同时播放。
# 面板配置（名字 / 排列档位 / 视频 id 列表）存库，多设备/重启都在。
WALL_LAYOUTS = ("auto", "custom", "1", "2", "3", "4", "6", "9", "12", "16", "25")
# 固定档位的同格数变体：'<格数>~<行数>'（如 '4~1' = 四宫格 1 行 4 列；'9~2' = 九宫格两行 5+4；'25~2' = 两行 13+12）
# 行数 1..格数 都合法（不均分的 4+5 / 12+13 也行）；是否「合理」由前端按画面占比过滤
_WALL_LAY_VAR_RE = re.compile(r"^(2|3|4|6|9|12|16|25)~([1-9]|[12][0-9])$")
# 自动排列的变体：'auto~<行数>'（行数 1..36）或 'auto~<行数>~<第几种>'（同一行数下接近满屏的多种切法，第 2..99 种）
# 同样由前端按画面占比筛选合理排法
_WALL_AUTO_VAR_RE = re.compile(r"^auto~([1-9]|[12][0-9]|3[0-6])(?:~([1-9]|[1-9][0-9]))?$")


def wall_lay_ok(lay):
    lay = str(lay or "").strip()
    if lay in WALL_LAYOUTS or _WALL_AUTO_VAR_RE.match(lay):
        return True
    m = _WALL_LAY_VAR_RE.match(lay)
    if not m:
        return False
    cap, rc = int(m.group(1)), int(m.group(2))
    return 1 <= rc <= cap


WALL_MAX = 36
# 图文作品（album）里的一段视频单独进大屏面板：面板里记成合成 id `<作品id>~s<素材下标>`，
# 和整条图文 `<作品id>`（轮播）是两条独立条目，可以同时存在、互不影响
_WALL_SEG_RE = re.compile(r"^([0-9A-Za-z_-]+)~s(\d+)$")
# 同一个视频/视频段在同一个面板里再加一份：合成 id `<基础条目>~cN`（N 从 1 起），
# 每份是独立条目：起止点 / 大小 / 精选 / 隐藏互不影响，可以各设不同的起止点片段。
_WALL_CLIP_RE = re.compile(r"^(.+)~c(\d+)$")


def wall_clip_base(vid):
    """去掉「同一视频多份」的 ~cN 后缀，得到基础条目 id。"""
    v = str(vid or "")
    m = _WALL_CLIP_RE.match(v)
    return m.group(1) if m else v


def wall_clip_no(vid):
    """该面板条目是第几份片段副本（基础条目返回 0）。"""
    m = _WALL_CLIP_RE.match(str(vid or ""))
    return int(m.group(2)) if m else 0


def _norm_wall_trim(tv):
    """起止点数据规范化：单段存 {"s","e"}；多段再加 "segs": [[s,e],...]（按起点排序）。
    没有任何有效段返回 None（= 没设起止点 / 清除）。"""
    if not isinstance(tv, dict):
        return None
    segs = []
    raw = tv.get("segs")
    if isinstance(raw, list):
        for x in raw:
            if isinstance(x, (list, tuple)) and len(x) >= 2:
                a, b = x[0], x[1]
            elif isinstance(x, dict):
                a, b = x.get("s"), x.get("e")
            else:
                continue
            try:
                a = max(0.0, float(a or 0))
                b = max(0.0, float(b or 0))
            except (TypeError, ValueError):
                continue
            if b > a + 0.05:
                segs.append([round(a, 3), round(b, 3)])
    if not segs and not isinstance(raw, list):
        try:
            a = max(0.0, float(tv.get("s") or 0))
            b = max(0.0, float(tv.get("e") or 0))
        except (TypeError, ValueError):
            return None
        if b > a + 0.05:
            segs.append([round(a, 3), round(b, 3)])
    if not segs:
        return None
    segs.sort(key=lambda x: (x[0], x[1]))
    if len(segs) == 1:
        return {"s": segs[0][0], "e": segs[0][1]}
    return {"s": segs[0][0], "e": segs[0][1], "segs": segs}


def wall_seg_parse(vid):
    """面板条目 → (图文作品 id, 素材下标)；不是「单独视频段」返回 None。"""
    v = wall_clip_base(vid)
    m = _WALL_SEG_RE.match(v)
    return (m.group(1), int(m.group(2))) if m else None


_WALL_EXT_RE = re.compile(r"^wxt_[A-Za-z0-9_]+$")


def wall_ext_path(vid):
    """系统拖进大屏的外部视频（id 形如 wxt_...）在 data/wall_ext 里的文件路径。"""
    vid = str(vid or "")
    if not _WALL_EXT_RE.match(vid):
        return None
    try:
        if not WALL_EXT.is_dir():
            return None
        for p in WALL_EXT.glob(vid + ".*"):
            if p.is_file() and p.suffix.lower() != ".json" and p.suffix.lower() != ".part":
                return str(p)
    except OSError:
        return None
    return None


def wall_ext_info(vid):
    fp = wall_ext_path(vid)
    if not fp:
        return None
    meta = {}
    try:
        mp = WALL_EXT / (str(vid) + ".json")
        if mp.is_file():
            meta = json.loads(mp.read_text(encoding="utf-8") or "{}")
    except Exception:                                          # noqa: BLE001
        meta = {}
    name = str(meta.get("title") or os.path.basename(fp))
    return {"path": fp, "title": name, "name": name}


def wall_vid_ok(conn, vid):
    """这个面板条目是否可用：普通本地视频、图文里的一段视频，或从系统拖进大屏的外部视频。"""
    raw = wall_clip_base(str(vid or "").strip())
    if raw.startswith("wxt_"):
        return bool(wall_ext_path(raw))
    seg = wall_seg_parse(raw)
    if seg:
        base, idx = seg
        row = conn.execute("SELECT album, missing FROM videos WHERE id=?", (base,)).fetchone()
        if not row or row["missing"]:
            return False
        al = album_parse(row["album"])
        files = (al or {}).get("files") or []
        return 0 <= idx < len(files) and files[idx].get("k") == "video"
    if not raw or raw.startswith("dy_"):
        return False
    return bool(conn.execute("SELECT 1 FROM videos WHERE id=? AND missing=0",
                             (raw,)).fetchone())


def _wall_row(r):
    try:
        vids = json.loads(r["vids"] or "[]")
    except Exception:                                          # noqa: BLE001
        vids = []
    if not isinstance(vids, list):
        vids = []
    vids = [str(x) for x in vids if x][:WALL_MAX]
    lay = (r["layout"] or "auto").strip()
    if not wall_lay_ok(lay):
        lay = "auto"
    try:
        geo = json.loads(r["geo"] or "{}") if "geo" in r.keys() else {}
    except Exception:                                          # noqa: BLE001
        geo = {}
    if not isinstance(geo, dict):
        geo = {}
    try:
        sizes = json.loads(r["sizes"] or "{}") if "sizes" in r.keys() else {}
    except Exception:                                          # noqa: BLE001
        sizes = {}
    if not isinstance(sizes, dict):
        sizes = {}
    # hidden：自定义排列里被收进卡牌库隐藏的视频 id，只保留仍在 vids 里的
    try:
        raw_hidden = json.loads(r["hidden"] or "[]") if "hidden" in r.keys() else []
    except Exception:                                          # noqa: BLE001
        raw_hidden = []
    hidden = [str(x) for x in raw_hidden if x and str(x) in vids] if isinstance(raw_hidden, list) else []
    # trims：每个视频在大屏里设置的播放起止点 {vid: {"s": 起点秒, "e": 终点秒}}（播到终点回到起点循环）
    try:
        raw_trims = json.loads(r["trims"] or "{}") if "trims" in r.keys() else {}
    except Exception:                                          # noqa: BLE001
        raw_trims = {}
    trims = {}
    if isinstance(raw_trims, dict):
        for tk, tv in raw_trims.items():
            if str(tk) not in vids:
                continue
            nt = _norm_wall_trim(tv)
            if nt:
                trims[str(tk)] = nt
    # feats：勾选为「精选」的视频 id 列表（只保留仍在 vids 里的、去重）
    try:
        raw_feats = json.loads(r["feats"] or "[]") if "feats" in r.keys() else []
    except Exception:                                          # noqa: BLE001
        raw_feats = []
    feats = []
    if isinstance(raw_feats, list):
        for fv in raw_feats:
            fv = str(fv or "")
            if fv in vids and fv not in feats:
                feats.append(fv)
    return {"id": int(r["id"]), "name": r["name"] or "", "layout": lay,
            "vids": vids, "geo": geo, "sizes": sizes, "hidden": hidden, "trims": trims,
            "feats": feats,
            "ord": int(r["ord"] or 0), "updated_at": r["updated_at"] or 0}


def wall_list():
    """全部面板（按 ord 排序），顺手把每个面板的作品整行也带上（顺序按面板里的顺序）。"""
    conn = connect()
    try:
        rows = conn.execute("SELECT * FROM wall_panels ORDER BY ord, id").fetchall()
        panels = [_wall_row(r) for r in rows]
    finally:
        conn.close()
    base_ids = []
    for p in panels:
        for v in p["vids"]:
            b = wall_clip_base(v)
            seg = wall_seg_parse(b)
            actual = seg[0] if seg else b
            if actual not in base_ids:
                base_ids.append(actual)
    items_map = {}
    if base_ids:
        try:
            d = q_items({"ids": [",".join(base_ids)],
                         "limit": [str(min(200, len(base_ids)))]})
            for it in d.get("items", []):
                items_map[str(it["id"])] = it
        except Exception:                                      # noqa: BLE001
            pass

    def item_for(v):
        """面板条目 → 前端卡片字典：普通作品原样；`<id>~s<idx>` 由所属图文克隆一份、只带这一段视频；
        `<基础条目>~cN` 是同一视频/视频段再加的一份独立片段副本（id 保持合成 key，起止点各自独立）；
        `wxt_...` 是从系统直接拖进大屏的外部视频（不在本地库里）。"""
        if v in items_map:
            return items_map[v]
        b = wall_clip_base(v)
        if b != v:
            bi = item_for(b)
            if not bi:
                return None
            cp = dict(bi)
            cp["id"] = v
            cp["_clip"] = wall_clip_no(v)
            cp["_clipBase"] = b
            return cp
        ext = wall_ext_info(b)
        if ext:
            t = ext["title"]
            return {"id": v, "author": "外部拖入", "nickname": "外部拖入",
                    "title": t, "name": t, "album": None, "_wallExt": 1}
        seg = wall_seg_parse(b)
        if not seg:
            return None
        base, idx = seg
        it = items_map.get(base)
        if not it:
            return None
        files = ((it.get("album") or {}).get("files") or [])
        if idx >= len(files) or files[idx].get("k") != "video":
            return None
        cp = dict(it)
        cp["id"] = v
        cp["album"] = None
        cp["_seg"] = idx
        cp["_base"] = base
        vn = sum(1 for f in files[:idx + 1] if (f or {}).get("k") == "video")
        cp["title"] = ((it.get("title") or it.get("name") or "") + " · 视频段 %d" % vn).strip()
        return cp

    for p in panels:
        got = [item_for(v) for v in p["vids"]]
        p["items"] = [x for x in got if x]
        p["missing"] = [v for v, x in zip(p["vids"], got) if x is None]
    return {"ok": True, "panels": panels}


def wall_op(body):
    """大屏面板增删改：create / rename / delete / layout / add / remove / reorder / order。
    每个成功操作都把最新面板列表（wall_list）一起返回，前端直接重画。"""
    op = (body.get("action") or body.get("op") or "").strip()
    pid = body.get("id")
    conn = connect()
    try:
        cur = conn.execute("SELECT * FROM wall_panels WHERE id=?",
                           (int(pid),)).fetchone() if pid not in (None, "") else None
        if op == "create":
            name = (body.get("name") or "").strip()[:40]
            n = conn.execute("SELECT COALESCE(MAX(ord),0)+1 FROM wall_panels").fetchone()[0]
            if not name:
                name = "面板 %d" % n
            cur2 = conn.execute(
                "INSERT INTO wall_panels(name,layout,vids,ord,updated_at) VALUES(?,?,?,?,?)",
                (name, "auto", "[]", n, time.time()))
            conn.commit()
            return {"ok": True, "id": cur2.lastrowid, "panels": wall_list()["panels"]}
        if op == "clear_sizes" and pid in (None, ""):
            # 清掉所有面板「记住自定义大小」的缓存
            conn.execute("UPDATE wall_panels SET sizes='{}', updated_at=?", (time.time(),))
            conn.commit()
            return {"ok": True, "panels": wall_list()["panels"]}
        if not cur:
            return {"ok": False, "error": "面板不存在"}
        p = _wall_row(cur)
        extra = {}
        if op == "clear_sizes":
            # 只清这一个面板记住的大小
            conn.execute("UPDATE wall_panels SET sizes='{}', updated_at=? WHERE id=?",
                         (time.time(), p["id"]))
            conn.commit()
            return {"ok": True, "panels": wall_list()["panels"]}
        if op == "clone":
            base = (p["name"] or "面板").strip()[:32] or "面板"
            used = {r[0] for r in conn.execute("SELECT name FROM wall_panels")}
            name = (base + " 副本")[:40]
            k = 2
            while name in used:
                name = ("%s 副本 %d" % (base, k))[:40]
                k += 1
            n = conn.execute("SELECT COALESCE(MAX(ord),0)+1 FROM wall_panels").fetchone()[0]
            cur2 = conn.execute(
                "INSERT INTO wall_panels(name,layout,vids,geo,sizes,hidden,trims,feats,ord,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
                (name, p["layout"], json.dumps(p["vids"], ensure_ascii=False),
                 json.dumps(p["geo"], ensure_ascii=False),
                 json.dumps(p.get("sizes") or {}, ensure_ascii=False),
                 json.dumps(p.get("hidden") or [], ensure_ascii=False),
                 json.dumps(p.get("trims") or {}, ensure_ascii=False),
                 json.dumps(p.get("feats") or [], ensure_ascii=False), n, time.time()))
            conn.commit()
            return {"ok": True, "id": cur2.lastrowid, "panels": wall_list()["panels"]}
        if op == "rename":
            name = (body.get("name") or "").strip()[:40]
            if not name:
                return {"ok": False, "error": "名字不能为空"}
            conn.execute("UPDATE wall_panels SET name=?, updated_at=? WHERE id=?",
                         (name, time.time(), p["id"]))
        elif op == "delete":
            conn.execute("DELETE FROM wall_panels WHERE id=?", (p["id"],))
        elif op == "layout":
            lay = (body.get("layout") or "auto").strip()
            if not wall_lay_ok(lay):
                return {"ok": False, "error": "不支持的排列档位"}
            conn.execute("UPDATE wall_panels SET layout=?, geo='{}', hidden='[]', updated_at=? WHERE id=?",
                         (lay, time.time(), p["id"]))
        elif op == "add":
            vid = str(body.get("vid") or "").strip()
            if not vid or vid.startswith("dy_"):
                return {"ok": False, "error": "只支持本地视频"}
            if body.get("dup"):
                # 同一个视频 / 视频段再加一份进同一个面板：基础条目 + `~cN`（N 取没占用的最小正整数），
                # 独立条目：起止点、大小、精选、隐藏都各管各的，可设不同的起止点片段
                base = wall_clip_base(vid)
                if len(p["vids"]) >= WALL_MAX:
                    return {"ok": False, "error": "面板最多 %d 个视频" % WALL_MAX}
                if not wall_vid_ok(conn, base):
                    return {"ok": False, "error": "本地库里没有这个视频"}
                used = set(p["vids"])
                n = 1
                while ("%s~c%d" % (base, n)) in used:
                    n += 1
                nv = "%s~c%d" % (base, n)
                vids = p["vids"] + [nv]
                conn.execute("UPDATE wall_panels SET vids=?, geo='{}', updated_at=? WHERE id=?",
                             (json.dumps(vids, ensure_ascii=False), time.time(), p["id"]))
                extra["vid"] = nv
                extra["dup"] = True
            else:
                if vid in p["vids"]:
                    return {"ok": True, "existed": True, "panels": wall_list()["panels"]}
                if len(p["vids"]) >= WALL_MAX:
                    return {"ok": False, "error": "面板最多 %d 个视频" % WALL_MAX}
                if not wall_vid_ok(conn, vid):
                    return {"ok": False, "error": "本地库里没有这个视频"}
                vids = p["vids"] + [vid]
                conn.execute("UPDATE wall_panels SET vids=?, geo='{}', updated_at=? WHERE id=?",
                             (json.dumps(vids, ensure_ascii=False), time.time(), p["id"]))
        elif op == "remove":
            vid = str(body.get("vid") or "").strip()
            if body.get("all"):
                # 加入面板浮层点「已加入」：把这个视频（含用 ~cN 加的多份片段副本）一起移出
                tgt = wall_clip_base(vid)
                removed = [x for x in p["vids"] if wall_clip_base(x) == tgt]
            else:
                removed = [x for x in p["vids"] if x == vid]
            rset = set(removed)
            vids = [x for x in p["vids"] if x not in rset]
            sizes = {k: v for k, v in (p.get("sizes") or {}).items() if k not in rset}
            hidden = [x for x in (p.get("hidden") or []) if x not in rset]
            trims = {k: v for k, v in (p.get("trims") or {}).items() if k not in rset}
            feats = [x for x in (p.get("feats") or []) if x not in rset]
            conn.execute("UPDATE wall_panels SET vids=?, geo='{}', sizes=?, hidden=?, trims=?, feats=?, updated_at=? WHERE id=?",
                         (json.dumps(vids, ensure_ascii=False),
                          json.dumps(sizes, ensure_ascii=False),
                          json.dumps(hidden, ensure_ascii=False),
                          json.dumps(trims, ensure_ascii=False),
                          json.dumps(feats, ensure_ascii=False), time.time(), p["id"]))
        elif op == "size":
            # 记住 / 忘掉某个视频的自定义大小：w = 归一化宽度占比（相对舞台宽）；w 为空或 0 → 删掉这一条
            vid = str(body.get("vid") or "").strip()
            if vid not in p["vids"]:
                return {"ok": False, "error": "这个视频不在面板里"}
            sizes = dict(p.get("sizes") or {})
            raw = body.get("w")
            if raw in (None, "", 0, 0.0):
                sizes.pop(vid, None)
            else:
                try:
                    sw = max(0.03, min(1.0, float(raw)))
                except (TypeError, ValueError):
                    return {"ok": False, "error": "大小数据不对"}
                sizes[vid] = {"w": round(sw, 4)}
            conn.execute("UPDATE wall_panels SET sizes=?, updated_at=? WHERE id=?",
                         (json.dumps(sizes, ensure_ascii=False), time.time(), p["id"]))
        elif op == "swap":
            # 交换两个视频：位置都不变，只是互换视频内容。
            # 传了 geo（前端把当前所有播放框的矩形按交换后的归属整理好）→ 存成固定几何并切 custom，视觉上框完全不动；
            # 不传 geo（例如固定档位还有视频藏在卡牌库、DOM 不全）→ 只交换 vids 顺序，位置继续由原档位规则算
            a = str(body.get("a") or "").strip()
            b = str(body.get("b") or "").strip()
            if a == b or a not in p["vids"] or b not in p["vids"]:
                return {"ok": False, "error": "要交换的两个视频不都在面板里"}
            vids = list(p["vids"])
            ia, ib = vids.index(a), vids.index(b)
            vids[ia], vids[ib] = vids[ib], vids[ia]
            raw_geo = body.get("geo")
            if isinstance(raw_geo, dict) and raw_geo:
                clean = {}
                for vid in vids:
                    g = raw_geo.get(vid)
                    if not isinstance(g, dict):
                        continue
                    try:
                        x = max(0.0, min(1.0, float(g.get("x"))))
                        y = max(0.0, min(1.0, float(g.get("y"))))
                        w = max(0.02, min(1.0, float(g.get("w"))))
                        ar = max(0.1, min(10.0, float(g.get("ar") or 0.5625)))
                    except (TypeError, ValueError):
                        continue
                    item = {"x": round(x, 4), "y": round(y, 4),
                            "w": round(w, 4), "ar": round(ar, 4)}
                    if g.get("fix"):
                        item["fix"] = 1          # 这个框的宽高比已锁定成当前框的比例（交换后大小也不变）
                    clean[vid] = item
                conn.execute("UPDATE wall_panels SET vids=?, geo=?, layout='custom', updated_at=? WHERE id=?",
                             (json.dumps(vids, ensure_ascii=False),
                              json.dumps(clean, ensure_ascii=False), time.time(), p["id"]))
            else:
                conn.execute("UPDATE wall_panels SET vids=?, updated_at=? WHERE id=?",
                             (json.dumps(vids, ensure_ascii=False), time.time(), p["id"]))
        elif op == "reorder":
            want = [str(x) for x in (body.get("vids") or []) if str(x) in p["vids"]]
            # 只允许重排已有视频，不能借这个接口偷偷加/删
            vids = want + [x for x in p["vids"] if x not in want]
            lay = (body.get("layout") or "").strip()
            if wall_lay_ok(lay):
                conn.execute("UPDATE wall_panels SET vids=?, layout=?, geo='{}', updated_at=? WHERE id=?",
                             (json.dumps(vids[:WALL_MAX], ensure_ascii=False),
                              lay, time.time(), p["id"]))
            else:
                conn.execute("UPDATE wall_panels SET vids=?, geo='{}', updated_at=? WHERE id=?",
                             (json.dumps(vids[:WALL_MAX], ensure_ascii=False),
                              time.time(), p["id"]))
        elif op == "geo":
            # 自定义排列：每个播放框归一化位置 { vid: {x,y,w,ar} }，同时把 layout 切到 custom
            raw = body.get("geo") if isinstance(body.get("geo"), dict) else {}
            clean = {}
            for vid in p["vids"]:
                g = raw.get(vid)
                if not isinstance(g, dict):
                    continue
                try:
                    x = max(0.0, min(1.0, float(g.get("x"))))
                    y = max(0.0, min(1.0, float(g.get("y"))))
                    w = max(0.02, min(1.0, float(g.get("w"))))
                    ar = max(0.1, min(10.0, float(g.get("ar") or 0.5625)))
                except (TypeError, ValueError):
                    continue
                clean[vid] = {"x": round(x, 4), "y": round(y, 4),
                              "w": round(w, 4), "ar": round(ar, 4)}
            lay = (body.get("layout") or "custom").strip()
            if not wall_lay_ok(lay):
                lay = "custom"
            conn.execute("UPDATE wall_panels SET geo=?, layout=?, updated_at=? WHERE id=?",
                         (json.dumps(clean, ensure_ascii=False), lay, time.time(), p["id"]))
        elif op == "place":
            # 卡牌库 → 面板黑背景空位：只给这个视频写一份 geo（固定档位下它就成了「超出格数但摆在舞台上」的框），
            # 不改 layout、不清其它已摆好的 geo
            vid = str(body.get("vid") or "").strip()
            if not vid or vid.startswith("dy_"):
                return {"ok": False, "error": "只支持本地视频"}
            vids = list(p["vids"])
            if vid not in vids:
                if len(vids) >= WALL_MAX:
                    return {"ok": False, "error": "面板最多 %d 个视频" % WALL_MAX}
                if not wall_vid_ok(conn, vid):
                    return {"ok": False, "error": "本地库里没有这个视频"}
                vids.append(vid)
            g = body.get("geo") if isinstance(body.get("geo"), dict) else {}
            try:
                x = max(0.0, min(1.0, float(g.get("x"))))
                y = max(0.0, min(1.0, float(g.get("y"))))
                w = max(0.02, min(1.0, float(g.get("w"))))
                ar = max(0.1, min(10.0, float(g.get("ar") or 0.5625)))
            except (TypeError, ValueError):
                return {"ok": False, "error": "位置数据不对"}
            geo = dict(p["geo"] or {})
            geo[vid] = {"x": round(x, 4), "y": round(y, 4),
                        "w": round(w, 4), "ar": round(ar, 4)}
            hidden = [x for x in (p.get("hidden") or []) if x != vid]
            conn.execute("UPDATE wall_panels SET vids=?, geo=?, hidden=?, updated_at=? WHERE id=?",
                         (json.dumps(vids[:WALL_MAX], ensure_ascii=False),
                          json.dumps(geo, ensure_ascii=False),
                          json.dumps(hidden, ensure_ascii=False), time.time(), p["id"]))
        elif op == "hide":
            # 自定义排列：把面板里的视频收进右上角卡牌库隐藏（保留 vids 顺序、删掉它的 geo 位置）
            vid = str(body.get("vid") or "").strip()
            if vid not in p["vids"]:
                return {"ok": False, "error": "面板里没有这个视频"}
            hidden = [x for x in (p.get("hidden") or []) if x != vid]
            hidden.append(vid)
            geo = dict(p["geo"] or {})
            geo.pop(vid, None)
            conn.execute("UPDATE wall_panels SET hidden=?, geo=?, updated_at=? WHERE id=?",
                         (json.dumps(hidden, ensure_ascii=False),
                          json.dumps(geo, ensure_ascii=False), time.time(), p["id"]))
        elif op == "unhide":
            # 自定义排列：把卡牌库里的视频放回舞台。带 target = 与舞台上的某个框互换（接替它的位置和大小，
            # target 被收进卡牌库）；不带 target = 直接取消隐藏
            vid = str(body.get("vid") or "").strip()
            target = str(body.get("target") or "").strip()
            cur_hidden = list(p.get("hidden") or [])
            if vid not in cur_hidden:
                return {"ok": False, "error": "卡牌库里没有这个视频"}
            hidden = [x for x in cur_hidden if x != vid]
            geo = dict(p["geo"] or {})
            if target:
                if target not in p["vids"] or target == vid or target in hidden:
                    return {"ok": False, "error": "要互换的播放框不在舞台上"}
                if geo.get(target):
                    geo[vid] = geo[target]
                else:
                    geo.pop(vid, None)
                geo.pop(target, None)
                hidden.append(target)
            conn.execute("UPDATE wall_panels SET hidden=?, geo=?, updated_at=? WHERE id=?",
                         (json.dumps(hidden, ensure_ascii=False),
                          json.dumps(geo, ensure_ascii=False), time.time(), p["id"]))
        elif op == "trim":
            # 设置 / 清除某个视频在大屏里的播放起止点：
            #   单段：s=起点秒，e=终点秒（e<=s 或 e<=0 表示清除、整段播放）
            #   多段：segs=[[起,止],...]（空数组清除；多段按起点顺序依次循环播放）
            vid = str(body.get("vid") or "").strip()
            if vid not in p["vids"]:
                return {"ok": False, "error": "这个视频不在面板里"}
            trims = dict(p.get("trims") or {})
            if "segs" in body:
                nt = _norm_wall_trim({"segs": body.get("segs") or []})
            else:
                try:
                    s = max(0.0, float(body.get("s") or 0))
                    e = max(0.0, float(body.get("e") or 0))
                except (TypeError, ValueError):
                    return {"ok": False, "error": "起止点数据不对"}
                nt = _norm_wall_trim({"s": s, "e": e}) if (e > 0 and e > s + 0.05) else None
            if not nt:
                trims.pop(vid, None)
            else:
                trims[vid] = nt
            conn.execute("UPDATE wall_panels SET trims=?, updated_at=? WHERE id=?",
                         (json.dumps(trims, ensure_ascii=False), time.time(), p["id"]))
            extra["trims"] = trims
        elif op == "feat":
            # 勾选 / 取消「精选」：精选视频在点击排列时优先拿到更大的播放框
            vid = str(body.get("vid") or "").strip()
            if vid not in p["vids"]:
                return {"ok": False, "error": "这个视频不在面板里"}
            feats = [x for x in (p.get("feats") or []) if x in p["vids"]]
            on = body.get("on")
            if on is None:
                on = vid not in feats
            else:
                on = bool(on)
            if on and vid not in feats:
                feats.append(vid)
            elif not on:
                feats = [x for x in feats if x != vid]
            conn.execute("UPDATE wall_panels SET feats=?, updated_at=? WHERE id=?",
                         (json.dumps(feats, ensure_ascii=False), time.time(), p["id"]))
        elif op == "order":
            for i, x in enumerate(body.get("ids") or []):
                conn.execute("UPDATE wall_panels SET ord=? WHERE id=?", (i, int(x)))
        else:
            return {"ok": False, "error": "未知操作"}
        conn.commit()
    finally:
        conn.close()
    res = {"ok": True, "panels": wall_list()["panels"]}
    res.update(extra)
    return res


_BY_AUTHOR_CACHE = {"ts": 0.0, "map": {}}


def _videos_by_author():
    """每个作者的作品数（missing=0），进程内缓存 20 秒。
    搜索/作者列表每次都要它；原来每次请求现场 `GROUP BY author` 扫 8.9 万行 ≈ 52ms，
    而作品数变化很慢（重扫/归档才变），没必要每次搜索都重算。"""
    now = time.time()
    c = _BY_AUTHOR_CACHE
    if c["map"] and now - c["ts"] < 20:
        return c["map"]
    conn = connect()
    try:
        m = {a: n for a, n in conn.execute(
            "SELECT author, COUNT(*) FROM videos WHERE missing=0 GROUP BY author")}
    finally:
        conn.close()
    c["ts"] = now
    c["map"] = m
    return m


def q_search(params):
    """搜索结果：视频 + 作者一次全返回（前端切「综合/视频/作者」不用再请求）"""
    q = (params.get("q", [""])[0] or "").strip()
    vlim = min(int(params.get("vlimit", ["42"])[0] or 42), 120)
    alim = min(int(params.get("alimit", ["30"])[0] or 30), 100)
    if not q:
        return {"q": "", "videos": [], "authors": [], "counts": {"videos": 0, "authors": 0}}

    vids = q_items({"mode": ["search"], "q": [q], "limit": [str(vlim)], "offset": ["0"]})
    like = f"%{q}%"
    conn = connect()
    # 作品数走 20 秒缓存（原来是每次搜索现场 GROUP BY 全表 ≈ 52ms）。
    # 作者查询只取 profile 行，n 在 Python 里补。
    cnt = _videos_by_author()
    prof_where = ("(COALESCE(p.nickname,'')<>'' OR COALESCE(p.note,'')<>'') "
                  "AND (p.nickname LIKE ? OR p.author LIKE ? OR COALESCE(p.dy_id,'') LIKE ? "
                  "OR COALESCE(p.new_id,'') LIKE ? OR COALESCE(p.note,'') LIKE ?)")
    _all = conn.execute("""
        SELECT p.author, COALESCE(p.nickname,'') nickname, COALESCE(p.dy_id,'') dy_id,
               COALESCE(p.follower,0) follower, COALESCE(p.works,0) works,
               COALESCE(p.ip_loc,'') ip_loc, COALESCE(p.signature,'') signature,
               COALESCE(p.city,'') city, COALESCE(p.updated_at,0) at,
               COALESCE(p.note,'') note
        FROM profiles p
        WHERE """ + prof_where, (like, like, like, like, like)).fetchall()
    # 一次查出全部资料命中：排序/截断在 Python 里做，总数直接 len（不再多跑两趟 profiles）
    _all = sorted(_all, key=lambda r: -(int(r["follower"] or 0)))
    authors = []
    for r in _all[:alim]:
        d = dict(r)
        d["n"] = cnt.get(d["author"], 0)
        d["img"] = 0
        authors.append(d)
    have = {a["author"] for a in authors}
    # 还没补过资料的作者也列出来（只有文件夹名，点进去同样能看作品）
    for r in conn.execute("""
            SELECT v.author, COUNT(*) n FROM videos v
            WHERE v.missing=0 AND COALESCE(v.author,'')<>'' AND v.author LIKE ?
            GROUP BY v.author ORDER BY n DESC LIMIT ?""", (like, alim)).fetchall():
        if r["author"] in have:
            continue
        authors.append({"author": r["author"], "nickname": "", "dy_id": "", "follower": 0,
                        "works": 0, "ip_loc": "", "signature": "", "city": "", "at": 0,
                        "note": "", "n": r["n"], "img": 0})
        have.add(r["author"])
    # 纯图号（没有视频、只有图片的号，如 authorA）也要能被顶部搜索框搜到：
    # 以前只查 profiles / videos 的作者，搜纯图号永远 0 作者。
    pure_hit = []
    try:
        pn_rows = {r["author"]: dict(r) for r in conn.execute(
            "SELECT author, COALESCE(nickname,'') nickname, COALESCE(dy_id,'') dy_id, "
            "COALESCE(follower,0) follower, COALESCE(works,0) works, COALESCE(ip_loc,'') ip_loc, "
            "COALESCE(signature,'') signature, COALESCE(city,'') city, "
            "COALESCE(updated_at,0) at, COALESCE(note,'') note FROM profiles")}
        qlow = q.lower()
        loose_stems = []
        for nm, _fp in _root_loose_imgs():
            st = os.path.splitext(os.path.basename(nm))[0].strip().lower()
            if len(st) >= 4:
                loose_stems.append(st)
        for k, img_n in _pure_only_authors():
            p = pn_rows.get(k)
            nk = (p.get("nickname") if p else "") or ""
            if not (qlow in k.lower() or qlow in nk.lower()
                    or any(qlow in st and _loose_match(st, k) for st in loose_stems)):
                continue
            d = dict(p) if p else {"author": k, "nickname": "", "dy_id": "", "follower": 0,
                                   "works": 0, "ip_loc": "", "signature": "", "city": "",
                                   "at": 0, "note": ""}
            d["author"] = k
            d["n"] = 0
            d["img"] = img_n
            if k not in have:
                pure_hit.append(d)
                have.add(k)
                authors.append(d)
            else:
                # 档案已命中（后来补全了昵称/粉丝）但没有作品：把纯图数补到已有条目上，
                # 搜索卡仍显示「N 张纯图」而不是空
                for ex in authors:
                    if ex["author"] == k:
                        if not ex.get("n"):
                            ex["img"] = img_n
                        break
    except Exception:                                      # noqa: BLE001
        pure_hit = []
    # 作者总数 = 资料命中的号 ∪ 作品键里 LIKE 命中的号 ∪ 纯图号（都在 Python 里合并，
    # 原来用 UNION 子查询扫全表 ≈ 31ms）
    hit_v = {r[0] for r in conn.execute(
        "SELECT DISTINCT v.author FROM videos v WHERE v.missing=0 "
        "AND COALESCE(v.author,'')<>'' AND v.author LIKE ?", (like,))}
    total_a = len({r["author"] for r in _all} | hit_v | {d["author"] for d in pure_hit})
    conn.close()
    return {"q": q, "videos": vids["items"], "authors": authors[:alim],
            "counts": {"videos": vids["total"], "authors": total_a}}


# ---------------------------------------------------------------- 识别画面（以图搜库）
# 播放页那颗「识别画面」：把当前这一帧（或图文当前那张原图）丢给 Drecall
# （FastAPI 服务，默认 127.0.0.1:8787）做 CLIP 以图搜图，再把命中的
# **文件路径**映射回本地库的作品 id —— 前端据此跳进「搜索结果」页，用普通卡片渲染。
# 库和 Drecall 是两套索引：库里认作品 id，Drecall 认磁盘路径，映射只能靠 path。
_DRECALL_DEF = {"base": "http://127.0.0.1:8787", "collection": "",
                "limit": 120, "min_score": 0.25, "timeout": 120}


def drecall_cfg():
    """Drecall 连接参数：config.json 的 drecall 段；DRECALL_URL 环境变量优先级最高。"""
    c = dict(_DRECALL_DEF)
    raw = load_cfg().get("drecall")
    if isinstance(raw, dict):
        for k in list(c):
            v = raw.get(k)
            if v not in (None, ""):
                c[k] = v
    env = (os.environ.get("DRECALL_URL") or "").strip()
    if env:
        c["base"] = env
    return c


def _norm_path(p):
    """路径归一：Windows 大小写不敏感、斜杠统一。库里和 Drecall 都存 Windows 绝对路径。"""
    s = (p or "").strip().strip('"')
    return os.path.normcase(os.path.normpath(s)) if s else ""


def _grab_frame_jpeg(path, at=0.0, remote=False, timeout=40):
    """从视频里抽一帧（jpg bytes）。at 秒处抽不到就退到 0.2s / 片头。
    remote=True 时 path 是 http(s) 直链：带 UA + Referer（抖音 CDN 认这两个）。"""
    cfg = load_cfg()
    ff = FT.clean_path((cfg.get("ffmpeg") or "ffmpeg").strip() or "ffmpeg")
    flags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
    fd, tmp = tempfile.mkstemp(suffix=".jpg", dir=str(DATA))
    os.close(fd)
    pre = []
    if remote:
        pre = ["-user_agent", _dy().UA,
               "-headers", "Referer: https://www.douyin.com/\r\n",
               "-rw_timeout", "8000000"]
    try:
        for ss in (max(0.0, float(at or 0)), 0.2, 0.0):
            cmd = [ff, "-y", "-v", "error"] + pre + ["-ss", "%.3f" % ss, "-i", path,
                                                    "-frames:v", "1", "-vf", "scale=-2:720",
                                                    "-q:v", "3", tmp]
            try:
                subprocess.run(cmd, timeout=timeout, creationflags=flags,
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                if os.path.getsize(tmp) > 512:
                    with open(tmp, "rb") as f:
                        return f.read()
            except Exception:                              # noqa: BLE001
                continue
        return None
    finally:
        try:
            os.remove(tmp)
        except OSError:
            pass


def _fetch_img(url, limit=12 * 1024 * 1024):
    """代取一张图（抖音图床认 Referer，浏览器直连/后端裸取都会 403）。"""
    hdr = {"User-Agent": _dy().UA, "Referer": "https://www.douyin.com/", "Accept": "*/*"}
    with urllib.request.urlopen(urllib.request.Request(url, headers=hdr), timeout=25) as r:
        data = r.read(limit + 1)
    if len(data) > limit:
        raise ValueError("图片超过 12MB")
    if len(data) < 200:
        raise ValueError("只收到 %d 字节" % len(data))
    return data


def _frame_image(body):
    """payload → (图片字节, 扩展名, 错误说明)。

    优先用前端 canvas 截的那一帧（线上作品只能这样拿：CDN 直链跨域，画布能画但
    ffmpeg 读不到本地文件）；没有截图就自己从磁盘取 —— 视频抽当前秒的那一帧，
    图文直接读当前那张原图（不重编码，质量最好）。
    """
    raw = body.get("data") or ""
    if isinstance(raw, str) and raw.startswith("data:") and "," in raw:
        try:
            img = base64.b64decode(raw.split(",", 1)[1])
        except Exception:                                  # noqa: BLE001
            img = b""
        if 200 <= len(img) <= 12 * 1024 * 1024:
            return img, ".jpg", ""
        # 前端明确给了图却没接住：说清楚是太大还是太碎，别把锅甩给「没有作品 id」
        if img:
            if len(img) > 12 * 1024 * 1024:
                return None, "", ("这张图太大（%.1fMB，上限 12MB），先压一下再拖进来"
                                  % (len(img) / 1048576.0))
            return None, "", "这张图不完整（只收到 %d 字节），重新拖一次试试" % len(img)
        return None, "", "这张图读不出来（文件损坏，或不是浏览器认识的图片格式）"

    # 2) 只给了一个图床地址（油猴那边画布被跨域污染时走这条）：本地代取，
    #    抖音图床认 Referer，直连会 403。
    u = str(body.get("img_url") or "").strip()
    if u.startswith("http://") or u.startswith("https://"):
        try:
            return _fetch_img(u), (os.path.splitext(urlparse(u).path)[1].lower() or ".jpg"), ""
        except Exception as e:                             # noqa: BLE001
            return None, "", "这张图下载失败：%s" % str(e)[:120]

    vid = str(body.get("vid") or "").strip()
    why = "没拿到画面（没给图片，也没有作品 id）"
    if vid:
        conn = connect()
        row = conn.execute("SELECT path, album FROM videos WHERE id=?", (vid,)).fetchone()
        if not row:
            # 油猴从抖音页面抓到的是 19 位数字 id（库里 id 列是哈希，短码挂在 aweme 列）
            forms = [f for f in _aweme_forms(vid) if f]
            if forms:
                row = conn.execute(
                    "SELECT path, album FROM videos WHERE lower(aweme) IN (%s) LIMIT 1"
                    % ",".join("?" * len(forms)), forms).fetchone()
        conn.close()
        if not row:
            why = "这条作品不在本地库里（本地没文件，就得靠前端截图）"
        else:
            src = ""
            n = body.get("n")
            if (row["album"] or "").strip() and n not in (None, "", -1, "-1"):
                src = album_file(vid, n) or ""
            src = src or (row["path"] or "")
            if not src or not os.path.exists(src):
                why = "本地文件不在了（线上作品请等画面加载出来再点）"
            else:
                ext = os.path.splitext(src)[1].lower()
                if ext in IMG_EXT:
                    try:
                        if os.path.getsize(src) > 12 * 1024 * 1024:
                            return None, "", "原图太大（>12MB）"
                        with open(src, "rb") as f:
                            return f.read(), ext, ""
                    except OSError as e:
                        return None, "", "读图失败：%s" % e
                data = _grab_frame_jpeg(src, body.get("t") or 0)
                if data:
                    return data, ".jpg", ""
                why = "抽帧失败（视频损坏，或 ffmpeg 不可用）"

    # 3) 最后一条路：前端把视频直链交过来（画布被跨域污染时用），后端带 Referer 抽一帧。
    #    直链会过期，取不到就回上面的 why，别让人干等。
    vurl = str(body.get("url") or "").strip()
    if vurl.startswith("http://") or vurl.startswith("https://"):
        data = _grab_frame_jpeg(vurl, body.get("t") or 0, remote=True, timeout=28)
        if data:
            return data, ".jpg", ""
        why = "视频直链取不到画面（可能已过期，刷新页面再点一次）"
    return None, "", why


def _drecall_search(img, ext=".jpg", limit=120, min_score=0.25, collection=""):
    """POST 到 Drecall /api/search（multipart 传图，limit/min_score/collection 走 query）。

    🔴 Drecall 的 limit / min_score / collection 是 **query 参数**（FastAPI 里
    `Optional[int] = None` 没包 Form() 就按 query 解析）。以前塞进 multipart 表单，
    它根本没读到 → 一直用 config 默认（limit 60 / min_score 0.20），分页永远只有
    60 条。2026-12-20 修：改到 query string。
    """
    c = drecall_cfg()
    base = str(c["base"]).rstrip("/")
    bnd = "----dylib" + hashlib.md5(os.urandom(16)).hexdigest()
    ctype = mimetypes.guess_type("q" + ext)[0] or "image/jpeg"
    qs = {"limit": int(limit), "min_score": float(min_score)}
    if collection:
        qs["collection"] = collection

    parts = [('--%s\r\nContent-Disposition: form-data; name="image"; filename="q%s"\r\n'
              'Content-Type: %s\r\n\r\n' % (bnd, ext, ctype)).encode("utf-8"), img, b"\r\n"]
    parts.append(("--%s--\r\n" % bnd).encode("utf-8"))
    req = urllib.request.Request(
        base + "/api/search?" + urlencode(qs), data=b"".join(parts),
        headers={"Content-Type": "multipart/form-data; boundary=" + bnd})
    with urllib.request.urlopen(req, timeout=float(c["timeout"])) as r:
        return json.loads(r.read().decode("utf-8"))


def _hits_to_videos(paths):
    """Drecall 命中的文件路径 → 库里作品 id。

    两轮：先按 videos.path 精确匹配；剩下的再按「图文素材」反查 —— 图文的 `_1.webp`
    这类素材不进 videos.path（它们挂在 album 清单里），但目录 + 文件名能算出唯一所属作品。
    """
    want = {}
    for p in paths:
        k = _norm_path(p)
        if k:
            want[k] = True
    if not want:
        return {}
    out = {}
    conn = connect()
    try:
        keys = list(want)
        for i in range(0, len(keys), 300):
            chunk = keys[i:i + 300]
            ph = ",".join("?" * len(chunk))
            for r in conn.execute(
                    "SELECT id, path FROM videos WHERE missing=0 AND "
                    "lower(replace(path,'/','\\')) IN (%s)" % ph, chunk):
                k = _norm_path(r["path"])
                if k in want and k not in out:
                    out[k] = r["id"]
        miss = [k for k in keys if k not in out]
        if miss:
            hit = set(miss)
            for r in conn.execute(
                    "SELECT id, path, album FROM videos "
                    "WHERE missing=0 AND COALESCE(album,'')<>''"):
                al = album_parse(r["album"])
                if not al:
                    continue
                d = os.path.dirname(r["path"] or "")
                for x in al["files"]:
                    k = _norm_path(os.path.join(d, os.path.basename(x.get("f") or "")))
                    if k and k in hit and k not in out:
                        out[k] = r["id"]
                if not hit - set(out):
                    break
    finally:
        conn.close()
    return out


def _save_query_img(img, ext=".jpg"):
    """把这一帧存进 data/frameq（结果页顶部回显用），顺手清掉老的。"""
    try:
        FRAMEQ.mkdir(parents=True, exist_ok=True)
        name = hashlib.sha1(img).hexdigest()[:16] + (ext or ".jpg")
        fp = FRAMEQ / name
        if not fp.exists():
            fp.write_bytes(img)
        files = sorted(FRAMEQ.glob("*.*"), key=lambda p: p.stat().st_mtime, reverse=True)
        for old in files[200:]:
            try:
                old.unlink()
            except OSError:
                pass
        return "/frameq/" + name
    except Exception:                                      # noqa: BLE001
        return ""


# 「识别画面」结果的服务端缓存：油猴脚本是在 douyin.com 页面上发起搜索的，
# 结果写在那个标签页的 sessionStorage 里，本地站这边看不到 —— 所以按 token 存服务端，
# 本地页面打开 #/search?img=<token> 时再从 /api/frame/res 取回来（换标签页/换浏览器都行）。
_FRES = {}            # token -> (时间戳, payload)
_FRES_TTL = 6 * 3600
_FRES_KEEP = 20

# 查询图也按 token 存一份：「识别画面」改成两段式之后，第二枪（idx=1）要拿同一张图
# 再搜一遍，前端只带 token 回来就行 —— 不用把整张图再传一次（油猴那条路更要紧：
# 跳到本地页面的标签页手里只有 token，根本没有图片数据）。
_FRES_IMG = {}          # token -> (时间戳, 图片字节, 扩展名)
_FRES_IMG_KEEP = 6
_FRES_IMG_BYTES = 8 * 1024 * 1024      # 单张超过 8MB 不留（第二枪就放弃，第一轮结果照用）


def frame_put(payload):
    tok = hashlib.md5(os.urandom(16)).hexdigest()[:16]
    now = time.time()
    for k in [k for k, v in _FRES.items() if now - v[0] > _FRES_TTL]:
        _FRES.pop(k, None)
    _FRES[tok] = (now, payload)
    while len(_FRES) > _FRES_KEEP:
        _FRES.pop(min(_FRES, key=lambda k: _FRES[k][0]), None)
    return tok


def frame_get(tok):
    hit = _FRES.get(str(tok or ""))
    if not hit or time.time() - hit[0] > _FRES_TTL:
        return None
    return hit[1]


def frame_put_img(tok, img, ext):
    """把这次搜索用的查询图挂在 token 上，留给第二枪复用。"""
    if not tok or not img or len(img) > _FRES_IMG_BYTES:
        return False
    now = time.time()
    for k in [k for k, v in _FRES_IMG.items() if now - v[0] > _FRES_TTL]:
        _FRES_IMG.pop(k, None)
    _FRES_IMG[tok] = (now, img, ext or ".jpg")
    while len(_FRES_IMG) > _FRES_IMG_KEEP:
        _FRES_IMG.pop(min(_FRES_IMG, key=lambda k: _FRES_IMG[k][0]), None)
    return True


def frame_get_img(tok):
    hit = _FRES_IMG.get(str(tok or ""))
    if not hit or time.time() - hit[0] > _FRES_TTL:
        return None, ""
    return hit[1], hit[2]


def _drecall_text(q, limit=120, min_score=0.2, collection=""):
    """Drecall 文字搜图：CLIP 的文本编码和图像向量在同一个空间（都 L2 归一化），
    所以「拿一句话找画面」跟以图搜图是同一个接口，只是不带 image、改带 text。
    Drecall 那边 image / text 是二选一，所以图 + 文要这里发两次、回来自己融合。"""
    c = drecall_cfg()
    base = str(c["base"]).rstrip("/")
    bnd = "----dylib" + hashlib.md5(os.urandom(16)).hexdigest()
    # limit / min_score / collection 必须是 query 参数（同 _drecall_search 的说明）
    qs = {"limit": int(limit), "min_score": float(min_score)}
    if collection:
        qs["collection"] = collection
    body = ('--%s\r\nContent-Disposition: form-data; name="text"\r\n\r\n%s\r\n'
            '--%s--\r\n' % (bnd, q, bnd)).encode("utf-8")
    req = urllib.request.Request(
        base + "/api/search?" + urlencode(qs), data=body,
        headers={"Content-Type": "multipart/form-data; boundary=" + bnd})
    with urllib.request.urlopen(req, timeout=float(c["timeout"])) as r:
        return json.loads(r.read().decode("utf-8"))


_IDX_LAST = {"ts": 0.0, "state": "", "ms": 0}
# 上次建索引时本地库最新作品的 added 时间。用它判断「有没有新归档需要进向量库」：
# 没有新作品就跳过建索引 —— 这不是省那 1s 扫描，关键是 Drecall 建完索引后的**第一次**
# 搜索会付一次 ~3s 的 CUDA/编码器初始化惩罚（实测建索引后首次 /api/search 客户端比
# engine_ms 多 3s，第二次起正常），所以每次搜索前无脑建索引 = 每次都白付这 3s。
_IDX_ADDED = 0.0


def _local_latest_added():
    """本地库最新的入库时间（videos.added，秒）。拿不到返回 0。"""
    try:
        conn = connect()
        try:
            r = conn.execute("SELECT MAX(added) FROM videos").fetchone()
            return float(r[0] or 0)
        finally:
            conn.close()
    except Exception:                                       # noqa: BLE001
        return 0.0


def drecall_stale():
    """索引是不是落后于本地库（有新归档还没进向量库）。纯本地判断，不碰 Drecall。

    只看进程内记账 `_IDX_ADDED`（上次成功建索引时库里的最新 `videos.added`）：
      · 本进程一次都没建过 → 当作「可能落后」，让前端补一枪（后台跑，用户不用等）；
      · 建过之后没有新归档 → False，前端连第二次请求都不发。
    返回 (stale, latest_added)。
    """
    latest = _local_latest_added()
    if _IDX_ADDED <= 0:
        return True, latest
    return (latest > _IDX_ADDED), latest


def drecall_index(wait=8.0, gap=3.0):
    """让 Drecall 顺手建一次索引（增量；没变动的目录一般 1s 内就返回）。

    「识别画面」「找同源作者」前调一次：刚归档进库的作品还没进向量索引，直接搜是搜不到
    自己刚下的东西的（用户 2026-11-21 提的）。三条纪律：
      · **只触发一次**，要不要真干活交给 Drecall 的 mtime 缓存判断（没变动很快返回）
      · Drecall 已经有任务在跑 → 不排队、不报错，直接用现有索引（state="busy"）
      · 最多等 wait 秒，还没跑完就先去搜（索引在后台继续），绝不把搜索卡死
    `gap`：同一进程两次触发至少隔这么久，避免连点搜索把「建索引」当节流阀。
    返回 {ok, state, ms, note}；连不上 Drecall 也只体现在 note 里，不影响调用方。
    """
    global _IDX_ADDED
    now = time.time()
    if now - float(_IDX_LAST["ts"] or 0) < gap:
        return {"ok": True, "state": "skip", "ms": 0,
                "note": "刚建过（%.1fs 前）" % (now - float(_IDX_LAST["ts"]))}
    # ★ 新鲜度判断：上次索引后本地库没有新作品 → 直接跳过，不碰 Drecall。
    # 避免「每次搜索都无谓建索引」带来的 1s 扫描 + 建索引后首次搜索 ~3s 的初始化惩罚。
    # 首次调用（_IDX_ADDED==0）照常建一次，建立基线；之后只在有新归档时才重建。
    latest_added = _local_latest_added()
    if _IDX_ADDED > 0 and latest_added > 0 and latest_added <= _IDX_ADDED:
        _IDX_LAST.update(ts=now, state="fresh", ms=0)
        return {"ok": True, "state": "fresh", "ms": 0,
                "note": "没有新归档，索引已是最新"}
    base = str(drecall_cfg()["base"]).rstrip("/")

    def job_state():
        try:
            with urllib.request.urlopen(base + "/api/job", timeout=2.0) as r:
                return json.loads(r.read().decode("utf-8") or "{}")
        except Exception:                                   # noqa: BLE001
            return None

    st = job_state()
    if st is None:
        _IDX_LAST.update(ts=now, state="offline", ms=0)
        return {"ok": False, "state": "offline", "ms": 0,
                "note": "连不上 Drecall（%s）" % base}
    if (st.get("state") or "") == "running":
        _IDX_LAST.update(ts=now, state="busy", ms=0)
        return {"ok": True, "state": "busy", "ms": 0,
                "note": "Drecall 正在跑「%s」，这次先用现有索引"
                        % (st.get("label") or st.get("kind") or "任务")}

    t0 = time.time()
    try:
        req = urllib.request.Request(
            base + "/api/job/index", data=b"{}",
            headers={"Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=6.0) as r:
            j = json.loads(r.read().decode("utf-8") or "{}")
    except urllib.error.HTTPError as e:
        detail = ""
        try:
            detail = (e.read() or b"").decode("utf-8", "replace")[:120]
        except Exception:                                   # noqa: BLE001
            pass
        # 409 = 刚好有别的任务抢在前面，不算错，用现有索引
        ms = int((time.time() - t0) * 1000)
        _IDX_LAST.update(ts=time.time(), state="busy", ms=ms)
        return {"ok": e.code == 409, "state": "busy", "ms": ms,
                "note": "建索引被拒（%s %s）" % (e.code, detail or e.reason)}
    except Exception as e:                                  # noqa: BLE001
        ms = int((time.time() - t0) * 1000)
        _IDX_LAST.update(ts=time.time(), state="error", ms=ms)
        return {"ok": False, "state": "error", "ms": ms, "note": str(e)[:140]}

    if (j.get("state") or "") not in ("started", "queued"):
        ms = int((time.time() - t0) * 1000)
        _IDX_LAST.update(ts=time.time(), state=j.get("state") or "busy", ms=ms)
        if (j.get("state") or "") == "done" and latest_added > 0:
            _IDX_ADDED = latest_added
        return {"ok": True, "state": j.get("state") or "busy", "ms": ms, "note": ""}

    # 等它跑完：没变动的索引在这里 100~900ms 就结束
    deadline = t0 + max(1.0, float(wait))
    while time.time() < deadline:
        time.sleep(0.12)
        s2 = job_state()
        if not s2:
            break
        if (s2.get("state") or "") != "running":
            ms = int((time.time() - t0) * 1000)
            _IDX_LAST.update(ts=time.time(), state=s2.get("state") or "done", ms=ms)
            # 建索引完成：记住这次覆盖到的本地最新 added，之后没新作品就不再无谓重建
            if (s2.get("state") or "") == "done" and latest_added > 0:
                _IDX_ADDED = latest_added
            return {"ok": True, "state": s2.get("state") or "done", "ms": ms,
                    "note": (s2.get("message") or "")[:80]}
    ms = int((time.time() - t0) * 1000)
    _IDX_LAST.update(ts=time.time(), state="running", ms=ms)
    return {"ok": True, "state": "running", "ms": ms,
            "note": "建索引超过 %gs 还没完，先用现有索引搜（它在后台继续）" % wait}


def _hit_order(hs, mapped):
    """命中列表 → 作品序列（按首次出现的名次去重）＋ 该作品的最高相似度。

    Drecall 是帧级命中（同一部片子可能好几帧都中），映射到作品后要按作品去重，
    名次取它最靠前的那一帧 —— 否则融合排序会被「一个文件占了前 10 名」带偏。
    """
    out, seen = [], set()
    for h in hs:
        v = mapped.get(_norm_path(h["path"]))
        if not v or v in seen:
            continue
        seen.add(v)
        out.append((v, float(h.get("score") or 0)))
    return out


# 「图 + 文」融合权重：画面像为主，语义描述为辅（两路都命中的自然加到一起排最前）。
# kw 是本地标题/作者里含关键词的小幅加成，只影响同档先后，不把纯文字结果拉进候选。
# 「图 + 文」怎么排：不用权重相加（画面相似度 0.85~0.86 挤成一团，权重稍微一变
# 结果就跳），改成**配额**——关键词命中的作品占前 N 个位置，剩下的按画面相似度补。
# 词很精确（命中 ≤ 12 条，多半是人名/账号）就全放到最前面：搜「某某」就是要看这个号；
# 词很泛（命中几百条）就只给 30 个名额，别把画面最像的结果全挤出去。
KW_FRONT_MAX = 30
KW_FRONT_EXACT = 12


def _kw_candidates(words, limit=400):
    """关键词那一路：标题 / 文件名 / 作者 key / 昵称 / 抖音号里含词的本地作品。

    为什么不能只靠 CLIP 的 text？—— 库里搜的多半是人名、账号、文案词，
    「金叡姝」这种在人名上 CLIP 完全没概念（返回的是画风泛化的结果），
    真正可靠的是标题和作者字段。语义那一路只当补充（描述画面的词才有用）。

    评分：标题/文件名命中一个词 0.7，作者/昵称/号命中 0.5；同分按最近更新。
    """
    if not words:
        return []
    conn = connect()
    try:
        ors, args = [], []
        for w in words:
            like = "%" + w + "%"
            ors.append("(COALESCE(v.title,'') LIKE ? OR COALESCE(v.name,'') LIKE ?"
                       " OR COALESCE(v.author,'') LIKE ?"
                       " OR COALESCE(p.nickname,'') LIKE ? OR COALESCE(p.dy_id,'') LIKE ?"
                       " OR COALESCE(p.note,'') LIKE ?)")
            args += [like] * 6
        sql = ("SELECT v.id, COALESCE(v.title,'') title, COALESCE(v.name,'') name,"
               " COALESCE(v.author,'') author, COALESCE(p.nickname,'') nick,"
               " COALESCE(p.dy_id,'') dy, COALESCE(p.note,'') note,"
               " COALESCE(v.mtime,0) mtime FROM videos v "
               "LEFT JOIN profiles p ON p.author=v.author "
               "WHERE v.missing=0 AND (" + " OR ".join(ors) + ") LIMIT 400")
        rows = conn.execute(sql, args).fetchall()
    finally:
        conn.close()
    out = []
    for r in rows:
        title = (r["title"] + " " + r["name"]).lower()
        who = (r["author"] + " " + r["nick"] + " " + r["dy"] + " " + (r["note"] or "")).lower()
        s = 0.0
        for w in words:
            if w in title:
                s += 0.7
            if w in who:
                s += 0.5
        if s > 0:
            out.append((s, r["mtime"], r["id"]))
    out.sort(key=lambda x: (-x[0], -x[1]))
    return out[:limit]


def frame_search(body):
    """「识别画面」：取帧 → Drecall 以图搜 → 路径映射回作品 → 按相似度返回卡片。

    带 `q` 时是**图 + 文综合查询**：图搜（画面像）和文字搜图（CLIP 语义像）各取一批，
    按名次融合 —— 两边都对上的排最前，卡片上 via = both / img / text。

    ── 两段式（和语义搜索同一套，见 sem_search）────────────────────────────
    默认 `idx=0`：**不建索引，拿现有索引直接搜**，先把结果给出来；响应里的
    `need_refresh` 说索引有没有落后（有新归档还没进向量库）。前端看它决定要不要
    补第二枪 —— 带同一个 `tok` 回来、`idx=1`，后端按 token 取回上次那张查询图
    （不用前端重传，油猴那条路本地页面根本没有图），建完索引再搜一遍。
    """
    t0 = time.time()
    q = str(body.get("q") or "").strip()[:80]
    tok_in = str(body.get("tok") or "").strip()
    idx_on = str(body.get("idx", "") or "").strip().lower() \
        not in ("", "0", "off", "no", "false")
    img, ext, err = b"", "", ""
    if tok_in:
        # 第二枪：按 token 取回上次那张图，省掉一次传输和解码
        img, ext = frame_get_img(tok_in)
    if not img:
        img, ext, err = _frame_image(body)
    if not img:
        return {"ok": False, "error": err or "拿不到画面"}
    c = drecall_cfg()
    # idx=1 才建索引（前端第二枪）。默认只搜不建 —— 建索引 1~2s + 建完首次搜索那
    # 3s 编码器初始化，绝大多数时候索引根本没落后，这几秒纯属白等。
    stale, added = drecall_stale()
    idx = None
    if idx_on:
        # 刚归档的作品还没进向量索引，不建一次就搜不到自己刚下的（跟语义搜索同一条纪律）
        idx = drecall_index(wait=float(body.get("wait") or 8))
        stale, added = drecall_stale()      # 建完再看一眼：多半已经不落后了
    try:
        res = _drecall_search(img, ext, c["limit"], c["min_score"], c["collection"])
    except urllib.error.HTTPError as e:
        detail = ""
        try:
            detail = (e.read() or b"").decode("utf-8", "replace")[:200]
        except Exception:                                  # noqa: BLE001
            pass
        return {"ok": False, "error": "相似库返回 %s：%s" % (e.code, detail or e.reason)}
    except Exception as e:                                 # noqa: BLE001
        low = str(e).lower()
        why = ("连不上（服务没启动？）" if ("10061" in low or "refused" in low)
               else str(e)[:120])
        return {"ok": False,
                "error": "相似库 %s %s —— 请先按 Drecall 文档启动检索服务"
                         % (c["base"], why)}

    hits = [h for h in (res.get("hits") or []) if isinstance(h, dict) and h.get("path")]
    # 文字那一路：整条挂了（Drecall 没开文本编码 / 模型不支持）只降级成纯图搜，
    # 不能把图搜也一起打死 —— 用户至少还能拿到「画面像」的结果。
    sem, sem_err = [], ""
    if q:
        try:
            sr = _drecall_text(q, max(80, int(c["limit"])), max(0.16, float(c["min_score"]) - 0.08),
                               c["collection"])
            sem = [h for h in (sr.get("hits") or []) if isinstance(h, dict) and h.get("path")]
        except Exception as e:                             # noqa: BLE001
            sem_err = str(e)[:140]

    mapped = _hits_to_videos([h["path"] for h in hits] + [h["path"] for h in sem])
    src_vid = str(body.get("vid") or "").strip()
    img_seq = _hit_order(hits, mapped)
    txt_seq = _hit_order(sem, mapped) if sem else []
    img_ids = {v for v, _ in img_seq}
    txt_ids = {v for v, _ in txt_seq}
    txt_score = {v: s for v, s in txt_seq}
    words = [w for w in re.split(r"[\s,，、;；]+", q.lower()) if w] if q else []
    kw_seq = _kw_candidates(words) if words else []
    kw_ids = {i for _, _, i in kw_seq}

    if not q:
        ranked = [(s, s, v) for v, s in img_seq]           # 纯图搜：还是原来的相似度顺序
    else:
        # 1) 图 + 文都对上（最相关）  2) 只命中关键词（这个号/这个词的作品）
        # 3) 只是画面像（补够 60 条）  4) 只有 CLIP 语义像（描述的是一种画面时才用得上）
        both = [(s, v) for v, s in img_seq if v in kw_ids]
        quota = (len(kw_seq) if len(kw_seq) <= KW_FRONT_EXACT else KW_FRONT_MAX) - len(both)
        kw_only = [(0.0, v) for _s, _mt, v in kw_seq if v not in img_ids][:max(0, quota)]
        img_only = [(s, v) for v, s in img_seq if v not in kw_ids]
        sem_only = [(s, v) for v, s in txt_seq if v not in img_ids and v not in kw_ids]
        ranked = ([(0.0, s, v) for s, v in both] + [(0.0, s, v) for s, v in kw_only]
                  + [(0.0, s, v) for s, v in img_only] + [(0.0, s, v) for s, v in sem_only])

    ranked = ranked[:60]
    items = []
    if ranked:
        ids = [v for _, _, v in ranked]
        got = q_items({"mode": ["search"], "ids": [",".join(ids)],
                       "limit": [str(len(ids))], "offset": ["0"]})
        by = {x["id"]: x for x in (got.get("items") or [])}
        for _, sim, v in ranked:                           # 卡片顺序 = 融合顺序
            x = by.get(v)
            if not x:
                continue
            # 画面相似度：纯文字命中没有（sim=0），前端据此决定角标怎么画
            x["sim"] = round(sim, 4) if v in img_ids else 0
            x["kw"] = v in kw_ids                          # 标题/作者命中关键词
            if v in txt_score:
                x["tsim"] = round(txt_score[v], 4)         # CLIP 语义相似度（辅助）
            # via：这一条是怎么进来的 —— 前端综合页签按它排序/打标
            x["via"] = ("both" if (v in img_ids and (v in kw_ids or v in txt_ids))
                        else ("img" if v in img_ids
                              else ("kw" if v in kw_ids else "text")))
            if src_vid and v == src_vid:
                x["self"] = True                           # 这条就是正在看的那一条
            items.append(x)

    cnt = {"img": 0, "kw": 0, "sem": 0, "both": 0}
    for x in items:
        has_i = x["id"] in img_ids
        has_t = x["id"] in kw_ids or x["id"] in txt_ids
        if has_i:
            cnt["img"] += 1
        if x["id"] in kw_ids:
            cnt["kw"] += 1
        if x["id"] in txt_ids:
            cnt["sem"] += 1
        if has_i and has_t:
            cnt["both"] += 1

    out = {"ok": True, "items": items, "n": len(items), "q": q, "counts": cnt,
           "sem_error": sem_err,
           # 命中但不在本地库里（别的目录的同一个片段 / 库里标了 missing）
           "unmatched": max(0, len(hits) - len(img_ids)),
           "qimg": _save_query_img(img, ext),
           "ms": int((time.time() - t0) * 1000),
           "idx": idx,
           "engine_ms": res.get("elapsed_ms"), "scanned": res.get("scanned"),
           # 前端据此决定要不要补第二枪（idx=1）：索引落后 = 有新归档还没进向量库，
           # 这批结果里可能少了它们。不落后就别再发请求了。
           "need_refresh": bool(stale), "added": added,
           "phase": "index" if idx_on else "fast",
           "vid": src_vid}          # 第二枪带回去，好让「本条」还是标成自己
    # 存一份在服务端：油猴脚本搜完是「打开本地页面」跳过来的，那个页面的
    # sessionStorage 里没有这次的结果，只能按 token 回来取。
    if tok_in and _FRES.get(tok_in):
        # 第二枪：把同一个 token 的结果就地升级成更全的这一批 —— 之后刷新
        # #/search?img=<tok> 看到的也是补过索引的结果，不会又退回少的那些
        _FRES[tok_in] = (time.time(), out)
        out["token"] = tok_in
    else:
        out["token"] = frame_put(out)
        frame_put_img(out["token"], img, ext)
    return out


# 语义搜索的候选池缓存（2026-12-20 加翻页）：同一个词只打一次 Drecall，翻页从池里切片。
# key = (q, collection, 阈值)；value = (ts, pool)。Drecall top_k=300 帧 → 一次至多
# 300 个不同文件，所以整池就够翻好几页（60/页），不用为翻页重新编码/重算相似度。
_SEM = {}
_SEM_TTL = 10 * 60
_SEM_KEEP = 8
_SEM_POOL = 300


def _sem_pool(q, thr, collection):
    """跑一次 Drecall 文字搜：命中文件 → 作品 id → 按相似度排序 + 作品级去重（全集）。"""
    res = _drecall_text(q, _SEM_POOL, thr, collection)
    hits = [h for h in (res.get("hits") or []) if isinstance(h, dict) and h.get("path")]
    mapped = _hits_to_videos([h["path"] for h in hits])
    seq = _hit_order(hits, mapped)      # 同一部片子多帧命中 → 按作品去重
    return {
        "seq": seq,
        "unmatched": max(0, len({h["path"] for h in hits}) - len({v for v, _s in seq})),
        "engine_ms": res.get("elapsed_ms"),
        "scanned": res.get("scanned"),
    }


def sem_search(params):
    """纯文字「语义搜画面」：把这句话交给 Drecall 的 CLIP 文字编码，和每一帧的
    图像向量比 —— 找的是**画面内容**，不是标题里的字。

    跟 q_search 的分工（两条路，别混）：
      · q_search   只比文字：标题 / 作者 / 抖音号 / 备注 LIKE '%词%'。几十毫秒，
                   命中精确（写了的字才找得到），但「一个人在雨里跑」这种没进标题的
                   描述永远搜不出来；
      · sem_search 只比画面：CLIP 把描述编码成向量去比画面。能按描述找内容，代价是慢
                   （建索引 + 文本编码，通常 1~4s），相似度绝对值也低（0.4 上下就算像），
                   长尾里会混进「大致像」的东西 —— 所以前端默认还是关键词，这条要人点。
    复用 _drecall_text / _hits_to_videos / _hit_order，和图搜是同一套映射（Drecall 认
    磁盘路径，库里认作品 id，只能靠 path 对上）。

    ── 两段式（用户 2026-12-10 提的）──────────────────────────────────────
    以前是「先建索引再搜」，每次搜索都要白付：建索引扫描 1~2s（有新归档时更久）
    + Drecall 建完索引后**第一次**搜索 ~3s 的编码器/CUDA 初始化惩罚。
    但绝大多数时候索引根本没落后，这几秒纯属白等。

    现在默认 `idx=0`：**只拿现有索引搜**（几百毫秒），先把这批结果给前端画出来，
    响应里用 `need_refresh` 告诉前端「索引落后了（有新归档没进向量库）」。
    前端看这个标记决定要不要补第二枪 `idx=1`（会真的建索引再搜一遍），
    在后台跑、结果通常一模一样，真多出来几条再就地插进列表（见 app.js semRefresh）。
    """
    t0 = time.time()
    q = str(params.get("q", [""])[0] or "").strip()[:80]
    limit = min(max(int(params.get("limit", ["60"])[0] or 60), 1), _SEM_POOL)
    offset = max(0, int(params.get("offset", ["0"])[0] or 0))
    if not q:
        return {"ok": True, "q": "", "items": [], "n": 0, "total": 0, "offset": 0,
                "limit": limit, "next": 0, "has_more": False, "counts": {"videos": 0},
                "ms": 0, "engine_ms": 0, "scanned": 0, "unmatched": 0, "idx": None,
                "need_refresh": False, "added": 0, "phase": "fast"}
    c = drecall_cfg()
    # idx=1 才是「建完索引再搜」（前端第二枪）；默认只搜不建，别让用户等索引
    idx_on = str((params.get("idx") or ["0"])[0] or "0").strip().lower() \
        not in ("0", "", "off", "no", "false")
    stale, added = drecall_stale()
    idx = None
    if idx_on:
        # 刚归档的作品还没进向量索引，不建一次就搜不到自己刚下的（跟图搜同一条纪律）
        idx = drecall_index(wait=float((params.get("wait") or ["8"])[0] or 8))
        stale, added = drecall_stale()      # 建完再看一眼：多半已经不落后了
    # 文字→图像的余弦本来就压得低（0.4 就算很像），阈值比图搜松一点
    thr = max(0.18, float(c["min_score"]) - 0.07)
    coll = str(c.get("collection") or "")
    ckey = (q, coll, round(thr, 3))
    now = time.time()
    ent = _SEM.get(ckey)
    pool = None
    if ent and not idx_on and now - ent[0] < _SEM_TTL:
        # 同一句话翻页：候选池（按相似度排好、作品级去重的全集）直接切片，不打 Drecall
        pool = ent[1]
        _SEM[ckey] = (now, pool)           # 续期
    else:
        try:
            pool = _sem_pool(q, thr, coll)
        except urllib.error.HTTPError as e:
            detail = ""
            try:
                detail = (e.read() or b"").decode("utf-8", "replace")[:200]
            except Exception:                              # noqa: BLE001
                pass
            return {"ok": False, "error": "相似库返回 %s：%s" % (e.code, detail or e.reason)}
        except Exception as e:                             # noqa: BLE001
            low = str(e).lower()
            why = ("连不上（服务没启动？）" if ("10061" in low or "refused" in low)
                   else str(e)[:120])
            return {"ok": False,
                    "error": "语义搜画面要连 Drecall，%s %s —— 请先按 Drecall 文档启动检索服务"
                             % (c["base"], why)}
        _SEM[ckey] = (now, pool)
        for k in [k for k, v in _SEM.items() if now - v[0] > _SEM_TTL]:
            if k != ckey:
                _SEM.pop(k, None)
        while len(_SEM) > _SEM_KEEP:
            _SEM.pop(min(_SEM, key=lambda k: _SEM[k][0]), None)

    all_seq = pool["seq"]
    total = len(all_seq)
    page = all_seq[offset: offset + limit]
    items = []
    if page:
        ids = [v for v, _s in page]
        by = {}
        # q_items 的 limit 上限 200：每 100 条一组取整行（补索引那次可能一次要 100+ 条）
        for i in range(0, len(ids), 100):
            chunk = ids[i:i + 100]
            got = q_items({"mode": ["search"], "ids": [",".join(chunk)],
                           "limit": [str(len(chunk))], "offset": ["0"]})
            for x in (got.get("items") or []):
                by[x["id"]] = x
        for v, s in page:
            x = by.get(v)
            if not x:
                continue
            # 和「识别画面」同一套字段：卡片右上角据此画「语义 xx%」角标
            x["sim"] = round(s, 4)
            x["via"] = "text"
            items.append(x)
    return {"ok": True, "q": q, "items": items, "n": len(items),
            "total": total, "offset": offset, "limit": limit,
            "next": offset + len(page) if page else offset,
            "has_more": (offset + len(page) if page else offset) < total,
            "counts": {"videos": total},
            # 命中的文件里有相当一部分不在归档目录（Drecall 索引整台机器的图/视频）
            "unmatched": pool["unmatched"],
            "ms": int((time.time() - t0) * 1000), "idx": idx,
            "engine_ms": pool["engine_ms"], "scanned": pool["scanned"],
            # 前端据此决定要不要补第二枪（idx=1）：索引落后 = 有新归档还没进向量库，
            # 这批结果里可能少了它们。不落后就别再发请求了。
            "need_refresh": bool(stale), "added": added,
            "phase": "index" if idx_on else "fast"}


def q_authors(params):
    """作者列表（「作者」标签页）。支持的筛选参数（全部可叠加）：

    kw    关键字：作者 key / 昵称 / 抖音号 / 新抖音号
    st    补全状态：done 已核对 / fail 待人工 / review 待细查 / unk 未知
    fans  粉丝档：0 / u1k(<1千) / 1k(≥1千) / 10k(≥1万) / 100k(≥10万)
    n     作品数档：1 / 2(2~9) / 10(10~49) / 50(≥50)
    ip    1 有 IP 属地 / 0 没有
    gd    1 男 / 2 女（库里 male/female 与 男/女 两种写法都有）
    vf    1 有认证
    lk    总获赞档：0 / u1w(<1万) / 1w(≥1万) / 10w(≥10万) / 100w(≥100万)
    fw    1 已关注 / 0 未关注
    live  1 直播中
    sec    1 私密号 / 0 非私密
    age   年龄档：u18 / 18(18~25) / 26(26~35) / 36(≥36)
    dfrom / dto
          「指定日期区间内有作品」的号（YYYY-MM-DD，含首尾两天）。
          筛选后作品数 n 仍是**全部**作品数，另返 nwin = 区间内作品数；
          排序 last 也切成区间内最新。日期区间与纯图号互斥（纯图没有发布时间）。
    tsrc  name = 时间用文件名里的发布时间（与作者页「时间用发布」开关一致）
    sort  n 作品数(默认) / fans 粉丝 / last 最近更新 / added 最近加入 / name 昵称
    """
    q = params.get("q", [""])[0].strip()
    kw = (params.get("kw", [""])[0] or q).strip()
    st = (params.get("st", [""])[0] or "").strip().lower()
    fans = (params.get("fans", [""])[0] or "").strip().lower()
    nb = (params.get("n", [""])[0] or "").strip().lower()
    ip = (params.get("ip", [""])[0] or "").strip()
    gd = (params.get("gd", [""])[0] or "").strip()
    vf = (params.get("vf", [""])[0] or "").strip()
    imgf = (params.get("img", [""])[0] or "").strip()
    lk = (params.get("lk", [""])[0] or "").strip().lower()
    fw = (params.get("fw", [""])[0] or "").strip()
    live = (params.get("live", [""])[0] or "").strip()
    sec = (params.get("sec", [""])[0] or "").strip()
    agf = (params.get("age", [""])[0] or "").strip().lower()
    sort = (params.get("sort", ["n"])[0] or "n").strip().lower()
    limit = min(int(params.get("limit", ["300"])[0] or 300), 1000)
    offset = max(int(params.get("offset", ["0"])[0] or 0), 0)
    # 时间基准：作者页「时间用发布」打开时按文件名里的发布时间，
    # 作品数 / 最近更新 / 日期区间必须跟显示用同一个钟。
    tsrc = (params.get("tsrc", [""])[0] or "").strip().lower()
    tm = ("COALESCE(NULLIF(v.ntime,0), v.mtime)" if tsrc == "name" else "v.mtime")
    dfrom = _day_ts(params.get("dfrom", [""])[0])
    dto = _day_ts(params.get("dto", [""])[0], end=True)

    where = ["v.missing=0", "v.author IS NOT NULL", "v.author <> ''"]
    args = []
    if kw:
        # key / 昵称 / 抖音号 / 新抖音号 / 人工备注 都能搜（2026-11-15：搜新号也要能搜到改名账号）
        where.append("(v.author LIKE ? OR EXISTS(SELECT 1 FROM profiles sp "
                     "WHERE sp.author=v.author AND (sp.nickname LIKE ? "
                     "OR sp.dy_id LIKE ? OR COALESCE(sp.new_id,'') LIKE ? "
                     "OR COALESCE(sp.note,'') LIKE ?)))")
        args.extend([f"%{kw}%"] * 5)
    # 先从 videos 聚合出「有作品的作者」（顺便算作品数/最近时间），资料条件放到外层，
    # 这样 COUNT 与分页共用同一套 WHERE，翻页不会前后不一致。
    # added = 作者最早一条作品的入库时间（≈ 作者加入视频库的时间），给「最近加入」排序用
    agg = (f"SELECT v.author, COUNT(*) n, MAX({tm}) last, MIN(v.added) added FROM videos v "
           f"WHERE {' AND '.join(where)} GROUP BY v.author")
    # 「指定日期区间内有作品」：单独再聚合一份（区间内条数 + 区间内最新），
    # 与上面的全量聚合 JOIN。**不要**直接把日期塞进上面的 WHERE —— 那样 n 会变成
    # 「区间内作品数」，作者列表的「作品数」和排序就全错了。
    # 这里不加 kw 等条件（JOIN 后由 a 侧保证），参数只跟日期走，顺序干净。
    win_where, win_args = [], []
    if dfrom is not None:
        win_where.append(f"{tm} >= ?")
        win_args.append(dfrom)
    if dto is not None:
        win_where.append(f"{tm} < ?")
        win_args.append(dto)
    has_win = bool(win_where)
    winagg = ""
    if has_win:
        base = ["v.missing=0", "v.author IS NOT NULL", "v.author <> ''"]
        winagg = (f"SELECT v.author, COUNT(*) wn, MAX({tm}) wlast FROM videos v "
                  f"WHERE {' AND '.join(base + win_where)} GROUP BY v.author")
    # 「只有图、没有视频」的号（纯图标签的唯一入口）并进同一份作者清单：
    # n=0、img=图片数。关键字筛选在这里先过一遍（号 / 档案昵称），
    # 其它筛选条件交给外层，和作品作者共用同一套 WHERE，翻页才不会错乱。
    # 按日期筛「这段时间发过作品」时纯图号不参与：它们没有发布时间可比。
    pure = [] if has_win else _pure_only_authors()
    if pure:
        conn0 = connect()
        pn = {r["author"]: (r["nickname"] or "") for r in
              conn0.execute("SELECT author, COALESCE(nickname,'') nickname FROM profiles")}
        conn0.close()
        if kw:
            low = kw.lower()
            # 根目录散图（`authorA 11i22i33 2.webp`）的系列名也能搜到对应的纯图号：
            # 搜「11i22i33」或「authorA 11i22i33」应能找到 authorA。
            loose_stems = []
            try:
                for nm, _fp in _root_loose_imgs():
                    st = os.path.splitext(os.path.basename(nm))[0].strip().lower()
                    if len(st) >= 4:
                        loose_stems.append(st)
            except Exception:                              # noqa: BLE001
                loose_stems = []

            def _pure_kw_hit(k):
                if low in k.lower() or low in (pn.get(k) or "").lower():
                    return True
                s = low
                for st in loose_stems:
                    if s in st and _loose_match(st, k):
                        return True
                return False
            pure = [(k, n) for k, n in pure if _pure_kw_hit(k)]
    if pure:
        vals = ",".join(["(?,?)"] * len(pure))
        agg = (f"SELECT author, n, last, added, 0 img FROM ({agg}) UNION ALL "
               f"SELECT column1 AS author, 0 AS n, 0 AS last, 0 AS added, column2 AS img "
               f"FROM (VALUES {vals})")
        args = args + [x for kv in pure for x in kv]
    else:
        agg = f"SELECT author, n, last, added, 0 img FROM ({agg})"

    ow, oarg = [], []
    NICK = "COALESCE(p.nickname,'')"
    FANS = "COALESCE(p.follower,0)"
    LIKES = "COALESCE(p.likes,0)"
    # 按日期筛过之后，「最近更新」按**区间内**最新排（不然排出来的顺序和筛选无关）
    LAST = "COALESCE(w.wlast, a.last)" if has_win else "a.last"
    # 方向：asc = 再点一次当前排序项翻过来的倒序。空昵称永远排末尾（CASE 那段不翻），
    # 只翻真正的排序键，避免倒序时空昵称跑到最前面。
    direction = (params.get("dir", ["desc"])[0] or "desc").lower()
    rev = direction == "asc"
    dd = "ASC" if rev else "DESC"
    SORTS = {
        "": f"a.n {dd}, a.img {dd}", "n": f"a.n {dd}, a.img {dd}",
        "custom": f"a.n {dd}, a.img {dd}", "default": f"a.n {dd}, a.img {dd}",
        "fans": f"{FANS} {dd}, a.n {dd}",
        "last": f"{LAST} {dd}",
        "added": f"a.added {dd}, a.n {dd}",
        "name": f"CASE WHEN {NICK}='' THEN 1 ELSE 0 END, {NICK} {dd}, a.author {dd}",
    }
    if st == "done":
        ow.append(f"{NICK}<>''")
    elif st == "fail":
        # 待人工 = **人还没对上号**（没有昵称），不是「fail 位为 1」。
        # 一个 fail 位扛了太多东西：网络抖动、接口空响应、被风控、补字段失败……
        # 这些都会让已经核对好的作者页变成「已核对 + 待人工」自相矛盾
        # （2026-11-19 用户报 84465881 土土 / 325822914 李闽轩）。
        # 有昵称的一律算已核对，补字段的破事不进「待人工」池子。
        ow.append("COALESCE(p.fail,0)=1 AND COALESCE(p.nickname,'')=''")
    elif st == "nf":
        ow.append("COALESCE(p.nf,0)=1")
    elif st == "review":
        ow.append("COALESCE(p.review,0)=1")
    elif st == "unk":
        ow.append(f"{NICK}='' AND COALESCE(p.fail,0)=0 AND COALESCE(p.review,0)=0"
                  " AND COALESCE(p.nf,0)=0")
    if fans == "0":
        ow.append(f"{FANS}=0")
    elif fans == "u1k":
        ow.append(f"{FANS}>0 AND {FANS}<1000")
    elif fans == "1k":
        ow.append(f"{FANS}>=1000")
    elif fans == "10k":
        ow.append(f"{FANS}>=10000")
    elif fans == "100k":
        ow.append(f"{FANS}>=100000")
    if nb == "1":
        ow.append("a.n=1")
    elif nb == "2":
        ow.append("a.n BETWEEN 2 AND 9")
    elif nb == "10":
        ow.append("a.n BETWEEN 10 AND 49")
    elif nb == "50":
        ow.append("a.n>=50")
    if ip == "1":
        ow.append("COALESCE(p.ip_loc,'')<>''")
    elif ip == "0":
        ow.append("COALESCE(p.ip_loc,'')=''")
    if gd == "1":
        ow.append("p.gender IN ('男','male')")
    elif gd == "2":
        ow.append("p.gender IN ('女','female')")
    if vf == "1":
        ow.append("COALESCE(p.verify,'')<>''")
    # ── 更多作者筛选：总获赞 / 关注关系 / 直播 / 私密 / 年龄 ──
    if lk == "0":
        ow.append(f"{LIKES}=0")
    elif lk == "u1w":
        ow.append(f"{LIKES}>0 AND {LIKES}<10000")
    elif lk == "1w":
        ow.append(f"{LIKES}>=10000")
    elif lk == "10w":
        ow.append(f"{LIKES}>=100000")
    elif lk == "100w":
        ow.append(f"{LIKES}>=1000000")
    if fw == "1":
        ow.append("EXISTS(SELECT 1 FROM followed fl WHERE fl.author=a.author)")
    elif fw == "0":
        ow.append("NOT EXISTS(SELECT 1 FROM followed fl WHERE fl.author=a.author)")
    if live == "1":
        ow.append("COALESCE(p.live,0)=1")
    if sec == "1":
        ow.append("COALESCE(p.secret,0)=1")
    elif sec == "0":
        ow.append("COALESCE(p.secret,0)=0")
    if agf == "u18":
        ow.append("COALESCE(p.age,0)>0 AND COALESCE(p.age,0)<18")
    elif agf == "18":
        ow.append("COALESCE(p.age,0) BETWEEN 18 AND 25")
    elif agf == "26":
        ow.append("COALESCE(p.age,0) BETWEEN 26 AND 35")
    elif agf == "36":
        ow.append("COALESCE(p.age,0)>=36")
    if imgf == "1":
        # 只有纯图的号（n=0、img>0）：作者列表里专门给一个入口，不然 6000 多人翻不到底
        ow.append("a.n=0 AND a.img>0")
    outer = (" WHERE " + " AND ".join(ow)) if ow else ""
    # 有日期筛选时 FROM 里多一个区间聚合，作者必须两边都有才留（= 区间内发过作品）
    from_sql = (f"({agg}) a JOIN ({winagg}) w ON w.author = a.author "
                f"LEFT JOIN profiles p ON p.author = a.author") if has_win else \
               (f"({agg}) a LEFT JOIN profiles p ON p.author = a.author")
    NWIN = "COALESCE(w.wn,0)" if has_win else "0"
    extra = win_args if has_win else []

    conn = connect()
    # 2026-12-05：以前 rows 和 total 各跑一次 `GROUP BY author` 全表聚合（库大时翻页
    # 接近 1s）。窗口 COUNT 在同一遍结果上给出过滤后的总数，聚合只做一次。
    rows = conn.execute(f"""
        SELECT COUNT(*) OVER() AS _total,
               a.author, a.n n, a.last last, a.added added, {NWIN} nwin,
               COALESCE(p.nickname,'') nick, COALESCE(p.avatar_file,'') ava,
               COALESCE(p.follower,0) fans, COALESCE(p.dy_id,'') dyid,
               COALESCE(p.sec_uid,'') sec, COALESCE(p.signature,'') sig,
               COALESCE(p.following,0) fwing, COALESCE(p.likes,0) likes,
               COALESCE(p.works,0) works, COALESCE(p.ip_loc,'') ip,
               COALESCE(p.age,0) age, COALESCE(p.gender,'') gender,
               COALESCE(p.city,'') city, COALESCE(p.fail,0) fail,
               COALESCE(p.fail_reason,'') fmsg, COALESCE(p.bg,'') bg,
               COALESCE(p.review,0) review, COALESCE(p.review_reason,'') rmsg,
               COALESCE(p.updated_at,0) at,
               COALESCE(p.verify,'') verify, COALESCE(p.live,0) live,
               COALESCE(p.cover_color,'') color, COALESCE(p.uid,'') uid,
               COALESCE(p.secret,0) secret,
               COALESCE(p.nf,0) nf, COALESCE(p.note,'') note, COALESCE(a.img,0) img
        FROM {from_sql}
        {outer}
        ORDER BY {SORTS.get(sort, SORTS['n'])} LIMIT ? OFFSET ?
    """, args + extra + oarg + [limit, offset]).fetchall()
    total = rows[0]["_total"] if rows else 0
    filled = conn.execute("SELECT COUNT(*) FROM profiles WHERE COALESCE(nickname,'')<>''").fetchone()[0]
    conn.close()
    return {"items": [{"author": r["author"], "n": r["n"], "last": r["last"],
                       "added": r["added"] or 0, "nwin": r["nwin"] or 0,
                       "nickname": r["nick"] or "", "avatar_file": r["ava"] or "",
                       "follower": r["fans"] or 0, "dy_id": r["dyid"] or "",
                       "sec_uid": r["sec"] or "", "signature": r["sig"] or "",
                       "following": r["fwing"] or 0, "likes": r["likes"] or 0,
                       "works": r["works"] or 0, "ip_loc": r["ip"] or "",
                       "age": r["age"] or 0, "gender": r["gender"] or "",
                       "city": r["city"] or "", "profile_at": r["at"] or 0,
                       "fail": bool(r["fail"]), "fail_reason": r["fmsg"] or "",
                       "review": bool(r["review"]), "review_reason": r["rmsg"] or "",
                       "bg": r["bg"] or "", "done": bool(r["nick"]),
                       "verify": r["verify"] or "", "live": bool(r["live"]),
                       "cover_color": r["color"] or "", "uid": r["uid"] or "",
                       "secret": bool(r["secret"]),
                       "nf": bool(r["nf"]), "note": r["note"] or "",
                       "img": r["img"] or 0} for r in rows],
            "total": total, "filled": filled}


# ---------------------------------------------------------------- 「待更新」队列

def q_watch():
    """「待更新」列表：油猴看抖音时点「加入追更」攒下来的号。

    字段刻意跟作者列表（q_authors）对齐，前端直接套作者卡那张 HTML。
    作品数只聚合 watch 里这几个号（不用全表 GROUP BY）。
    """
    conn = connect()
    rows = conn.execute("""
        SELECT w.author, COALESCE(w.ts,0) ts,
               COALESCE(p.nickname,'') nick, COALESCE(p.avatar_file,'') ava,
               COALESCE(p.follower,0) fans, COALESCE(p.dy_id,'') dyid,
               COALESCE(p.new_id,'') nid, COALESCE(p.sec_uid,'') sec,
               COALESCE(p.secret,0) secret, COALESCE(p.nf,0) nf,
               COALESCE(p.fail,0) fail, COALESCE(p.fail_reason,'') fmsg,
               COALESCE(p.updated_at,0) at, COALESCE(v.n,0) n
        FROM watch w
        LEFT JOIN profiles p ON p.author = w.author
        LEFT JOIN (SELECT vv.author, COUNT(*) n FROM videos vv
                   WHERE vv.missing=0 AND vv.author IN (SELECT wa.author FROM watch wa)
                   GROUP BY vv.author) v ON v.author = w.author
        ORDER BY w.ts DESC, w.author
        LIMIT 500
    """).fetchall()
    conn.close()
    items = [{"author": r["author"], "added": r["ts"] or 0,
              "nickname": r["nick"] or "", "avatar_file": r["ava"] or "",
              "follower": r["fans"] or 0, "dy_id": r["dyid"] or "",
              "new_id": r["nid"] or "", "sec_uid": r["sec"] or "",
              "profile_at": r["at"] or 0, "n": r["n"] or 0,
              "secret": bool(r["secret"]), "nf": bool(r["nf"]),
              "fail": bool(r["fail"]), "fail_reason": r["fmsg"] or "",
              "done": bool(r["nick"])} for r in rows]
    return {"items": items, "total": len(items)}


def watch_add(author):
    """加入「待更新」（幂等）。号不在库里也允许加，但带 in_lib=False 回去让人知道。"""
    a = (author or "").strip()
    if not a:
        return {"ok": False, "error": "缺少作者"}
    conn = connect()
    added = False
    try:
        cur = conn.execute("INSERT OR IGNORE INTO watch(author, ts) VALUES(?,?)",
                           (a, time.time()))
        added = (cur.rowcount or 0) > 0
        conn.commit()
        n = conn.execute("SELECT COUNT(*) FROM watch").fetchone()[0]
        inlib = conn.execute("SELECT 1 FROM profiles WHERE author=?", (a,)).fetchone() is not None
    finally:
        conn.close()
    return {"ok": True, "author": a, "added": added, "total": n, "in_lib": inlib}


def watch_remove(author):
    a = (author or "").strip()
    conn = connect()
    try:
        conn.execute("DELETE FROM watch WHERE author=?", (a,))
        conn.commit()
        n = conn.execute("SELECT COUNT(*) FROM watch").fetchone()[0]
    finally:
        conn.close()
    return {"ok": True, "author": a, "total": n}


# ---------------------------------------------------------------- 抖音资料

def q_following(params):
    """「我的 - 关注」：我关注过的作者（本地记录，不调抖音）"""
    limit = min(int(params.get("limit", ["200"])[0] or 200), 1000)
    sort = (params.get("sort", ["custom"])[0] or "custom").lower()
    direction = (params.get("dir", ["desc"])[0] or "desc").lower()
    rev = direction == "asc"
    # 关注时间 DESC、拖拽序 ASC（NULL 兜底排末尾，不跟着方向翻）
    d = "ASC" if rev else "DESC"
    a = "DESC" if rev else "ASC"
    order = (f"ORDER BY COALESCE(f.ord, 1000000000) {a}, f.ts {d}" if sort == "custom"
             else f"ORDER BY f.ts {d}")
    conn = connect()
    rows = conn.execute(f"""
        SELECT f.author, f.ts,
               COALESCE(p.nickname,'') nick, COALESCE(p.avatar_file,'') ava,
               COALESCE(p.follower,0) fans, COALESCE(p.dy_id,'') dyid,
               COALESCE(p.signature,'') sig, COALESCE(p.ip_loc,'') ip,
               COALESCE(p.city,'') city, COALESCE(p.age,0) age,
               COALESCE(p.gender,'') gender, COALESCE(p.sec_uid,'') sec,
               COALESCE(c.n,0) n
        FROM followed f LEFT JOIN profiles p ON p.author = f.author
        LEFT JOIN (SELECT author, COUNT(*) n FROM videos WHERE missing=0 GROUP BY author) c
               ON c.author = f.author
        {order} LIMIT ?
    """, (limit,)).fetchall()
    conn.close()
    return {"items": [{
        "author": r["author"], "ts": r["ts"], "n": r["n"],
        "nickname": r["nick"] or "", "avatar_file": r["ava"] or "",
        "follower": r["fans"] or 0, "dy_id": r["dyid"] or "",
        "signature": r["sig"] or "", "ip_loc": r["ip"] or "",
        "city": r["city"] or "", "age": r["age"] or 0,
        "gender": r["gender"] or "", "sec_uid": r["sec"] or "",
    } for r in rows], "total": len(rows)}

def get_profile(author, conn=None):
    own = conn is None
    if own:
        conn = connect()
    r = conn.execute("SELECT * FROM profiles WHERE author=?", (author,)).fetchone()
    if own:
        conn.close()
    if not r:
        return None
    d = dict(r)
    d["avatar"] = d.get("avatar_file") or ""
    return d


def _int01(v):
    """live 这类布尔字段容错：接口重建时给过 '直播中' 这种字符串，别让 int() 炸。"""
    if isinstance(v, bool):
        return 1 if v else 0
    if isinstance(v, (int, float)):
        return 1 if v else 0
    s = str(v or "").strip()
    if not s or s in ("0", "false", "False", "None"):
        return 0
    try:
        return 1 if int(s) else 0
    except ValueError:
        return 1                      # '直播中' / 'true' 之类文字 → 真


def _sig_hist_put(conn, author, sig):
    """把一个**被换下来的旧签名**记进历史集（同文本只留一条，ts 取最近一次被换下的时间）。"""
    sig = (sig or "").strip()
    a = (author or "").strip()
    if not sig or not a:
        return
    conn.execute(
        "INSERT INTO profile_sigs(author,sig,ts) VALUES(?,?,?) "
        "ON CONFLICT(author,sig) DO UPDATE SET ts=excluded.ts",
        (a, sig, time.time()))


def _sig_hist_move(conn, old, new):
    """作者 key 改名 / 改号 / 合并时，把历史签名一起迁到新 key（同文本取较新的时间）。"""
    old, new = (old or "").strip(), (new or "").strip()
    if not old or not new or old == new:
        return
    try:
        rows = conn.execute("SELECT sig, ts FROM profile_sigs WHERE author=?",
                            (old,)).fetchall()
        for r in rows:
            conn.execute(
                "INSERT INTO profile_sigs(author,sig,ts) VALUES(?,?,?) "
                "ON CONFLICT(author,sig) DO UPDATE SET ts="
                "CASE WHEN excluded.ts > profile_sigs.ts THEN excluded.ts "
                "ELSE profile_sigs.ts END",
                (new, r[0], r[1] or 0))
        conn.execute("DELETE FROM profile_sigs WHERE author=?", (old,))
    except Exception:                                      # noqa: BLE001
        pass


def save_profile(author, data):
    conn = connect()
    # 历史签名集：这次写入的签名非空、且跟库里的旧签名不同 → 旧签名是「被更新掉的」，
    # 记进 profile_sigs（当前签名仍由下面的 CASE WHEN 覆盖进 profiles.signature）。
    # 空值本来就不覆盖签名（见下面的 CASE WHEN），所以「空」不算一次签名更新、不记历史。
    try:
        _new_sig = (data.get("signature") or "").strip()
        if _new_sig:
            _r = conn.execute(
                "SELECT COALESCE(signature,'') FROM profiles WHERE author=?",
                (author,)).fetchone()
            _old_sig = ((_r[0] if _r else "") or "").strip()
            if _old_sig and _old_sig != _new_sig:
                _sig_hist_put(conn, author, _old_sig)
    except Exception:                                      # noqa: BLE001
        pass
    conn.execute("""
        INSERT INTO profiles(author,sec_uid,dy_id,new_id,nickname,signature,avatar_file,
                             avatar_remote,follower,following,likes,works,
                             ip_loc,age,gender,city,bg,
                             verify,school,cover_color,live,secret,follow_status,
                             mix_count,favoriting,uid,short_id,raw,updated_at,gone)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(author) DO UPDATE SET
            sec_uid=CASE WHEN excluded.sec_uid<>'' THEN excluded.sec_uid
                         ELSE profiles.sec_uid END,
            dy_id=CASE WHEN excluded.dy_id<>'' THEN excluded.dy_id ELSE profiles.dy_id END,
            new_id=CASE WHEN excluded.new_id<>'' THEN excluded.new_id ELSE profiles.new_id END,
            nickname=CASE WHEN excluded.nickname<>'' THEN excluded.nickname
                          ELSE profiles.nickname END,
            signature=CASE WHEN excluded.signature<>'' THEN excluded.signature
                           ELSE profiles.signature END,
            avatar_file=CASE WHEN excluded.avatar_file<>'' THEN excluded.avatar_file
                             ELSE profiles.avatar_file END,
            avatar_remote=CASE WHEN excluded.avatar_remote<>'' THEN excluded.avatar_remote
                               ELSE profiles.avatar_remote END,
            follower=CASE WHEN excluded.follower>0 THEN excluded.follower
                          ELSE profiles.follower END,
            following=CASE WHEN excluded.following>0 THEN excluded.following
                           ELSE profiles.following END,
            likes=CASE WHEN excluded.likes>0 THEN excluded.likes ELSE profiles.likes END,
            works=CASE WHEN excluded.works>0 THEN excluded.works ELSE profiles.works END,
            ip_loc=CASE WHEN excluded.ip_loc<>'' THEN excluded.ip_loc ELSE profiles.ip_loc END,
            age=CASE WHEN excluded.age>0 THEN excluded.age ELSE profiles.age END,
            gender=CASE WHEN excluded.gender<>'' THEN excluded.gender ELSE profiles.gender END,
            city=CASE WHEN excluded.city<>'' THEN excluded.city ELSE profiles.city END,
            bg=CASE WHEN excluded.bg<>'' THEN excluded.bg ELSE profiles.bg END,
            verify=CASE WHEN excluded.verify<>'' THEN excluded.verify ELSE profiles.verify END,
            school=CASE WHEN excluded.school<>'' THEN excluded.school ELSE profiles.school END,
            cover_color=CASE WHEN excluded.cover_color<>'' THEN excluded.cover_color
                             ELSE profiles.cover_color END,
            live=CASE WHEN excluded.live>0 THEN excluded.live ELSE profiles.live END,
            secret=CASE WHEN excluded.secret>0 THEN excluded.secret ELSE profiles.secret END,
            follow_status=CASE WHEN excluded.follow_status>0 THEN excluded.follow_status
                               ELSE profiles.follow_status END,
            mix_count=CASE WHEN excluded.mix_count>0 THEN excluded.mix_count
                           ELSE profiles.mix_count END,
            favoriting=CASE WHEN excluded.favoriting>0 THEN excluded.favoriting
                            ELSE profiles.favoriting END,
            uid=CASE WHEN excluded.uid<>'' THEN excluded.uid ELSE profiles.uid END,
            short_id=CASE WHEN excluded.short_id<>'' THEN excluded.short_id
                          ELSE profiles.short_id END,
            raw=excluded.raw, fail=0, fail_reason='',
            review=0, review_reason='', updated_at=excluded.updated_at,
            /* 抓到资料 = 这个人在抖音上存在，人工查无标记自然解除（fail/review 同理清零） */
            nf=0,
            /* gone 只从 0 变 1：搜索兜底返回里没带 gone，不能因此把标记清掉 */
            gone=CASE WHEN ?=1 THEN 1 ELSE profiles.gone END
    """, (author, data.get("sec_uid") or "", data.get("dy_id") or "",
          data.get("new_id") or "",
          data.get("nickname") or "", data.get("signature") or "",
          data.get("avatar_file") or "", data.get("avatar_remote") or "",
          int(data.get("follower") or 0), int(data.get("following") or 0),
          int(data.get("likes") or 0), int(data.get("works") or 0),
          data.get("ip_loc") or "", max(0, int(data.get("age") or 0)),
          data.get("gender") or "", data.get("city") or "",
          data.get("bg") or "",
          data.get("verify") or "", data.get("school") or "",
          data.get("cover_color") or "", _int01(data.get("live")),
          _int01(data.get("secret")), int(data.get("follow_status") or 0),
          int(data.get("mix_count") or 0), int(data.get("favoriting") or 0),
          str(data.get("uid") or ""), str(data.get("short_id") or ""),
          json.dumps(data, ensure_ascii=False)[:4000], time.time(),
          1 if data.get("gone") else 0,
          1 if data.get("gone") else 0))
    conn.commit()
    conn.close()
    return get_profile(author)


def mark_fail(author, reason):
    """补不到就打个标记，前端显示「待人工」，不再反复重试。
    只有**登录接口**这条老通道失败才走这里 —— 它带 cookie、还能退搜索，结果可信。"""
    conn = connect()
    conn.execute("""
        INSERT INTO profiles(author, fail, fail_reason, updated_at) VALUES(?,1,?,?)
        ON CONFLICT(author) DO UPDATE SET fail=1, fail_reason=excluded.fail_reason,
                                          review=0, review_reason='',
                                          updated_at=excluded.updated_at
    """, (author, (reason or "")[:160], time.time()))
    conn.commit()
    conn.close()


def mark_banned(author, reason="账号已封禁"):
    """主页能打开、但平台已封禁 —— 有别于「已注销」。
    两者都置 gone=1（线上不可见），靠 reason 里的「封」字让前端挂不同徽章：
    「线上已封号」vs「线上已注销」。封号号常留有昵称/粉丝残影，所以不清其它字段。"""
    conn = connect()
    conn.execute("""
        INSERT INTO profiles(author, gone, fail, fail_reason, updated_at) VALUES(?,1,1,?,?)
        ON CONFLICT(author) DO UPDATE SET gone=1, fail=1, fail_reason=excluded.fail_reason,
                                          review=0, review_reason='',
                                          updated_at=excluded.updated_at
    """, (author, (reason or "账号已封禁")[:160], time.time()))
    conn.commit()
    conn.close()


def mark_private(author, reason="私密账号"):
    """主页能打开、号也确认对得上，但账号设了私密 —— 分享面板只有「发私信」，拿不到名片链接。

    和封号/注销不同：**账号还活着**，只是没关注看不到内容，所以 `gone` 不置 1
    （置 1 会被当成「线上已注销」展示）。用 fail=1 + fail_reason 落一条结论，
    前端按 reason 里的「私密」挂独立徽章；`review` 清掉，别再让它挂「待细查」。
    """
    conn = connect()
    conn.execute("""
        INSERT INTO profiles(author, gone, fail, fail_reason, updated_at) VALUES(?,0,1,?,?)
        ON CONFLICT(author) DO UPDATE SET gone=0, fail=1, fail_reason=excluded.fail_reason,
                                          review=0, review_reason='',
                                          updated_at=excluded.updated_at
    """, (author, (reason or "私密账号")[:160], time.time()))
    conn.commit()
    conn.close()


def mark_review(author, reason):
    """游客接口没查到 → 打「待细查」，**不是**「待人工」。

    游客通道只打 search/sug（联想），能力本来就比登录+搜索弱：英文短号、下划线号、
    刚改过号的作者经常联想不出来，但登录通道一次就 Searched 到了。所以这类不判死刑，
    留在待细查列表里，等用户挑个时间用登录接口单独复核。
    （`fail` 不动：万一这个人之前是「未公开 IP 属地」这种，别把结论冲掉。）
    """
    conn = connect()
    conn.execute("""
        INSERT INTO profiles(author, review, review_reason, updated_at) VALUES(?,1,?,?)
        ON CONFLICT(author) DO UPDATE SET review=1, review_reason=excluded.review_reason,
                                          updated_at=excluded.updated_at
    """, (author, (reason or "")[:160], time.time()))
    conn.commit()
    conn.close()


def clear_review(author):
    conn = connect()
    conn.execute("UPDATE profiles SET review=0, review_reason='' WHERE author=?", (author,))
    conn.commit()
    conn.close()


def clear_fail(author):
    conn = connect()
    conn.execute("UPDATE profiles SET fail=0, fail_reason='' WHERE author=?", (author,))
    conn.commit()
    conn.close()


RENAME_COLS = ("sec_uid", "dy_id", "nickname", "signature", "avatar_file", "avatar_remote",
               "ip_loc", "gender", "city", "bg", "verify", "school", "cover_color", "raw")
RENAME_NUMS = ("follower", "following", "likes", "works", "age",
               "live", "secret", "follow_status", "mix_count", "favoriting")


def _move_person_links(conn, old, new):
    """person_links 里的引用从 old 改指 new（改名 / 归位**必须**调）。

    2026-11-20 new_example 事故：rename_author 只改了 videos.author 和 profiles，
    关联表没动 —— 改号后作者页「同人异号」直接空掉（这个 key 不在任何一条边里），
    而旧键那两行还留着，指向一个已经不存在的作者。
    表是 PRIMARY KEY(a,b)，`UPDATE OR IGNORE` 撞到已存在的 (new, x) 会**跳过**、
    把旧行留在原地，所以更新完必须再按旧键清一遍，否则边不会真的搬过去。
    """
    conn.execute("UPDATE OR IGNORE person_links SET a=? WHERE a=?", (new, old))
    conn.execute("UPDATE OR IGNORE person_links SET b=? WHERE b=?", (new, old))
    conn.execute("DELETE FROM person_links WHERE a=? OR b=?", (old, old))
    conn.execute("DELETE FROM person_links WHERE a=b")
    # 「主动断开」记录里的引用也跟着迁，否则改号/归位后旧 key 那对断开失效，
    # rebuild 又会把两个号连回去。
    try:
        conn.execute("UPDATE OR IGNORE person_unlinks SET a=? WHERE a=?", (new, old))
        conn.execute("UPDATE OR IGNORE person_unlinks SET b=? WHERE b=?", (new, old))
        conn.execute("DELETE FROM person_unlinks WHERE a=? OR b=?", (old, old))
        conn.execute("DELETE FROM person_unlinks WHERE a=b")
    except Exception:                                      # noqa: BLE001
        pass


def _set_old_id(author, old):
    """记下「改号前的旧抖音号」（只作备注，不参与身份判定）。"""
    author, old = (author or "").strip(), (old or "").strip()
    if not author or not old or _norm_key(author) == _norm_key(old):
        return 0
    conn = connect()
    try:
        n = conn.execute("UPDATE profiles SET old_id=? WHERE author=?",
                         (old, author)).rowcount
        conn.commit()
        return n
    finally:
        conn.close()


def _alias_map(conn):
    """旧号 → 当前 key（改号留下的痕迹）。**只用来折叠，绝不当身份用。**

    两个来源：
    · `old_id`：`抖音号` 栏填新号 → key 已经迁成新号，旧号留在这里；
    · `new_id`：`新抖音号` 栏填新号 → key 还是旧号（key 自己就是旧号，不映射）。

    用途只有一个：`person_links` / 「同人异号」列表里，旧号不能算成**另一个账号**。
    用户口径（2026-11-20）：「旧号 old_example 对应的新号是 new_example，这是修改号；
    33903688384 才算同人异号 —— 同人异号列表只能有 2 个号，其中一号才有新旧号名。」
    """
    m = {}
    for r in conn.execute(
            "SELECT author, dy_id, new_id, COALESCE(old_id,'') AS oid FROM profiles"):
        a = (r["author"] or "").strip()
        if not a:
            continue
        ka = _norm_key(a)
        oid = (r["oid"] or "").strip()
        if oid and _norm_key(oid) != ka:
            m[_norm_key(oid)] = a
        dy = (r["dy_id"] or "").strip()
        nid = (r["new_id"] or "").strip()
        # 老口径：key 还是旧号、新号记在 new_id —— 旧号就是 key 自己，不折叠
        if nid and dy and _norm_key(dy) != ka and _norm_key(nid) == ka:
            m.setdefault(_norm_key(dy), a)
    return m


def rename_author(old, new, merge=True):
    """把作者 key 从 old 改成 new —— 手动归档 / 把同一个人的两个 key 合到一起。

    - videos.author 全改，并打 manual=1（以后重扫不会被文件名解析改回去）
    - profiles 合并：new 已有的非空字段优先，空着的用 old 的补
    - followed 同步迁移
    - person_links（含手工关联）一并改指 —— 漏了这条，改号后关联的号就「丢了」
    """
    old, new = (old or "").strip(), (new or "").strip()
    if not old or not new:
        return {"ok": False, "error": "作者名不能为空"}
    if old == new:
        return {"ok": False, "error": "名字没变"}
    conn = connect()
    try:
        o = get_profile(old, conn)
        t = get_profile(new, conn)
        moved = conn.execute("UPDATE videos SET author=?, manual=1 WHERE author=?",
                             (new, old)).rowcount
        try:
            conn.execute("UPDATE OR IGNORE followed SET author=? WHERE author=?", (new, old))
        except Exception:
            pass
        _move_person_links(conn, old, new)
        _sig_hist_move(conn, old, new)
        conn.commit()
    finally:
        conn.close()

    if o and merge:
        merged = {}
        for k in RENAME_COLS:
            vn, vo = (t or {}).get(k), o.get(k)
            merged[k] = vn if (vn not in (None, "")) else vo
        for k in RENAME_NUMS:
            merged[k] = max(int((t or {}).get(k) or 0), int(o.get(k) or 0))
        c2 = connect()
        c2.execute("DELETE FROM profiles WHERE author=?", (old,))
        c2.commit()
        c2.close()
        try:
            save_profile(new, merged)
            # 合并时 old 的签名如果跟最终留下的不一样，也是被换下来的旧签名 → 进历史
            _osig = (o.get("signature") or "").strip()
            if _osig and _osig != (merged.get("signature") or "").strip():
                c3 = connect()
                try:
                    _sig_hist_put(c3, new, _osig)
                    c3.commit()
                finally:
                    c3.close()
        except Exception as e:
            return {"ok": True, "moved": moved, "author": new, "warn": str(e)[:120]}
    elif o:
        c2 = connect()
        c2.execute("DELETE FROM profiles WHERE author=?", (new,))
        try:
            c2.execute("DELETE FROM profile_sigs WHERE author=?", (new,))
        except Exception:                                  # noqa: BLE001
            pass
        _sig_hist_move(c2, old, new)
        c2.execute("UPDATE profiles SET author=? WHERE author=?", (new, old))
        c2.commit()
        c2.close()
    # alt_ids 只由文件名算出（跟 author 无关）：改名不用全库重算（9 万行 5.5 秒！），
    # 扫描增量和启动维护会刷新；这里只重建关联边（按新 key 折叠旧号，约 0.2 秒）。
    rebuild_person_links()
    return {"ok": True, "moved": moved, "author": new}


def rekey_to_dy(author, new_key):
    """人工改了抖音号 = 改了身份：把作者 key 改成这串抖音号，**以当前这份资料为准**。

    2026-11-15 用户定档：库里不再有「文件名 key」和「抖音号」两个身份，身份就是抖音号。
    人工把抖音号从 lbs333 改成 lbs333_ 后，key 必须立刻跟着变 —— 否则每次重新抓取
    仍按旧 key（lbs333）搜，抓到的是另一个同号的人（3cho），改多少次号都会被冲掉。

    和 rename_author 的区别：
    - 合并资料时**当前 key 的字段优先**（用户刚编辑过的那份），目标 key 只补空位；
    - person_links（含手工关联）里的引用一并改指，不留断链。
    """
    author, new_key = (author or "").strip(), (new_key or "").strip()
    if not author or not new_key:
        return {"ok": False, "error": "作者名不能为空"}
    # 精确比较（**不能用 _norm_key**：它把 _ . - 抹平，lbs333 和 lbs333_ 就成了
    # 「名字没变」→ 迁移被跳过，身份永远改不过来）。
    if author.lower() == new_key.lower():
        return {"ok": False, "error": "名字没变"}

    conn = connect()
    try:
        o = get_profile(author, conn=conn) or {}
        t = get_profile(new_key, conn=conn) or {}
        moved = conn.execute("UPDATE videos SET author=?, manual=1 WHERE author=?",
                             (new_key, author)).rowcount
        try:
            conn.execute("UPDATE OR IGNORE followed SET author=? WHERE author=?",
                         (new_key, author))
        except Exception:
            pass
        merged = {}
        if o:
            for k in RENAME_COLS:
                vo, vt = o.get(k), t.get(k)
                merged[k] = vo if (vo not in (None, "")) else vt
            for k in RENAME_NUMS:
                merged[k] = max(int(o.get(k) or 0), int(t.get(k) or 0))
            merged["author"] = new_key
            # 身份就是号：key 改成新号，dy_id 必须跟着（老规则「key 必须等于 dy_id」）。
            # 旧号不能赖在 dy_id 里 —— 那样主页会把旧号当「抖音号」显示，旧号进 old_id 备注列。
            if _idlike(new_key) and not _is_nick_key(new_key):
                merged["dy_id"] = new_key
            # 目标 key 若有一份别的资料（旧抓错/重复行），以当前这份覆盖掉；
            # 它那边的签名如果跟最终留下的不同，也记进历史（属于同一个人的旧签名）
            _tsig = ((t or {}).get("signature") or "").strip()
            _msig = (merged.get("signature") or "").strip()
            if _tsig and _tsig != _msig:
                _sig_hist_put(conn, new_key, _tsig)
            conn.execute("DELETE FROM profiles WHERE author IN (?, ?)", (author, new_key))
        _move_person_links(conn, author, new_key)
        _sig_hist_move(conn, author, new_key)
        conn.commit()
    finally:
        conn.close()

    if merged:
        was_fail = int(o.get("fail") or 0)
        was_review = int(o.get("review") or 0)
        save_profile(new_key, merged)
        # save_profile 会清标记：把「未公开 IP 属地」这类终审结论按原样补回
        if was_fail:
            mark_fail(new_key, o.get("fail_reason") or "待人工")
        elif was_review:
            mark_review(new_key, o.get("review_reason") or "待细查")
    # 改号（A → B）把旧号记成备注列 old_id。**必须早于 rebuild_person_links**：
    # 重建靠 _alias_map 把文件名里的旧号折叠到新 key，晚一步就又长出一个假账号。
    # 昵称键不算旧号（昵称不是号，别挂「旧号 ovo」这种徽章）；A→B→C 沿用最早的 A。
    old_keep = ""
    if o:
        old_keep = (o.get("old_id") or "").strip()
        if not old_keep:
            dyp = (o.get("dy_id") or "").strip()
            if dyp and _idlike(dyp) and not _is_nick_key(dyp) \
                    and _norm_key(dyp) != _norm_key(new_key):
                old_keep = dyp
    if not old_keep and _idlike(author) and not _is_nick_key(author) \
            and _norm_key(author) != _norm_key(new_key):
        old_keep = author
    if old_keep:
        _set_old_id(new_key, old_keep)
    # 同上：alt_ids 由文件名决定、与 key 无关，不做 5.5 秒的全库重算；只重建关联边
    rebuild_person_links()
    return {"ok": True, "moved": moved, "author": new_key, "old": author}


# 进程内的「旧 key → 当前 key」映射：补全过程中 key 被归位成抖音号后，
# 这一趟调用链里还拿着旧昵称的地方（收尾打标记、后台补全线程）能找回人。
_KEY_ALIAS = {}


def _cur_key(a):
    """旧键 → 当前键（没有归位过就是原样）。"""
    a = (a or "").strip()
    return _KEY_ALIAS.get(a, a)


def _is_nick_key(k):
    """这个作者键是不是「昵称」而不是抖音号（2026-11-19 用户点出的老 bug 判据）。

    早期下载模板 `{昵称}` 里没有号，键就是昵称；后来搜索/人工补全拿到真号，
    却只写进 profiles.dy_id，键还留着昵称 —— 身份就永远错着。
    这里只判「这串像不像号」：中文、空格、括号、emoji、纯字母（ovo / Freyaaa）都算昵称。
    """
    k = (k or "").strip()
    if not k:
        return False
    if re.search(r"[\u4e00-\u9fa5]", k):
        return True
    if not re.fullmatch(r"[A-Za-z0-9_.\-]{2,30}", k):
        return True
    if re.fullmatch(r"[A-Za-z]+", k):
        return True                       # 纯字母：昵称，不是号
    return False


def _sync_identity(author, api=None):
    """补全拿到真抖音号后，把「昵称当主键」归位成抖音号（返回最终 key）。

    **只认接口返回的 unique_id**（`api["dy_id"]`），不认库里那一列 ——
    profiles.dy_id 历史上有文件名带进来的数字（多半是 uid），拿它当归位依据会把
    `bing798` 改成 `27149011`（2026-11-19 实测 5 个全是这种，接口真号就是 key 本身）。

    只在键本身是昵称时自动改；键已经是号形态（含数字）却跟接口的号不一致，
    那是「账号改号/抓错人」，必须人工确认（作者页改抖音号或粘主页链接），不在这里静默迁。
    """
    key = (author or "").strip()
    dyid = ((api or {}).get("dy_id") or "").strip()
    if not key or not dyid or not _idlike(dyid):
        return key
    if _norm_key(dyid) == _norm_key(key):
        return key
    if not _is_nick_key(key):
        return key
    prof = get_profile(key) or {}
    nick = (prof.get("nickname") or (api or {}).get("nickname") or "").strip()
    if nick and _norm_key(nick) != _norm_key(key) and not re.search(r"\d", key):
        return key                        # 昵称都对不上，又不像「号+昵称」粘连 → 可能抓错人
    rr = rekey_to_dy(key, dyid)
    if not rr.get("ok"):
        return key
    _KEY_ALIAS[key] = rr["author"]
    print("[rekey] %s -> %s（昵称当主键，补全后归位到抖音号）"
          % (key, rr["author"]), flush=True)
    return rr["author"]


def clean_search_kw(author):
    """挑搜索关键词：整体像抖音号就直接用，否则挑其中最长的那串数字"""
    a = (author or "").strip()
    a = re.sub(r"[\(（]\d+[\)）]\s*$", "", a).strip()
    if not a:
        return ""
    # Xyy021128 / 84107981395 / L_yx513 这种整体就是一个抖音号，别拆
    if re.fullmatch(r"[A-Za-z0-9_.\-]{3,30}", a):
        return a
    nums = re.findall(r"(?<!\d)\d{6,}(?!\d)", a)
    if nums:
        return max(nums, key=len)
    return a[:40]


def alt_search_kw(author):
    """数字搜不到时再退回昵称（注意下划线是抖音号的一部分，不能当分隔符）"""
    a = (author or "").strip()
    a = re.sub(r"[\(（]\d+[\)）]\s*$", "", a).strip()
    parts = [x for x in re.split(r"[\s·]+", a) if x and not re.fullmatch(r"\d{6,}", x)]
    return (" ".join(parts)[:40]) if parts else ""


# ---------------------------------------------------------------- 抖音抓取编排

DY_TASK = {}
_DY_RATES = {}       # aweme_id -> (时间戳, {"ok":…, "rates":[…]})，清晰度菜单按需拉
ENRICH = {}          # author -> running / done / error:xxx（后台补全主页资料）
_dy_lock = threading.Lock()


def _dy():
    import dyfetch
    return dyfetch


# ── 本地库「正开着哪个作者主页」在线登记（给油猴长按「投给」当主列表用）──
# 本地库作者页进门/换页立刻报一次，平时跟着 dyState 每 30 秒顺风车续一次（不额外轮询），
# 关标签用 keepalive fetch 注销；75 秒没续自动过期（标签崩了/断网也能自愈）。纯内存，不落库。
_PRESENCE = {}       # tab -> {author, nick, t}
_PRESENCE_TTL = 75.0
_PRESENCE_LOCK = threading.Lock()


def presence_touch(tab, author="", nick=""):
    tab = str(tab or "").strip()[:64]
    if not tab:
        return
    now = time.time()
    author = str(author or "").strip()
    with _PRESENCE_LOCK:
        for k in [k for k, v in _PRESENCE.items() if now - v["t"] > _PRESENCE_TTL]:
            _PRESENCE.pop(k, None)
        if author:
            _PRESENCE[tab] = {"author": author, "nick": str(nick or "").strip(), "t": now}
        else:
            _PRESENCE.pop(tab, None)


def presence_open():
    """本地库另外开着的作者主页（同号只留一个、按最近一次登记时间倒序）。"""
    now = time.time()
    with _PRESENCE_LOCK:
        for k in [k for k, v in _PRESENCE.items() if now - v["t"] > _PRESENCE_TTL]:
            _PRESENCE.pop(k, None)
        vals = sorted(_PRESENCE.values(), key=lambda v: -v["t"])
    out, seen = [], set()
    for v in vals:
        a = v["author"]
        k = a.lower()
        if k in seen:
            continue
        seen.add(k)
        out.append({"author": a, "nick": v.get("nick") or "", "src": "local", "t": v["t"]})
    return {"ok": True, "items": out}


def dy_state():
    try:
        st = _dy().session_state()
    except Exception as e:
        st = {"chrome_ok": False, "logged_in": False, "note": str(e)[:200]}
    try:
        st["rate"] = _dy().rate_info()
    except Exception:
        st["rate"] = {}
    return st


def dy_rates(aid, fresh=False):
    """作品的清晰度列表（「智能 / 1080P / 720P / 540P」）。

    列表接口没有 bit_rate，只能按需打一次 aweme/detail，所以这里按 aweme_id 缓存
    一小时：同一条作品反复点菜单不会反复打抖音。直链一样走 /dyvid 转发（要 Referer）。

    `fresh=True` 时不看缓存 —— 点赞/收藏里的直链会过期（CDN 带 x-expires，几小时就 403），
    播放器报错时要的是**新签的一条**，不能把缓存里的旧链接再给它。
    """
    aid = (aid or "").strip()
    hit = None if fresh else _DY_RATES.get(aid)
    if hit and time.time() - hit[0] < 3600:
        return hit[1]
    try:
        rates, err = _dy().api_rates(aid)
    except Exception as e:
        return {"ok": False, "error": str(e)[:160], "rates": []}
    if err:
        return {"ok": False, "error": err, "rates": []}
    for r in rates:
        u = (r.get("url") or "").strip()
        r["url"] = ("/dyvid?u=" + quote(u, safe="")) if u.startswith("http") else ""
    out = {"ok": True, "id": aid, "rates": rates}
    _DY_RATES[aid] = (time.time(), out)
    return out


def _dy_proxy(u, kind="vid"):
    """抖音 CDN 地址 → 本地代理地址（图床/视频都校验 Referer，必须经本地转发）。"""
    s = (u or "").strip()
    if not s.startswith("http"):
        return ""
    return ("/dyvid?u=" if kind == "vid" else "/dyimg?u=") + quote(s, safe="")


def _mark_resync(aid, data):
    """把抖音刚签出来的播放地址/统计**写回**点赞、收藏里 dy_<id> 的快照。

    为什么必须写库：以前只在播放器内存里换地址 → 下次点开还是那条过期链接 → 又 502 →
    又去请求一次抖音详情。写回之后同一条作品只会在真过期时刷一次，不用每次播放都刷。
    """
    key = "dy_" + str(aid)
    n = 0
    conn = connect()
    try:
        for tb in ("liked", "fav"):
            row = conn.execute("SELECT info FROM %s WHERE id=?" % tb, (key,)).fetchone()
            if not row:
                continue
            try:
                info = json.loads(row["info"] or "{}") or {}
            except Exception:                                  # noqa: BLE001
                info = {}
            if not isinstance(info, dict):
                info = {}
            for k, v in data.items():
                if v is None or v == "" or v == [] or v == {}:
                    continue
                info[k] = v
            conn.execute("UPDATE %s SET info=? WHERE id=?" % tb,
                         (json.dumps(info, ensure_ascii=False), key))
            n += 1
        conn.commit()
    finally:
        conn.close()
    return n


def dy_resync(aid):
    """直链过期（本地代理 502）→ 重新向抖音要一条，并写回快照。

    详情接口一次就把视频直链（各清晰度）、图文每一项、音乐、点赞数、线上点赞状态全带回来，
    所以这里一条请求解决「能接着播」和「列表数字变 0」两件事。
    """
    aid = str(aid or "").strip()
    if not aid.isdigit():
        return {"ok": False, "error": "作品 id 不对"}
    try:
        det = _dy().api_detail(aid, fresh=True)   # 重取直链/资料，不吃 60 秒缓存
    except Exception as e:                                 # noqa: BLE001
        return {"ok": False, "error": str(e)[:160]}
    if det.get("err"):
        return {"ok": False, "error": det["err"]}
    rates = det.get("rates") or []
    src = _dy_proxy((rates[0] or {}).get("url") if rates else "", "vid")
    imgs = []
    for x in (det.get("imgs") or []):
        isv = x.get("kind") == "video"
        u = _dy_proxy(x.get("src"), "vid" if isv else "img")
        if not u:
            continue
        imgs.append({"url": u, "video": isv, "dur": x.get("dur") or 0,
                     "cover": _dy_proxy(x.get("cover"), "img")})
    mus = det.get("music") or {}
    data = {
        "src": src, "imgs": imgs, "music": _dy_proxy(mus.get("url")),
        "music_title": mus.get("title") or "",
        "digg": det.get("digg") or 0,
        "digged": 1 if det.get("digged") else 0,
        "cover": _dy_proxy(det.get("cover"), "img"),
        "at": det.get("at") or 0,
    }
    n = _mark_resync(aid, data)
    _DY_RATES.pop(aid, None)           # 缓存里是旧的，作废
    out = {"ok": True, "id": aid, "updated": n,
           "rates": [dict(r, url=_dy_proxy(r.get("url"), "vid")) for r in rates]}
    out.update(data)
    return out


def dy_posts(author, cursor=0):
    """作者页「抖音作品」标签：直接拉抖音上的真实作品列表（本地库里没有的那些也能看）"""
    row = get_profile(author) or {}
    sec = (row.get("sec_uid") or "").strip()
    if not sec:
        return {"ok": False, "error": "没有 sec_uid，先点「补全资料」", "items": []}
    try:
        items, nxt, more, err = _dy().api_posts(sec, cursor)
    except Exception as e:
        return {"ok": False, "error": str(e)[:160], "items": []}
    if err:
        return {"ok": False, "error": err, "items": [], "sec_uid": sec}
    # 封面走本地代理：抖音图床校验 Referer，<img> 直连会有一半是空白。
    # 视频直链、图文里的每张图也一样：带上 Referer 由本地代取，站内就能直接播/翻图。
    for it in items:
        c = (it.get("cover") or "").strip()
        it["raw_cover"] = c          # 原图床地址（点赞/收藏存快照用，展示走代理）
        if c.startswith("http"):
            it["cover"] = "/dyimg?u=" + quote(c, safe="")
        s1 = (it.get("src") or "").strip()
        it["src"] = ("/dyvid?u=" + quote(s1, safe="")) if s1.startswith("http") else ""
        # 图文里每一项可能是图片、也可能是夹在中间的视频片段，分开走两个代理
        ims = []
        for x in (it.get("imgs") or []):
            if not isinstance(x, dict):
                continue
            xs = (x.get("src") or "").strip()
            if not xs.startswith("http"):
                continue
            isvid = x.get("kind") == "video"
            x["src"] = ("/dyvid?u=" if isvid else "/dyimg?u=") + quote(xs, safe="")
            c2 = (x.get("cover") or "").strip()
            x["cover"] = ("/dyimg?u=" + quote(c2, safe="")) if c2.startswith("http") \
                else (x["src"] if not isvid else "")
            ims.append(x)
        it["imgs"] = ims
        # 音乐同样要本地转发：抖音音频 CDN 也认 Referer，直连 <audio> 会 403
        m1 = (it.get("music") or "").strip()
        it["music"] = ("/dyvid?u=" + quote(m1, safe="")) if m1.startswith("http") else ""
    # 个人状态：点赞以抖音线上为准（user_digged 随作品列表免费返回，不用额外请求），
    # 接口没给时才退回本地标记；收藏线上没有可靠字段，只能继续用本地标记（dy_<作品id>）
    keys = ["dy_" + str(it.get("id") or "") for it in items]
    liked_ids, fav_ids = set(), set()
    if keys:
        conn = connect()
        try:
            q = ",".join("?" * len(keys))
            liked_ids = {r[0] for r in conn.execute(
                "SELECT id FROM liked WHERE id IN (%s)" % q, keys).fetchall()}
            fav_ids = {r[0] for r in conn.execute(
                "SELECT id FROM fav WHERE id IN (%s)" % q, keys).fetchall()}
        finally:
            conn.close()
    for it in items:
        k = "dy_" + str(it.get("id") or "")
        dig = it.get("digged")
        if dig is None:
            dig = it.get("user_digged")
            it["digged"] = dig
        it["liked_local"] = k in liked_ids
        it["liked"] = bool(dig) if dig is not None else it["liked_local"]
        it["faved"] = k in fav_ids
        # 「已归档」标记：作者页「抖音作品」也按作品 id 跟归档目录判重。
        # 以前只有点赞/收藏列表带这个字段（q_items 那边），作者页线上作品一律显示
        # 「归档」，本地明明已经归档过也匹配不上，再点还会被后端拒一次。
        it["archived"] = bool(arch_has_id(str(it.get("id") or "")))
        # 老前端/老快照用 at 表示发布时间，接口给的是 create_time，补一份别名
        if not it.get("at"):
            it["at"] = it.get("create_time") or 0
    return {"ok": True, "items": items, "cursor": nxt, "has_more": more,
            "works": row.get("works") or 0, "sec_uid": sec,
            "nickname": row.get("nickname") or "", "author": author}


# ---------------------------------------------------------------- 作品下载归档
# 模仿油猴脚本，但按本项目统一的归档规则落盘：
#   下载根目录\抖音号\日期_作品ID_标题_清晰度.mp4（图文为 _图N.jpg / _段N.mp4 / _bgm.mp3）
# 文件名刻意让扫描器认得：作品 ID 段右起第一个匹配，日期段（DATE_RE）不当作者 ——
# 这样把下载根目录加进数据源后，整批文件能自动归到正确的作者名下。
# 图文/多视频作品的「素材逐个落盘 + 可选合成」由同目录的 merger.py 直接完成
# （原独立项目 dymerge 已合并进本项目，不再需要单独启动）。
# 合成走 ffmpeg（config.json 的 ffmpeg / ffprobe 可指定路径，留空 = PATH 里的 ffmpeg）。

DL_ROOT_DEFAULT = str(BASE / "downloads")
DL_QUALITIES = ("max", "1080P", "720P", "540P")
DL_TASKS = {}                                  # tid -> 任务状态
_dl_seq = [0]
_dl_lock = threading.Lock()
# 2026-12-05：下载从「每来一个请求就起一条线程」改成真队列。
# 单作品下载串行（并发 1）：多标签页同时存作品时不能一起打 CDN / 详情接口。
_DL_PENDING = []                               # 排队中的 tid（先进先出）
_DL_RUNNING = 0
_DL_BODIES = {}                                # tid -> 原始请求体，不塞进状态（避免被 GET 序列化）
_DL_MAX = 1


class DownloadCancelled(Exception):
    """用户在队列里点了取消，或任务在排队时就被撤销。"""

# 「刚下过」登记（进程级，TTL 1 小时）：入库扫描是**异步**的（_dl_run 的 finally 里
# 起 do_scan 线程），同一作品在扫描落库之前再点一次，arch_index()、content_dup()
# 都还看不到它 → 白下第二份。2026-11-19 实测：188215518 目录下 1mg5k2vdaujzc
# 落了两份（`…·507` / `…·508`，字节完全一致），就是扫描还没跑完时又点了一次。
# 这里记一笔不依赖数据库的短期账，判重时最先查它。
_DL_DONE = {}                                  # aweme form -> {"t": ts, "info": {...}}
_DL_DONE_TTL = 3600


def _dl_done_put(aid, info):
    now = time.time()
    for k in [k for k, v in _DL_DONE.items() if now - v.get("t", 0) > _DL_DONE_TTL]:
        _DL_DONE.pop(k, None)
    for form in _aweme_forms(aid):
        _DL_DONE[form] = {"t": now, "info": dict(info or {})}


def _dl_done_hit(aid):
    """这个作品刚下过（且扫描可能还没落库）？命中返回那笔登记里的 info

    登记里的文件已经不在了（用户删号 / 清空资源后马上重下）不算数 ——
    否则会被当成「刚下过」挡回去，一小时内都下不了（2026-12-25 戴茜 76319111544）。
    """
    for form in _aweme_forms(aid):
        v = _DL_DONE.get(form)
        if v and time.time() - v.get("t", 0) <= _DL_DONE_TTL:
            info = v.get("info") or {}
            p = str(info.get("path") or "").strip()
            if p and not os.path.exists(p):
                _DL_DONE.pop(form, None)
                continue
            return info
    return None


def _dl_disk_hit(outdir, aid):
    """目标目录里已有这部作品的文件？按文件名里的作品 id/短码认，**不看库**。

    这是最后一道闸门：库没扫到、进程重启过（_DL_DONE 丢）、甚至文件是别的工具
    放进来的，只要目标目录里已经躺着同一个作品，就不该再下一份。
    """
    codes = [c for c in _aweme_forms(aid) if c]
    if not codes:
        return ""
    try:
        names = os.listdir(outdir)
    except OSError:
        return ""
    for n in names:
        low = n.lower()
        for c in codes:
            if c.lower() in low:
                return os.path.join(outdir, n)
    return ""
_MERGE_LOCK = threading.Lock()                 # ffmpeg 合成同一时间只跑一个


def _soft_rmtree(path):
    """删临时目录：任何异常都不外抛（连 BaseException 也吞掉）。

    2026-12-29 事故：合成临时目录清理时被外部安全钩子拦下（直接抛 SystemExit），
    把下载工作线程整根打断 —— 任务永远停在 running、油猴轮询一直转圈、队列全堵。
    清理失败最多留一个临时目录在 data/tmp，绝不能影响任务收尾。"""
    if not path:
        return
    try:
        shutil.rmtree(path, ignore_errors=True)
    except BaseException:                                  # noqa: BLE001
        pass

import ffmpeg_tools as FT                      # ffmpeg / ffprobe 调用封装（merger 也用它）
import merger                                  # 同目录：dymerge 合并进来的合成核心


def _dl_safe(s, cap=60):
    """路径段（文件夹名）清洗：只替换 Windows 不支持的字符→空格，点号原样保留
    （kk6.25 这种抖音号做文件夹名完全合法）。"""
    s = re.sub(r'[\\/:*?"<>|\x00-\x1f\x7f]', " ", s or "")
    s = re.sub(r"\s+", " ", s).strip(" .")
    return s[:cap] or ""


def _dy_wrap(s):
    """抖音号的**落盘形态**（目录名 / 文件名首段）：含特殊符号一律 `[]` 包壳。

    两种必须包的：
      ① 尾点 —— Windows 会**静默截掉**（建目录 `ZiXin221.` 实际落成 `ZiXin221`），
         不包就等于把号改错了（2026-11-18）；
      ② 号里带 `_` `.` `-` 或空格 —— 文件名模板本身用 `_` 分隔（`{号}_{昵称}_…`），
         解析器会把 `Liuuu_6` 拆成「号 Liuuu + 尾巴 6」，或把下划线还原成点
         变成 `Liuuu.6`，结果作品挂到昵称名下、按抖音号进作者页看不到
         （2026-11-19 Liuuu_6 事故）。包壳后一眼可知「壳内整串就是号」。

    **只影响落盘**：库里的 key 由 `_dl_key` 生成，不包壳（身份就是号本身）。

    多号目录（空格分隔）逐段包壳：`L_yx513 94638547531` → `[L_yx513][94638547531]`。
    整串包一个壳会变成 `[L_yx513 94638547531]`，壳内含空格 → `_dy_unwrap` 不认，
    解析时会被当成「一个含空格的号」，反而把两个号都弄丢（2026-11-19 用户定的形态）。
    """
    s = (s or "").strip()
    if not s or (s.startswith("[") and s.endswith("]")):
        return s
    if " " in s:
        segs = [x for x in s.split(" ") if x]
        if len(segs) > 1:
            return "".join(x if (x.startswith("[") and x.endswith("]")) else "[" + x + "]"
                           for x in segs)
    if s.endswith(".") or re.search(r"[_.\-\s]", s):
        return "[" + s + "]"
    return s


def _dy_unwrap(s):
    """剥掉 _dy_wrap 的壳（`[ZiXin221.]` / `[Liuuu_6]` → 原号）。非壳原样返回。

    **多号壳 `[A][B]` 取第一个**（一个作品只归一个号，其余是并列号）。
    只剥「壳内看着就是抖音号」的：不含中文/空白、长度 ≤40、字符集是
    `A-Za-z0-9_.-`。所以元数据块 `[202405300001·1801]`（含 `·`）、
    话题 `[#xxx]`、文案里方括号引用都不会被误剥。"""
    s = (s or "").strip()
    segs = re.findall(r"\[([^\[\]]+)\]", s)
    if len(segs) > 1 and "".join("[" + x + "]" for x in segs) == s:
        s = "[" + segs[0].strip() + "]"
    if len(s) >= 3 and s.startswith("[") and s.endswith("]"):
        inner = s[1:-1].strip()
        if (inner and len(inner) <= 40
                and not re.search(r"[\u4e00-\u9fa5\s\[\]]", inner)
                and re.match(r"^[A-Za-z0-9_.\-]+$", inner)):
            return inner
    return s


def _dl_key(s, cap=60):
    """数据库 key 清洗：同 _dl_norm 但**不裁尾点** —— key 是库里的身份，
    Windows 落盘限制跟它无关（`ZiXin221.` 的点属于号本身）；落盘时才由
    _dy_wrap 包壳保留。"""
    s = re.sub(r'[\\/:*?"<>|\x00-\x1f\x7f]', " ", s or "")
    s = re.sub(r"\s+", " ", s).strip()
    return s[:cap] or ""


_B36 = "0123456789abcdefghijklmnopqrstuvwxyz"


def _b36(n):
    """19 位作品 id → 36 进制短码（油猴 toShortId：7703965607830110886 → 1mjwk5iibo2hx）"""
    try:
        n = int(str(n))
    except Exception:
        return ""
    if n <= 0:
        return ""
    out = ""
    while n:
        out = _B36[n % 36] + out
        n //= 36
    return out


def _dl_norm(s, cap=64):
    """文件名清洗：点号原样保留（kk6.25 落盘就是 kk6.25），只把 Windows 文件名
    不支持的字符（\\ / : * ? " < > | 及控制符）替换成空格；去首尾空白/点、
    连续空白合一、限长。老文件里被油猴换成 _ 的 ID（kk6_25）由 parse_media 的
    点号拼回逻辑兜底。"""
    s = re.sub(r'[\\/:*?"<>|\x00-\x1f\x7f]', " ", s or "")
    s = s.strip()
    s = re.sub(r"^[.\s]+", "", s)
    s = re.sub(r"[.\s]+$", "", s)
    s = re.sub(r"\s{2,}", " ", s)
    return s[:cap] or ""


def _dl_cnt(n):
    """点赞数缩写：661 → 661、12345 → 1.2w、100000 → 10w（文件名里够用就行）"""
    try:
        n = int(n or 0)
    except Exception:                                      # noqa: BLE001
        return ""
    if n <= 0:
        return ""
    if n < 10000:
        return str(n)
    s = ("%.1f" % (n / 10000.0)).rstrip("0").rstrip(".")
    return s + "w"


# ───────────── 归档判重（「已归档」）─────────────
# 判据是**作品 id**，不是文件名：同一部作品换个文件名（空格/下划线、话题顺序、
# 重新下载一次、油猴和本地归档各存一份）就不该再落一份。
# 2026-11-17 磁盘上那对 md5 完全相同、只差一个空格的重复文件，就是这么来的。
_ARCH_CACHE = {"key": "", "ts": 0.0, "ids": set()}


def _arch_root():
    """归档目录 = 下载根目录（配置面板「归档目录」那一项）"""
    return (load_cfg().get("download_root") or "").strip()


def _same_path(a, b):
    try:
        return bool(a) and bool(b) and \
            os.path.normcase(os.path.abspath(a)) == os.path.normcase(os.path.abspath(b))
    except Exception:                                      # noqa: BLE001
        return False


def _under_root(path, root):
    """path 是否就在 root 目录里面（含子目录；大小写不敏感，\\ 和 / 都认）"""
    try:
        p = os.path.normcase(os.path.abspath(path or ""))
        r = os.path.normcase(os.path.abspath(root or "")).rstrip("\\/")
        if not r or not p:
            return False
        return p == r or p.startswith(r + os.sep)
    except Exception:                                      # noqa: BLE001
        return False


def _aweme_forms(aw):
    """作品 id 的两种写法一起返回（短码 / 19 位数字），比对时不用关心是哪一种"""
    aw = (aw or "").strip().lower()
    out = set()
    if not aw:
        return out
    out.add(aw)
    try:
        if aw.isdigit():
            b = _b36(aw)
            if b:
                out.add(b)
        elif AWEME_ALNUM.match(aw):
            out.add(str(int(aw, 36)))
    except Exception:                                      # noqa: BLE001
        pass
    return out


def _all_roots():
    """全部数据源目录（判重范围：dyo/dy4/dyn 里已有的作品都不该重复下载）"""
    out, seen = [], set()
    for r in (load_cfg().get("roots") or []):
        p = (r.get("path") or "").strip()
        if not p:
            continue
        k = os.path.normcase(os.path.abspath(p)).rstrip("\\/")
        if k not in seen:
            seen.add(k)
            out.append(p)
    dr = _arch_root()
    if dr:
        k = os.path.normcase(os.path.abspath(dr)).rstrip("\\/")
        if k not in seen:
            out.append(dr)
    return out


def arch_index(force=False):
    """**所有数据源**里已有作品的 id 集合（短码 + 数字两种写法都塞进去）。缓存 30 秒。

    2026-11-18 用户要求：判重范围扩到全部数据源 —— 只收 download_root（dyn）时，
    对 dyo / dy4 里已有的作品点「归档」会重新下一份，白占磁盘。
    """
    roots = _all_roots()
    pres = [os.path.normcase(os.path.abspath(r)).rstrip("\\/") + os.sep for r in roots]
    key = "|".join(pres)
    now = time.time()
    if not force and _ARCH_CACHE["key"] == key and now - _ARCH_CACHE["ts"] < 30:
        return _ARCH_CACHE["ids"]
    ids = set()
    if pres:
        try:
            conn = connect()
            # 用 aweme<>'' 而不是 COALESCE(...)：NULL 同样不满足，但前者能走
            # idx_videos_aweme（2026-12-05）
            for r in conn.execute("SELECT aweme, path FROM videos "
                                  "WHERE aweme<>''"):
                p = os.path.normcase(os.path.abspath(r["path"] or "")) if r["path"] else ""
                if p and any(p.startswith(pre) for pre in pres):
                    ids |= _aweme_forms(r["aweme"])
            conn.close()
        except Exception:                                  # noqa: BLE001
            pass
    _ARCH_CACHE.update({"key": key, "ts": now, "ids": ids})
    return ids


def arch_touch():
    """归档目录里刚多了 / 少了文件 → 让缓存立刻失效"""
    _ARCH_CACHE["ts"] = 0.0


# ---------------------------------------------------------------- 内容级判重
# 为什么要有：作品 id 判重拦不住「同一份视频换个作品 id」（搬运 / 重复发布），
# 也拦不住老数据（文件名里本来就没有 id）。旧 Java 方案的 MD5 表可以直接迁过来复用。
# 代价控制：先按**字节大小**分桶（差 1 字节都不可能是同一份），桶内才算哈希；
# ≤64MB 算全文件 MD5（小视频常态，几毫秒）；更大的取「大小 + 首尾各 1MB」，不读整个文件。
HASH_FULL_MAX = 64 * 1024 * 1024
HASH_PART = 1024 * 1024
_CHASH_READY = {"done": False}


def _ensure_chash(conn):
    if _CHASH_READY["done"]:
        return
    conn.execute("""CREATE TABLE IF NOT EXISTS chash(
        path TEXT NOT NULL,
        md5  TEXT NOT NULL,
        size INTEGER NOT NULL DEFAULT 0,
        kind TEXT NOT NULL DEFAULT 'full',
        ts   REAL NOT NULL DEFAULT 0,
        PRIMARY KEY(path, md5))""")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_chash_md5 ON chash(md5)")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_chash_size ON chash(size)")
    conn.commit()
    _CHASH_READY["done"] = True


def file_hash(path, size=None):
    """返回 (hash, kind)。小文件 = 全文件 MD5；大文件 = 'p:' + 首尾 1MB 的摘要"""
    if size is None:
        size = os.path.getsize(path)
    h = hashlib.md5()
    if size <= HASH_FULL_MAX:
        with open(path, "rb") as f:
            for chunk in iter(lambda: f.read(1 << 20), b""):
                h.update(chunk)
        return h.hexdigest(), "full"
    with open(path, "rb") as f:
        h.update(f.read(HASH_PART))
        if size > HASH_PART * 2:
            f.seek(size - HASH_PART)
            h.update(f.read(HASH_PART))
    return "p:" + h.hexdigest(), "part"


def chash_add(path, md5=None, kind=None, size=None, conn=None):
    """把某个文件的哈希记进 chash（下载完、惰性算过一次之后都调）"""
    own = conn is None
    try:
        if size is None:
            size = os.path.getsize(path)
        if md5 is None:
            md5, kind = file_hash(path, size)
        if own:
            conn = connect()
        _ensure_chash(conn)
        conn.execute("INSERT OR REPLACE INTO chash(path, md5, size, kind, ts) "
                     "VALUES(?,?,?,?,?)", (path, md5, size, kind or "full", time.time()))
        conn.commit()
        if own:
            conn.close()
    except Exception:                                      # noqa: BLE001
        if own:
            try:
                conn.close()
            except Exception:                              # noqa: BLE001
                pass


class DupError(RuntimeError):
    """「库里已经有了」—— 不是故障。前端按提示气泡（toast）显示，不要当红叉报错。

    info = {kind: 'id'|'content', author, name, path}
    """

    def __init__(self, msg, info=None):
        super().__init__(msg)
        self.info = info or {}


# 一次下载最多给多少个「同大小但没按当前算法算过哈希」的候选补算哈希。
# 理论上该把同尺寸候选全算完；封顶只是防病态情况（几百个同尺寸大文件）拖死下载。
# 实测本库同尺寸最多 3 个，永远碰不到这个上限；真碰到会打日志说还剩几个。
LAZY_HASH_MAX_N = 64
LAZY_HASH_MAX_BYTES = 512 * 1024 * 1024


def content_dup(path, conn=None):
    """这个（刚下好的）文件在库里是否已有同内容？命中返回 videos 行 dict，否则 None。

    顺序（用户定的口径，别倒过来）：
    ① 先按**字节大小**查全库候选 —— 大小唯一就说明是新视频，**连哈希都不算**，
       直接返回（大文件一个字节都不用读）；
    ② 真有同尺寸候选才算自己的哈希，再逐个候选比：已算过的直接比，没算过的补算入库再比。
    补算只发生在「同尺寸」这个桶里，永不全库预扫（要铺满用
    `_tools/find_content_dups.py --hash-missing`）。
    """
    try:
        size = os.path.getsize(path)
    except OSError:
        return None
    if not size:
        return None
    own = conn is None
    if own:
        conn = connect()
    try:
        _ensure_chash(conn)
        cands = conn.execute(
            "SELECT id, path, name, author, aweme FROM videos "
            "WHERE size=? AND COALESCE(missing,0)=0 LIMIT 200", (size,)).fetchall()
        if not cands:
            return None                  # 大小唯一 → 肯定是新视频，不读盘
        # 有候选才值得算自己的哈希（它是比对基准）
        try:
            md5, kind = file_hash(path, size)
        except Exception:                                  # noqa: BLE001
            return None
        seen = set()
        # ① 直接命中已缓存的哈希（老 Java 方案的 MD5 迁过来的也算）
        for r in conn.execute("SELECT path FROM chash WHERE size=? AND md5=? LIMIT 8",
                              (size, md5)).fetchall():
            p2 = r["path"] or ""
            if not p2 or p2 in seen or _same_path(p2, path):
                continue
            seen.add(p2)
            if not os.path.exists(p2):
                conn.execute("DELETE FROM chash WHERE path=?", (p2,))
                continue
            row = conn.execute("SELECT id, path, name, author, aweme FROM videos "
                               "WHERE path=? LIMIT 1", (p2,)).fetchone()
            conn.commit()
            return dict(row) if row else {"id": "", "path": p2,
                                          "name": os.path.basename(p2),
                                          "author": "", "aweme": ""}
        # ② 缓存里没有：逐个候选比，没按**同一算法**算过的就地补算
        # 一次把这批候选的缓存哈希全捞出来（别逐行查库）
        cached = {}
        paths = [c["path"] for c in cands if c["path"]]
        for i in range(0, len(paths), 100):
            chunk = paths[i:i + 100]
            for r in conn.execute(
                    "SELECT path, md5, kind FROM chash WHERE path IN (%s)"
                    % ",".join("?" * len(chunk)), chunk).fetchall():
                cached.setdefault(r["path"], []).append((r["md5"], r["kind"] or ""))
        max_n = max(1, min(LAZY_HASH_MAX_N, LAZY_HASH_MAX_BYTES // size))
        did = 0
        left = 0
        for row in cands:
            p2 = row["path"] or ""
            if not p2 or p2 in seen or _same_path(p2, path) or not os.path.exists(p2):
                continue
            seen.add(p2)
            got = cached.get(p2) or []
            # 缓存里已经有同内容（不同算法算出来的串不可能相等：'p:' 前缀）
            if any(h == md5 for h, _k in got):
                return dict(row)
            # 同算法算过、对不上 → 肯定不是同一份，别再读盘
            if any(k == kind for _h, k in got):
                continue
            if did >= max_n:
                left += 1                    # 病态情况：剩下的留给下一次下载接着算
                continue
            try:
                if os.path.getsize(p2) != size:
                    continue
                h2, k2 = file_hash(p2, size)
            except OSError:
                continue
            did += 1
            chash_add(p2, h2, k2, size, conn=conn)
            if h2 == md5:
                return dict(row)
        if did:
            print("[dup] 惰性补算 %d 个同大小文件哈希（size=%d）" % (did, size), flush=True)
        if left:
            print("[dup] 同尺寸候选还有 %d 个没补算（本次封顶 %d 个），下次下载继续"
                  % (left, max_n), flush=True)
        # 自己的哈希既然算过了就记下（下次同尺寸再遇到直接比，不再读这份）
        chash_add(path, md5, kind, size, conn=conn)
        return None
    finally:
        if own:
            conn.close()


def _row_alive(r):
    """库行指向的文件真的还在磁盘上？"""
    try:
        p = str((r["path"] if r is not None else "") or "")
        return bool(p) and os.path.isfile(p)
    except Exception:                                      # noqa: BLE001
        return False


def _alive_row_of_aweme(aid):
    """作品 id 在库里、且文件还在盘上的那一行；全是幽灵行就返回 {}。

    为什么不能只看库行：用户删号 / 清空资源后，行可能还没被扫描标成 missing=1
    （删目录到下次扫描之间，或删完马上重下）。老逻辑拿这行当「已归档 / 已在库」，
    重下就被挡成「这个作品已在库里」（2026-12-25 戴茜 76319111544）。
    """
    forms = sorted(_aweme_forms(aid))
    if not forms:
        return {}
    conn = connect()
    try:
        ph = ",".join("?" * len(forms))
        for r in conn.execute(
                "SELECT id, author, name, path, aweme FROM videos "
                "WHERE aweme IN (%s) ORDER BY COALESCE(missing,0) ASC, id DESC" % ph,
                forms):
            if _row_alive(r):
                return dict(r)
    except Exception:                                      # noqa: BLE001
        return {}
    finally:
        conn.close()
    return {}


def arch_has_id(aid):
    """作品 id 算「已归档 / 已在库里」吗？先过 arch_index 快筛，命中再验文件还在。

    判重 / 「已归档」标记 / 油猴「✓ 已存本地库」共用这一道，口径一致：
    幽灵行（文件已删但还没扫描清理）不算。
    """
    forms = _aweme_forms(aid)
    if not forms or not (forms & arch_index()):
        return {}
    return _alive_row_of_aweme(aid)


def _dup_row_of_aweme(aid):
    """作品 id 判重命中时，捞一行（文件真的还在的）出来给前端提示用"""
    return _alive_row_of_aweme(aid)


def dy_has(aid):
    """这条抖音作品在不在本地库？（油猴按钮「✓ 已存本地库」用，2026-11-24）

    判重口径跟下载完全一致，三处都看，**只查本地、不碰线上、不写库**：
    ① 进程内「刚下过」登记（刚下完、扫描线程还没把它写进库）
    ② 库索引 arch_index（全部数据源，作品 id 的短码/数字两种写法都比）
    命中就把作者/文件名/路径带回去，给按钮的悬停提示用。
    """
    aid = (aid or "").strip().lower()
    # 数字 id 和短码都收：库里老作品的 aweme 常是短码，_aweme_forms 会互转
    if not (aid.isdigit() or AWEME_ALNUM.match(aid)):
        return {"ok": False, "error": "缺少作品 id"}
    hit = _dl_done_hit(aid)
    if hit:
        return {"ok": True, "in": True, "how": "recent",
                "author": hit.get("author") or "",
                "name": hit.get("name") or "",
                "path": hit.get("path") or ""}
    if _aweme_forms(aid) & arch_index():
        r = _alive_row_of_aweme(aid)
        if r:                      # 行在、文件还在 → 真在库里；幽灵行当没有
            return {"ok": True, "in": True, "how": "db",
                    "vid": r.get("id") or 0,
                    "author": r.get("author") or "",
                    "name": r.get("name") or "",
                    "path": r.get("path") or ""}
    return {"ok": True, "in": False}


def _is_archived(path, aweme, root_name=""):
    """这条作品算不算「已归档」：文件本身在归档目录里，或同一作品已有一份在里面"""
    root = _arch_root()
    if root and path and _under_root(path, root):
        return True
    if root_name and _same_path_name(root_name, root):
        return True
    return bool(arch_has_id(aweme))


def _same_path_name(root_name, root):
    """扫描入库时 root 列存的是目录名（dyn），拿它跟归档目录的 basename 比"""
    try:
        return bool(root_name) and bool(root) and \
            root_name.strip().lower() == os.path.basename(root.rstrip("\\/")).strip().lower()
    except Exception:                                      # noqa: BLE001
        return False


def _dl_meta_block(det):
    """文件名尾部元数据块：`[202611151128·669]`。

    只放两样东西：发布时间（本地时区、12 位）+ 点赞数（0/缺失就不写这个段）。
    整块方括号包住，`META_TAIL_RE` 能整块剥掉；这是**唯一**能活过库丢失的信息载体
    —— 数据库重建后重新扫盘，时间和赞数还在文件名里。

    没有发布时间就整块不写：块必须以 12 位时间打头（否则会被当成普通文案，
    而且 `[669]` 这种纯数字块还容易和标题里的 `[2026]` 混淆）。
    """
    try:
        at = int((det or {}).get("at") or 0)
    except Exception:                                      # noqa: BLE001
        at = 0
    if at <= 0:
        return ""
    try:
        segs = [time.strftime("%Y%m%d%H%M", time.localtime(at))]
    except Exception:                                      # noqa: BLE001
        return ""
    digg = _dl_cnt((det or {}).get("digg"))
    if digg:
        segs.append(digg)
    return "[" + "·".join(segs) + "]"


def _dl_block_of_name(name):
    """从已有文件名里把 `[时间·669]` 原样取回来（重新归档时别把元数据丢了）"""
    stem = os.path.splitext(name or "")[0]
    stem = _undup_stem(stem)
    m = META_TAIL_RE.search(stem)
    if not m:
        return ""
    # 老格式 `[202611151128·赞661]` 顺手归一到新格式（块里只有数字和 ·，不会误伤）
    return m.group(0).strip().replace("赞", "")


def _dl_block_time(blk):
    """元数据块里的发布时间 → 时间戳；没有就 0"""
    m = re.match(r"[\[［](\d{12})", blk or "")
    if not m:
        return 0
    try:
        return int(time.mktime(time.strptime(m.group(1), "%Y%m%d%H%M")))
    except Exception:                                      # noqa: BLE001
        return 0


def _dl_name_ym(aid, det, prof, name_key=""):
    """油猴命名模板：`${抖音号}_${nickname}_${short_id}_${tags}_${desc}[时间·赞N]`。

    第一段 = **抖音号**，且必须和归档目录名同源：调用方把 `folder` 当 `name_key` 传进来。
    🔴 2026-11-19 事故：这里原来自己算一遍（dy_id > 接口 unique_id > uid > short_id），
    而目录用的是 `prof.dy_id or key`（key 的兜底顺序里 short_id 在 uid 前面）。
    号没有自定义 unique_id 时，目录落成 short_id（1576319656）、文件名首段落成
    uid（101779845063）——同一个号两个数字，看着像毫不相干的人。
    现在只认 `name_key`（= 目录用的那个号），两边永远一致。
    short_id = 19 位作品 id 的 36 进制短码；tags = #话题 用 _ 连接；desc 去掉话题文本。
    空段直接跳过（不留连续下划线）。元数据块永远在最后：超长时先砍文案，不砍它。
    """
    au = det.get("author") or {}
    tags = det.get("tags") or []
    desc = det.get("desc") or ""
    for t in tags:
        desc = re.sub(r"#" + re.escape(t) + r"\s*", "", desc)
    first = (name_key or "").strip() or (prof or {}).get("dy_id") or au.get("dy_id") \
        or au.get("uid") or au.get("short_id") or ""
    parts = [
        _dl_norm(_dy_wrap(first), 40),
        _dl_norm(au.get("nickname") or "", 40) or "unknown",
        _b36(aid) or str(aid or ""),
        "_".join("#" + t for t in tags),
        _dl_norm(desc.strip(), 48),
    ]
    head = _dl_norm("_".join(x for x in parts if x), 130)
    blk = _dl_meta_block(det)
    if blk:
        # 给元数据块预留位置再截 head：短码在 head 里靠前，不会被切掉
        head = (head[:max(40, 148 - len(blk) - 1)].rstrip("_ ") + "_" + blk)
    return _dl_norm(head, 150)


def _dl_set_ctime(path, ts):
    """**已废弃**：用户明确要求「文件该咋样就咋样，都不准动」。

    以前这里会把文件「创建时间」改成作品发布时间。现在改成纯展示开关：
    库里 `videos.ntime` 记文件名里的发布时间，前端决定显示哪个时间。
    保留这个空壳只是为了老代码/老脚本调用时不炸（永远返回 False）。
    """
    return False


def _dl_name_time(name):
    """从一个文件名里读发布时间（秒），读不到返回 0。扫盘入库时写进 videos.ntime。

    注意：**只读不改**文件，也不依赖 mtime —— 老下载器存下来的文件 mtime 是下载时间，
    跟发布时间能差好几年。
    """
    try:
        return _dl_block_time(_dl_block_of_name(name))
    except Exception:                                      # noqa: BLE001
        return 0


def _dl_block_cnt(blk):
    """元数据块里的点赞数 → 整数；没有就 0。

    `669` → 669、`23.7w` → 237000。文件名里是缩写（只留一位小数），还原出来是**近似值**
    —— 精确值也没法从文件名反推，下载那一刻的接口原值本来就没落库。
    解析会跳过 12 位时间那一段，并从右往左找第一个像数字的段。
    """
    segs = re.split(r"[·・]", (blk or "").strip().strip("[［]］"))
    for s in reversed(segs):
        s = s.strip()
        if not s or re.fullmatch(r"\d{12}", s):
            continue
        m = re.fullmatch(r"(\d+(?:\.\d+)?)([wW万]?)", s)
        if not m:
            continue
        try:
            v = float(m.group(1))
        except Exception:                                  # noqa: BLE001
            return 0
        if m.group(2):
            v *= 10000
        return int(round(v))
    return 0


def _dl_name_cnt(name):
    """从文件名里读点赞数（下载那一刻的快照），读不到返回 0。

    扫盘入库时写进 videos.ndigg —— 文件名是唯一载体，库重建后重扫还能读回来。
    """
    try:
        return _dl_block_cnt(_dl_block_of_name(name))
    except Exception:                                      # noqa: BLE001
        return 0


def _dl_pick_rate(rates, want):
    """按配置挑清晰度：max 取第一条（接口已按面积从大到小排）；其它取同名档，
    没有同名就取短边最接近的档。"""
    if not rates:
        return None
    if not want or want == "max":
        return rates[0]
    for r in rates:
        if str(r.get("label")) == str(want):
            return r
    try:
        tw = int(str(want).rstrip("P"))
    except Exception:
        return rates[0]
    return min(rates, key=lambda r: abs(min(r.get("w") or 0, r.get("h") or 0) - tw))


def _dl_merge_job(det, base, imgs=None):
    """把 detail 里的图文素材拼成 dymerge /merge 的任务（合成节奏参数用实测默认值）

    imgs：只合成用户挑中的那几张（前端「选择要归档的图文素材」），None = 全部。
    """
    segs = []
    for x in (det.get("imgs") if imgs is None else imgs) or []:
        isvid = x.get("kind") == "video"
        segs.append({
            "url": x.get("src") or "",
            "type": "video" if isvid else "image",
            "dur": int(x.get("dur") or 0) or (3000 if isvid else 0),
            "cover": x.get("cover") or "",
            "w": int(x.get("w") or 0) or 720,
            "h": int(x.get("h") or 0) or 1280,
        })
    muc = det.get("music") or {}
    # 🔴 音乐时长单位是**秒**（抖音 music.duration 给 33），video.duration 才是毫秒。
    # 原来这里直接当毫秒用 → totalMs=33ms，merger 把音乐 atrim 成 33 毫秒再循环铺满，
    # 成品是一条几乎全静音的音轨（volumedetect -91dB，2026-11-17 图文合成踩到）。
    # 顺手兼容「已经是毫秒」的口径：小于 1000 当秒，否则按毫秒。
    mdur = int(muc.get("dur") or 0)
    if mdur and mdur < 1000:
        mdur *= 1000
    return {"name": base + "（合成）", "segments": segs,
            "music": muc.get("url") or "",
            "totalMs": mdur or 30000,
            "beginMs": 0, "volume": 100}


def _dl_merge_local(task, mjob, outdir, base):
    """进程内合成（原 dymerge 的活，已合并进本项目）：
    merger.synthesize 自己拉 segments/music，成品拷到归档目录 base（合成）.mp4。
    ffmpeg 路径取 config.json 的 ffmpeg / ffprobe（留空 = PATH）。"""
    cfg = load_cfg()
    ff = (cfg.get("ffmpeg") or "ffmpeg").strip() or "ffmpeg"
    fp = (cfg.get("ffprobe") or "").strip()
    mjob["name"] = base + "（合成）"
    with _MERGE_LOCK:
        out = merger.synthesize(mjob, ff, fp, "",
                                lambda *a: print("[merge]", *a, flush=True))
    nm = base + "（合成）.mp4"
    shutil.copy2(out, os.path.join(outdir, nm))
    try:
        _soft_rmtree(os.path.dirname(out))
    except BaseException:                                  # noqa: BLE001
        pass
    return nm


def _probe_wh(ff, path):
    """取第一路视频的宽高。ffprobe 不可用时从 `ffmpeg -i` 的 stderr 里抠。"""
    try:
        p = subprocess.run([ff, "-hide_banner", "-i", path],
                           stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=60,
                           creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        m = re.search(r"\b(\d{2,4})x(\d{2,4})\b",
                      (p.stderr or b"").decode("utf-8", "replace"))
        if m:
            w, h = int(m.group(1)), int(m.group(2))
            if 16 <= w <= 8192 and 16 <= h <= 8192:
                return w, h
    except Exception:                                      # noqa: BLE001
        pass
    return 1080, 1920


def _probe_has_audio(ff, path):
    """这个文件有没有音轨（老图文素材多半自带 aac，合成时必须保留）"""
    try:
        p = subprocess.run([ff, "-hide_banner", "-i", path],
                           stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=60,
                           creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        return "Audio:" in (p.stderr or b"").decode("utf-8", "replace")
    except Exception:                                      # noqa: BLE001
        return False


def _dl_concat_album(task, outdir, base, members):
    """**没有 bgm** 的图文：按原顺序硬切拼一条，**每段自己的声音原样保留**。

    这类作品（老图文/视频图文）音轨就在各段视频里，用静音轨盖上去等于把声音弄丢了
    （2026-11-18 实测：66/70 条带视频段的图文都没有 bgm，分段都是 aac 2ch）。
    图片段给 3s 静止 + 静音，视频段按真实时长。
    """
    cfg = load_cfg()
    ff = FT.clean_path((cfg.get("ffmpeg") or "ffmpeg").strip() or "ffmpeg")
    fp = FT.probe_of(ff, cfg.get("ffprobe") or "")
    items = []
    for k, fn in members:
        p = os.path.join(outdir, fn)
        if not os.path.isfile(p):
            raise RuntimeError("素材不见了：" + fn)
        if k == "video":
            dur = max(0.4, FT.duration(fp, ff, p))
            items.append({"p": p, "video": True, "dur": dur,
                          "audio": _probe_has_audio(ff, p)})
        else:
            items.append({"p": p, "video": False, "dur": 3.0, "audio": False})
    w, h = _probe_wh(ff, items[0]["p"])
    w, h = merger._fit(w, h)

    args = ["-y"]
    for it in items:
        if it["video"]:
            args += ["-i", it["p"]]
        else:
            args += ["-loop", "1", "-t", "%.3f" % it["dur"], "-i", it["p"]]
    chain, pairs = [], []
    for i, it in enumerate(items):
        d = "%.3f" % it["dur"]
        chain.append("[%d:v]scale=%d:%d:force_original_aspect_ratio=decrease,"
                     "pad=%d:%d:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30,"
                     "trim=0:%s,setpts=PTS-STARTPTS[v%d]"
                     % (i, w, h, w, h, d, i))
        if it["audio"]:
            chain.append("[%d:a]aresample=44100,aformat=sample_fmts=fltp:"
                         "channel_layouts=stereo,apad,atrim=0:%s,asetpts=PTS-STARTPTS[a%d]"
                         % (i, d, i))
        else:
            chain.append("anullsrc=r=44100:cl=stereo:d=%s,asetpts=PTS-STARTPTS[a%d]" % (d, i))
        pairs.append("[v%d][a%d]" % (i, i))
    chain.append("%sconcat=n=%d:v=1:a=1[v][a]" % ("".join(pairs), len(items)))
    out = os.path.join(outdir, base + "（合成）.mp4")
    args += ["-filter_complex", ";".join(chain),
             "-map", "[v]", "-map", "[a]",
             "-c:v", "libx264", "-preset", "veryfast", "-crf", "20",
             "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k",
             "-movflags", "+faststart", out]
    task["msg"] = "拼接图文（%d 段，保留原声）…" % len(items)
    print("[merge] 无 bgm 图文拼接 %d 段（%d×%d，保留分段原声）→ %s"
          % (len(items), w, h, base[:40]), flush=True)
    FT.run(ff, args, timeout=1800)
    return os.path.basename(out)


def _stream_sig(ff, fp, path):
    """视频段的编码指纹。全一致才能 concat 直接 copy（秒级完成）。
    返回 (vcodec,w,h,pix_fmt,fps,acodec,sr,ch)；探测不出返回 None（当不一致处理）。"""
    try:
        p = subprocess.run(
            [fp, "-v", "error", "-show_entries",
             "stream=codec_type,codec_name,width,height,pix_fmt,r_frame_rate,"
             "sample_rate,channels", "-of", "json", path],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=60,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        if p.returncode != 0:
            return None
        j = json.loads((p.stdout or b"").decode("utf-8", "replace") or "{}")
    except Exception:                                      # noqa: BLE001
        return None
    v = a = None
    for s in j.get("streams") or []:
        if s.get("codec_type") == "video" and v is None:
            v = s
        elif s.get("codec_type") == "audio" and a is None:
            a = s
    if not v:
        return None
    a = a or {}
    return (v.get("codec_name"), v.get("width"), v.get("height"), v.get("pix_fmt"),
            v.get("r_frame_rate"), a.get("codec_name"), a.get("sample_rate"),
            a.get("channels"))


def _dl_concat_videos(task, outdir, base, members, bgm=""):
    """混排图文（图 + 视频段）：**只把视频段拼成一条**，图片一个字节都不进 ffmpeg。

    为什么：图片合进去要给每张 `-loop 1` 逐帧编码（一张 3s 就是 90 帧 libx264），
    整轮还要再叠一次 xfade 全量重编码 —— 图越多越慢；视频段基本只是转封装。
    2026-11-20 用户口径：混排只合视频，图片照旧以原图落盘、由播放页轮播还原。

    有 bgm → 铺满 bgm（成品时长 = 视频段总时长）；没 bgm → 保留各段原声。
    参数一致就 concat 直接 copy；不一致（或 copy 失败）降级重编码。
    """
    vids = [fn for k, fn in members if k == "video"]
    if not vids:
        raise RuntimeError("这条作品没有视频段，不该走视频合成")
    cfg = load_cfg()
    ff = FT.clean_path((cfg.get("ffmpeg") or "ffmpeg").strip() or "ffmpeg")
    fp = FT.probe_of(ff, cfg.get("ffprobe") or "")
    paths = []
    for fn in vids:
        p = os.path.join(outdir, fn)
        if not os.path.isfile(p):
            raise RuntimeError("素材不见了：" + fn)
        paths.append(p)
    dur = sum(max(0.01, FT.duration(fp, ff, p)) for p in paths)
    out = os.path.join(outdir, base + "（合成）.mp4")
    bgm_file = os.path.join(outdir, bgm) if bgm else ""
    if bgm_file and not os.path.isfile(bgm_file):
        bgm_file = ""

    os.makedirs(merger.TMP_ROOT, exist_ok=True)
    d = tempfile.mkdtemp(prefix="vidcat-", dir=merger.TMP_ROOT)
    # 截断到视频段总长（bgm 是循环铺的，得有个终点）。探测失败就用 -shortest 跟随视频。
    tail = ["-t", "%.3f" % dur] if dur >= 0.2 else ["-shortest"]
    task["msg"] = "只合视频段（%d 段 %.1fs，图片不参与）…" % (len(paths), dur)
    print("[merge] 混排图文只合视频段：%d 段（图不参与）｜%.1fs｜bgm=%s → %s"
          % (len(paths), dur, "有" if bgm_file else "无", base[:40]), flush=True)
    try:
        # ---- 快速路径：参数一致 → concat 直接 copy，不重编码 ----
        # 只认 h264：hevc/av1 虽能塞进 mp4，但本地播放页的 <video> 不一定解得了。
        sigs = [_stream_sig(ff, fp, p) for p in paths]
        if sigs[0] and sigs[0][0] == "h264" and all(s and s == sigs[0] for s in sigs):
            lst = os.path.join(d, "vlist.txt")
            with open(lst, "w", encoding="utf-8") as f:
                for p in paths:
                    f.write("file '%s'\n" % p.replace("\\", "/").replace("'", "'\\''"))
            try:
                if bgm_file:
                    FT.run(ff, ["-y", "-f", "concat", "-safe", "0", "-i", lst,
                                "-stream_loop", "-1", "-i", bgm_file,
                                "-map", "0:v:0", "-map", "1:a:0",
                                "-c:v", "copy", "-c:a", "aac", "-b:a", "192k",
                                "-ar", "44100"] + tail +
                               ["-movflags", "+faststart", out], timeout=1800)
                else:
                    FT.run(ff, ["-y", "-f", "concat", "-safe", "0", "-i", lst,
                                "-c", "copy", "-movflags", "+faststart", out],
                           timeout=1800)
                print("[merge] 视频段直接拼接（copy，未重编码）→ %s.mp4" % base[:40],
                      flush=True)
                return os.path.basename(out)
            except Exception as e:                         # noqa: BLE001
                print("[merge] concat copy 失败，转重编码：%s" % str(e)[:160], flush=True)

        # ---- 兜底：重编码拼接（统一分辨率/帧率，仍然不含图片） ----
        w, h = merger._fit(*_probe_wh(ff, paths[0]))
        chain, pairs = [], []
        for i, p in enumerate(paths):
            dd = "%.3f" % max(0.05, FT.duration(fp, ff, p))
            chain.append("[%d:v]scale=%d:%d:force_original_aspect_ratio=decrease,"
                         "pad=%d:%d:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30,"
                         "trim=0:%s,setpts=PTS-STARTPTS[v%d]"
                         % (i, w, h, w, h, dd, i))
            if bgm_file:
                pairs.append("[v%d]" % i)          # 声音统一由 bgm 出
                continue
            if _probe_has_audio(ff, p):
                chain.append("[%d:a]aresample=44100,aformat=sample_fmts=fltp:"
                             "channel_layouts=stereo,apad,atrim=0:%s,asetpts=PTS-STARTPTS[a%d]"
                             % (i, dd, i))
            else:
                chain.append("anullsrc=r=44100:cl=stereo:d=%s,asetpts=PTS-STARTPTS[a%d]"
                             % (dd, i))
            pairs.append("[v%d][a%d]" % (i, i))
        inputs = []
        for p in paths:
            inputs += ["-i", p]
        if bgm_file:
            chain.append("%sconcat=n=%d:v=1:a=0[v]" % ("".join(pairs), len(paths)))
            args = (["-y"] + inputs +
                    ["-stream_loop", "-1", "-i", bgm_file,
                     "-filter_complex", ";".join(chain),
                     "-map", "[v]", "-map", "%d:a:0" % len(paths),
                     "-c:v", "libx264", "-preset", "veryfast",
                     "-crf", "20", "-pix_fmt", "yuv420p",
                     "-c:a", "aac", "-b:a", "192k", "-ar", "44100"] +
                    tail + ["-movflags", "+faststart", out])
        else:
            chain.append("%sconcat=n=%d:v=1:a=1[v][a]" % ("".join(pairs), len(paths)))
            args = ["-y"] + inputs + ["-filter_complex", ";".join(chain),
                                      "-map", "[v]", "-map", "[a]",
                                      "-c:v", "libx264", "-preset", "veryfast",
                                      "-crf", "20", "-pix_fmt", "yuv420p",
                                      "-c:a", "aac", "-b:a", "192k",
                                      "-movflags", "+faststart", out]
        FT.run(ff, args, timeout=1800)
        print("[merge] 视频段重编码拼接 → %s.mp4" % base[:40], flush=True)
        return os.path.basename(out)
    finally:
        _soft_rmtree(d)


def _dl_merge_album(task, outdir, base, members, bgm=""):
    """**含视频段**的图文 → 合成一条 `base（合成）.mp4`（纯图片不合成，用户口径）。

    **混排（图 + 视频段）只合视频段，图片完全不参与**（2026-11-20 用户口径）：
    图片要 `-loop 1` 逐帧编码、一轮再叠 xfade 全量重编码，图越多越慢；视频段几乎只是
    转封装。图片照旧以原图落盘，由本地播放页轮播还原；成品 `（合成）` 只是这份视频合集。
    全视频段（没有图）仍按原样还原节奏 + 铺音乐 —— 那条本来就快，不动。

    members = [(kind, 文件名)]，kind 是 'video' / 'img'；bgm = 文件名（可空）。
    """
    if not members:
        raise RuntimeError("没有素材可合成")
    vids = [m for m in members if m[0] == "video"]
    pics = [m for m in members if m[0] != "video"]
    if vids and pics:
        return _dl_concat_videos(task, outdir, base, vids, bgm)
    music_file = os.path.join(outdir, bgm) if bgm else ""
    if not (music_file and os.path.isfile(music_file)):
        return _dl_concat_album(task, outdir, base, members)

    cfg = load_cfg()
    ff = FT.clean_path((cfg.get("ffmpeg") or "ffmpeg").strip() or "ffmpeg")
    fp = FT.probe_of(ff, cfg.get("ffprobe") or "")
    segs = []
    for k, fn in members:
        p = os.path.join(outdir, fn)
        if not os.path.isfile(p):
            raise RuntimeError("素材不见了：" + fn)
        segs.append({"file": p, "type": "video" if k == "video" else "image"})
    total_ms = int(round(FT.duration(fp, ff, music_file) * 1000))
    if total_ms < 500:
        return _dl_concat_album(task, outdir, base, members)
    w, h = _probe_wh(ff, segs[0]["file"])
    segs[0]["w"], segs[0]["h"] = w, h
    job = {"name": base + "（合成）", "segments": segs,
           "musicFile": music_file, "totalMs": total_ms, "volume": 100}
    task["msg"] = "合成图文视频（%d 段）…" % len(segs)
    print("[merge] 图文合成 %d 段（%s）→ %s（合成）.mp4"
          % (len(segs), "%d×%d" % (w, h), base[:40]), flush=True)
    with _MERGE_LOCK:
        out = merger.synthesize(job, ff, fp, "",
                                lambda *a: print("[merge]", *a, flush=True))
    nm = base + "（合成）.mp4"
    shutil.copy2(out, os.path.join(outdir, nm))
    _soft_rmtree(os.path.dirname(out))
    return nm


def _img_ext_of(url, fallback=".webp"):
    """从图片地址猜后缀（抖音素材是 webp：`~tplv-dy-aweme-images:q75.webp`）"""
    u = (url or "").split("?")[0].lower()
    for e in (".webp", ".png", ".jpeg", ".jpg", ".gif", ".avif", ".heic", ".bmp"):
        if u.endswith(e):
            return ".jpg" if e == ".jpeg" else e
    return fallback


def _sniff_img_ext(path, fallback=".webp"):
    """按文件头认真实格式。抖音给的图是 webp，**不能挂 .jpg 后缀**（预览会打不开）"""
    try:
        with open(path, "rb") as f:
            head = f.read(16)
    except OSError:
        return fallback
    if head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        return ".webp"
    if head[:3] == b"\xff\xd8\xff":
        return ".jpg"
    if head[:8] == b"\x89PNG\r\n\x1a\n":
        return ".png"
    if head[:6] in (b"GIF87a", b"GIF89a"):
        return ".gif"
    if head[4:12] in (b"ftypavif", b"ftypavis"):
        return ".avif"
    return fallback


def _sniff_aud_ext(path, fallback=".mp3"):
    """按文件头认音频格式。

    抖音的音乐地址有三种：原声是 `.mp3`，**曲库版权曲目给的是 m4a**（ftypM4A），
    偶尔是 aac / flac。以前一律硬写 `_bgm.mp3`，m4a 数据顶着 .mp3 后缀，
    `media_ctype` 会回 audio/mpeg，播放页能不能出声全看浏览器嗅探——别赌。
    """
    try:
        with open(path, "rb") as f:
            head = f.read(16)
    except OSError:
        return fallback
    if head[4:8] in (b"ftyp",):
        return ".m4a"                      # ftypM4A / ftypmp42 / ftypisom
    if head[:4] == b"fLaC":
        return ".flac"
    if head[:4] == b"OggS":
        return ".ogg"
    if head[:4] == b"RIFF" and head[8:12] == b"WAVE":
        return ".wav"
    if head[:3] == b"ID3" or (head[0] == 0xFF and head[1] in (0xFB, 0xF3, 0xF2, 0xFA)):
        return ".mp3"
    if head[0] == 0xFF and (head[1] & 0xF0) == 0xF0:
        return ".aac"                      # ADTS
    return fallback


def _is_bgm_name(name):
    """素材文件名是不是背景音乐（`{前缀}_bgm.{ext}`，后缀可能是 mp3 / m4a / aac）。"""
    stem, ext = os.path.splitext(str(name or ""))
    stem = _undup_stem(stem)
    return ext.lower() in AUD_EXT and bool(MAT_BGM_RE.match(stem))


def _dl_direct(task, outdir, base, imgs, music):
    """dymerge 不在场时的兜底：本服务自己把原始素材逐个下下来（_1 _2 油猴式序号）

    序号用 `_no`（原作品里的第几张）—— 只挑了几张时文件名仍是 `_2.mp4`、`_4.webp`，
    一眼能看出跳过的是哪几张，不会跟「重新挑一次」的文件混在一起。
    **后缀一律按真实格式**：抖音图是 webp 就存 .webp，不转码也不改名（改了预览打不开）。
    """
    d = _dy()
    files, n = [], 0
    for x in imgs or []:
        n += 1
        no = int(x.get("_no") or 0) or n
        isv = x.get("kind") == "video"
        ext = ".mp4" if isv else _img_ext_of(x.get("src"))
        nm = "%s_%d%s" % (base, no, ext)
        _dl_check_cancel(task)
        task["msg"] = "下载素材 %s…" % nm
        p = os.path.join(outdir, nm)
        d.download_media(x.get("src"), p,
                         progress=lambda b, t: _dl_progress(task, b, t),
                         cancel=lambda: _dl_check_cancel(task))
        if not isv:
            real = _sniff_img_ext(p, ext)
            if real and real != ext:
                nm = "%s_%d%s" % (base, no, real)
                os.replace(p, os.path.join(outdir, nm))
            # 同一张换过格式再下（老版本存成 .jpg）→ 顺手清掉旧后缀那份，别留两份
            stem = "%s_%d" % (base, no)
            for e in IMG_EXT:
                old = os.path.join(outdir, stem + e)
                if e != os.path.splitext(nm)[1].lower() and os.path.exists(old):
                    try:
                        os.remove(old)
                    except OSError:
                        pass
        files.append(nm)
    mu = (music or {}).get("url") or ""
    if mu:
        _dl_check_cancel(task)
        task["msg"] = "下载背景音乐…"
        # 先落到 `.tmp`，按文件头认格式再改名：曲库曲目是 m4a，不能顶着 .mp3 后缀
        tmp = os.path.join(outdir, base + "_bgm.tmp")
        d.download_media(mu, tmp,
                         progress=lambda b, t: _dl_progress(task, b, t),
                         cancel=lambda: _dl_check_cancel(task))
        ext = _sniff_aud_ext(tmp, ".mp3")
        nm = base + "_bgm" + ext
        os.replace(tmp, os.path.join(outdir, nm))
        # 同一首换过格式再下（老版本存成 .mp3）→ 顺手清掉别的后缀那份
        for e in AUD_EXT - {ext}:
            old = os.path.join(outdir, base + "_bgm" + e)
            if os.path.exists(old):
                try:
                    os.remove(old)
                except OSError:
                    pass
        files.append(nm)
    return files


def _dl_local(task, body, root):
    """本地库里的作品归档一份（源文件已在磁盘上，直接复制）"""
    vid = body.get("id") or ""
    conn = connect()
    row = conn.execute("SELECT * FROM videos WHERE id=?", (vid,)).fetchone()
    conn.close()
    if not row:
        raise RuntimeError("本地库里没有这条作品")
    src = row["path"]
    if not os.path.exists(src):
        raise RuntimeError("源文件已不在：" + src)
    if not root:
        raise RuntimeError("没有配置下载根目录（配置面板 → 归档目录）")
    if _under_root(src, root):
        raise RuntimeError("这个文件本身就在归档目录里，已经是归档状态了")
    if _is_archived("", row["aweme"]):
        raise RuntimeError("这部作品在归档目录里已经有一份了（按作品 id 判重），不重复归档")
    prof = get_profile(row["author"]) or {}
    folder = (prof.get("dy_id") or "").strip() or row["author"]
    outdir = os.path.join(root, _dl_safe(_dy_wrap(folder), 60))
    os.makedirs(outdir, exist_ok=True)
    # 油猴命名模板（抖音号_昵称_作品短码_标题），跟线上下载同一套；
    # 同一部作品两边下载会得到同名文件，正好互相覆盖不重复。
    aw = str(row["aweme"] or "").strip()
    # aweme 列存的就是短码（1mkad9r760gju）；老库里也可能存 19 位数字 id。
    # 短码原样用，纯数字才转 36 进制 —— _b36 只吃数字，直接喂短码会返回空，
    # 结果就是「本地归档」这条路径把短码整段丢了。
    short = aw if AWEME_ALNUM.match(aw) else (_b36(aw) if aw.isdigit() else "")
    parts = [_dl_norm(_dy_wrap(prof.get("dy_id") or row["douyin"] or folder), 40),
             _dl_norm(prof.get("nickname") or row["author"], 40) or "unknown"]
    if short:
        parts.append(short)
    parts.append(_dl_norm(row["title"] or row["name"] or "", 48))
    base = _dl_norm("_".join(x for x in parts if x), 130)
    # 源文件名里已经有 `[时间·赞N]` 就原样带过来（时间/赞数不会因为再归档一次就丢）
    blk = _dl_block_of_name(row["name"] or "")
    if blk:
        base = base[:max(40, 148 - len(blk) - 1)].rstrip("_ ") + "_" + blk
        base = _dl_norm(base, 150)
    ext = os.path.splitext(src)[1].lower() or ".mp4"
    # 图文作品（图 + 视频段 + bgm）要整套搬：只复制「主素材」会把作品搬成一张图
    al = album_parse(row["album"] if "album" in row.keys() else "")
    if al:
        task["msg"] = "复制图文素材到归档目录…"
        sdir = os.path.dirname(src)
        got = []
        for x in al["files"]:
            f = os.path.join(sdir, os.path.basename(x.get("f") or ""))
            if not os.path.exists(f):
                continue
            e = os.path.splitext(f)[1].lower()
            no = int(x.get("n") or 0) or (len(got) + 1)
            tgt = os.path.join(outdir, "%s_%d%s" % (base, no, e))
            shutil.copy2(f, tgt)
            got.append(os.path.basename(tgt))
        if al.get("bgm"):
            f = os.path.join(sdir, os.path.basename(al["bgm"]))
            if os.path.exists(f):
                e = os.path.splitext(f)[1].lower()
                tgt = os.path.join(outdir, base + "_bgm" + e)
                shutil.copy2(f, tgt)
                got.append(os.path.basename(tgt))
        if not got:
            raise RuntimeError("图文素材都不在了，没法归档")
        task["files"] = got
        task["dir"] = outdir
        arch_touch()
        return
    out = os.path.join(outdir, base + ext)
    task["msg"] = "复制到归档目录…"
    shutil.copy2(src, out)
    task["files"] = [os.path.basename(out)]
    task["dir"] = outdir
    arch_touch()


def pick_album_materials(allimgs, pick):
    """图文素材按 pick（0 基序号列表，按用户拖拽后的顺序）挑出并重编号。返回 None = 全要原样。

    - 只挑几张且没改顺序：保留原作品序号（文件名 `_2.mp4`、`_4.webp`，一眼看出跳过哪几张）；
    - 顺序和原始不同（用户拖拽排序过）：按新顺序重编号 1..N —— 扫描/轮播/合成都按文件名序号排，
      只有重编号，归档后的播放顺序/合成顺序才会跟着变。
    """
    if not isinstance(pick, list):
        return None
    sel = []
    for x in pick:
        try:
            i = int(x)
        except Exception:                                     # noqa: BLE001
            continue
        if 0 <= i < len(allimgs) and i not in sel:
            sel.append(i)
    if not sel:
        if pick:
            raise RuntimeError("一张素材都没选中，没法归档")
        return None
    reordered = sel != sorted(sel)
    out = []
    for pos, i in enumerate(sel):
        x = dict(allimgs[i])
        x["_no"] = (pos + 1) if reordered else (i + 1)
        out.append(x)
    return out


def _dl_dy(task, body, root):
    """抖音线上作品：拉详情 → 视频（挑清晰度）/ 图文（dymerge 归档 or 兜底直下）"""
    d = _dy()
    aid = str(body.get("id") or "").strip()
    if not aid.isdigit():
        raise RuntimeError("作品 id 不对")
    # 已经在库里就不重复下载（按作品 id 判，不看文件名；**全部数据源**都算）
    # ① 刚下过（扫描线程可能还没把它写进库）：查进程内的短期登记。
    if not body.get("force"):
        hit = _dl_done_hit(aid)
        if hit is not None:
            raise DupError("这部作品刚下过（还没扫描完），不重复下载",
                           dict(hit, kind="id"))
    # ② 库里有：**强制刷新**缓存。arch_index 平时缓存 30 秒，下载完立刻再点同一部
    #    作品时，缓存里可能还是「没有」的那一版 —— 这也是重复落盘的成因之一。
    #    命中后还要验文件真的在盘上：删号 / 清空资源后留下的幽灵行不算已有，
    #    否则用户删完想重新下载会被「已经归档过了」挡回来（2026-12-25 戴茜 76319111544）。
    if not body.get("force") and _aweme_forms(aid) & arch_index(force=True):
        dup_row = _alive_row_of_aweme(aid)
        if dup_row:
            raise DupError("这部作品已经归档过了（任一数据源里都有一份），不重复下载",
                           dict(dup_row, kind="id"))
    task["msg"] = "拉取作品详情…"
    det = d.api_detail(aid, fresh=True)   # 下载要用此刻的直链/图文素材，不吃缓存
    _dl_check_cancel(task)
    if det.get("err"):
        raise RuntimeError(det["err"])
    au = det.get("author") or {}
    # 长按「存入本地库」选的号（to_author）：直接归到这个已有账号名下，
    # **不按原作品作者建档、不补原号资料**（用户 2026-12-27 口径：不获取原号）。
    # 目录 / 文件名首段 / 第二段昵称都跟目标号走，扫盘回来仍归在目标号名下。
    to_author = (body.get("to_author") or "").strip()
    if to_author:
        tk = _move_key_of(to_author)
        tprof = get_profile(tk) if tk else None
        if not tprof:
            raise RuntimeError("目标账号不在本地库里：%s" % to_author)
        key = (tprof.get("author") or tk or "").strip()
        if not key:
            raise RuntimeError("目标账号不对：%s" % to_author)
        prof = dict(tprof)
    else:
        # 库里没这个作者也会自动建档（资料来自这次详情响应，不多发请求）：
        # 昵称/抖音号/sec_uid + 签名/头像/背景图/粉丝/获赞，一次落齐。
        # 身份键听 `_dl_upsert_author` 的：sec_uid 已入库就用库里那个 key（不因昵称变化而换键），
        # 新档案才用号新建。body.author 只兜底 —— 从点赞/收藏里下载别人的作品时，
        # 前端传的 S.author 可能还留着上一个作者页的人。
        key = _dl_upsert_author(au, det.get("author_prof")) \
            or (body.get("author") or "").strip() \
            or (au.get("dy_id") or "").strip() \
            or (au.get("short_id") or "").strip() \
            or (au.get("nickname") or "").strip() or aid
        prof = get_profile(key) or {}
    folder = (prof.get("dy_id") or "").strip() or key
    if not root:
        raise RuntimeError("没有配置归档目录（配置面板 → 归档目录）")
    outdir = os.path.join(root, _dl_safe(_dy_wrap(folder), 60))
    os.makedirs(outdir, exist_ok=True)
    task["author"] = folder          # 给「刚下过」登记用（toast 里显示 @作者）
    # ③ 磁盘兜底：作者目录里已经有同一部作品的文件（库没扫到 / 进程重启 / 文件名是别的
    #    工具写的，都能拦住）。按文件名里的作品短码认，不看库、不看扫描进度。
    if not body.get("force"):
        hit_path = _dl_disk_hit(outdir, aid)
        if hit_path:
            raise DupError("这个作者目录里已经有这部作品了，不重复下载",
                           {"kind": "id", "author": folder,
                            "name": os.path.basename(hit_path), "path": hit_path})
    cfg = load_cfg()
    quality = (body.get("quality") or cfg.get("download_quality") or "max")
    merge_on = bool(cfg.get("download_merge", True))
    # 文件名首段 = 目录名用的那个号（folder），不许各算各的
    # 指定了目标号（to_author）时，第二段的昵称也用目标号的，不落到原号
    nm_det = det
    if to_author:
        nm_det = dict(det)
        nm_det["author"] = dict(au, nickname=(prof.get("nickname") or key))
    base = _dl_name_ym(aid, nm_det, prof, folder)
    # 发布时间只写进文件名末尾的 `[时间·N]`；**文件时间一个都不动**（用户要求），
    # 列表里想按发布时间看就把显示开关打开。

    if det.get("imgs"):
        # ---- 图文 / 多视频：素材逐个落盘 + 可选合成（merger 进程内完成） ----
        allimgs = det["imgs"]
        # body.pick：用户在「选择要归档的图文素材」里勾的序号（0 基，按拖拽后的顺序；默认全部）
        picked = pick_album_materials(allimgs, body.get("pick"))
        imgs = picked if picked is not None else allimgs
        task["msg"] = "图文作品：归档原始素材…" + (
            "（%d/%d 张）" % (len(imgs), len(allimgs)) if len(imgs) != len(allimgs) else "")
        files = _dl_direct(task, outdir, base, imgs, det.get("music"))
        # 图文作品：素材照留，由本地播放页还原。合成规则（2026-11-18 用户口径）：
        # **素材里带视频段**（全视频段或图+视频段混排）→ 额外合成一条
        # `base（合成）.mp4`（抖音线上这种作品就是一条视频）；**全是图片才不合成**。
        mjob = body.get("merge") or {}
        has_vid = any((x.get("kind") == "video") for x in imgs)
        if merge_on and mjob.get("segments") and mjob.get("music"):
            task["msg"] = "合成完整视频…"
            try:
                files.append(_dl_merge_local(task, mjob, outdir, base))
            except Exception as e:                            # noqa: BLE001
                print("[dl] 合成失败（素材已归档）:", str(e)[:200], flush=True)
                task["msg"] = "素材已归档，合成失败：" + str(e)[:80]
        elif merge_on and has_vid:
            mats = [("video" if x.get("kind") == "video" else "img", nm)
                    for x, nm in zip(imgs, [f for f in files
                                            if not _is_bgm_name(f)])]
            # bgm 可能是 `_bgm.mp3`，也可能是曲库曲目的 `_bgm.m4a`，按名字判别按后缀写死
            bgm = next((f for f in files if _is_bgm_name(f)), "")
            try:
                files.append(_dl_merge_album(task, outdir, base, mats, bgm))
                mixed = any(k != "video" for k, _ in mats)
                task["msg"] = "已归档 %d 个素材 + 合成视频%s" % (
                    len(imgs), "（只合视频段，图片不参与）" if mixed else "（带视频段的图文）")
            except Exception as e:                            # noqa: BLE001
                print("[dl] 图文合成失败（素材已归档）:", str(e)[:200], flush=True)
                task["msg"] = "素材已归档，合成失败：" + str(e)[:80]
        else:
            task["msg"] = "已归档 %d 个素材%s + 背景音乐（本地播放页直接还原）" % (
                len(imgs), "（含视频段）" if has_vid else "")
        task["files"] = files
        task["dir"] = outdir
        arch_touch()
        return

    # ---- 普通视频：按清晰度挑一条直下 ----
    rate = _dl_pick_rate(det.get("rates") or [], quality)
    if not rate or not rate.get("url"):
        raise RuntimeError("拿不到视频地址（可能没过审或仅自己可见）")
    out = os.path.join(outdir, base + ".mp4")
    _dl_check_cancel(task)
    task["msg"] = "下载视频…"
    d.download_media(rate["url"], out,
                     progress=lambda b, t: _dl_progress(task, b, t),
                     cancel=lambda: _dl_check_cancel(task))
    # 内容级判重：同一份视频换个作品 id（搬运/重复发布）、以及老数据没 id 的，都能拦住。
    # 先按大小查候选 —— 大小唯一就直接过，**一个字节都不读**（这是最常见的路径）；
    # 只有真撞上同尺寸才算哈希，且算过就写进 chash，下次不用再算。
    if not body.get("force"):
        dup = content_dup(out)
        if dup:
            try:
                os.remove(out)
                os.rmdir(outdir)          # 目录要是空的顺手清掉，别留空号目录
            except OSError:
                pass
            raise DupError("内容重复：跟库里「%s」下的《%s》是同一个文件，不重复归档"
                           % (dup.get("author") or "?", dup.get("name") or ""),
                           dict(dup, kind="content"))
    task["files"] = [os.path.basename(out)]
    task["dir"] = outdir
    arch_touch()


# 只有主页接口才给的字段（作品详情里的 author 对象这几项永远是 null）
PROF_ONLY = ("ip_loc", "works", "gender", "city", "age")


NO_IP_REASON = "抖音未公开 IP 属地"


def _prof_thin(key):
    """这个作者的资料是不是还缺「只有主页接口才给」的那几项 → 缺了就该补。

    判据只看**核心两项** ip_loc / works：
    - 年龄、性别、城市是很多人本来就不公开（平台侧就不给，不是我们没抓到），
      拿它们当判据会让「有性别、缺 IP属地」的老档案永远补不上（2026-11-14 踩到）；
    - 抖音确实不给 IP 属地的账号，补一次就会打 `NO_IP_REASON` 标记，之后不再打接口。
    """
    row = get_profile(key) or {}
    if not row:
        return True
    if (row.get("fail_reason") or "").strip() == NO_IP_REASON:
        return False
    return not (str(row.get("ip_loc") or "").strip() and int(row.get("works") or 0) > 0)


def _dl_upsert_author(au, prof=None):
    """下载时顺手把详情响应里白给的作者信息落进 profiles，**返回最终身份键**。

    文件 / 目录按抖音号归档，但**确认唯一身份用 sec_uid** —— 昵称会重复、抖音号会被改，
    只有 sec_uid（MS4wLjAB…）是跟人走的。

    身份键 = 抖音号，昵称只兜底（用户口径：key 就是号，昵称不是身份）：
    - sec_uid 已在库里 → **原封不动沿用那个 key**，不因为改昵称就换键。
      🔴 2026-11-17 事故：这里原来是 `key = 昵称` 优先，从作者页下载 29017216537 的
      图文作品时把库里 key「29017216537」整份改名成「小羊吃饱了」：videos 跟着改了、
      person_links 没改 → 「同人异号」chip 指向一个空号，作者列表还凭空多出一个号。
    - 库里没有这个 sec_uid → 新建，键用号，顺序与 `_dl_name_ym` 写进文件名首段的一致
      （dy_id → uid → short_id），这样「文件名的号 == 档案 key == 扫描解析回的 author」，
      同一个人不会裂成两份。

    返回 key；`_dl_dy` 拿它拼目录和文件名，保证三者始终对齐。
    prof = 详情 author 整对象翻好的字段（`api_detail` 的 `author_prof`）。给了就走
    `_save_full`：签名、头像、主页背景图、粉丝/获赞/TA喜欢数一次落齐（头像和背景图是
    图床直连下载，不算抖音接口请求）；没给就只写昵称/抖音号/sec_uid 这几项。
    """
    au = au or {}
    nick = (au.get("nickname") or "").strip()
    dyid = (au.get("dy_id") or au.get("uid") or au.get("short_id") or "").strip()
    if not nick and not dyid:
        return ""
    sec = (au.get("sec_uid") or "").strip()
    key = ""
    if sec:
        conn = connect()
        try:
            row = conn.execute(
                "SELECT author FROM profiles WHERE COALESCE(sec_uid,'')=? LIMIT 1",
                (sec,)).fetchone()
        finally:
            conn.close()
        key = ((row["author"] if row else "") or "").strip()
    if not key:
        # key 是库里的身份，尾点必须保留（ZiXin221. 的点属于号本身）；
        # 落盘才由 _dy_wrap 包壳。_dl_norm 会裁尾点，这里必须用 _dl_key。
        key = _dl_key(dyid, 60) or _dl_key(nick, 60) or dyid
        if sec:
            conn = connect()
            try:
                clash = conn.execute(
                    "SELECT COALESCE(sec_uid,'') s FROM profiles WHERE author=?",
                    (key,)).fetchone()
            finally:
                conn.close()
            if clash and clash["s"] and clash["s"] != sec:
                print("[dl] %s 与现有档案同名不同人（sec_uid 不一致），不合并" % key, flush=True)
                return ""
    try:
        prof = dict(prof or {})
        if prof.get("sec_uid") or prof.get("nickname"):
            # 详情里缺的（IP属地/年龄/性别/作品数）在详情响应里本来就是 null，
            # save_profile 只在非空时覆盖，所以不会把已有资料冲掉
            _save_full(key, prof, download_ava=True, want_bg=True, sync_id=False)
        else:
            save_profile(key, {"sec_uid": au.get("sec_uid") or "",
                               "dy_id": dyid, "nickname": nick,
                               "uid": str(au.get("uid") or ""),
                               "short_id": str(au.get("short_id") or "")})
        # 「本地第一个作品」= 这个作者档案里还没有主页接口才有的那几项 → 补打一次主页接口。
        # 每个作者只会触发一次（补完 ip_loc/works/... 就不再满足 _prof_thin），
        # 走的是主页接口（不吃搜索配额、0.5~1 秒），失败也不影响这次下载，留给批量补全。
        if sec and _prof_thin(key):
            try:
                p2, err2 = _dy().api_profile(sec)
                if p2:
                    p2["sec_uid"] = p2.get("sec_uid") or sec
                    _save_full(key, p2, download_ava=True, want_bg=True, sync_id=False)
                    _after_fill(key)       # 抖音不给 IP 属地的，打标记，下次下载不再重复打接口
                    print("[dl] %s：首次入库，主页资料已自动补全（IP属地/年龄/性别/地区/作品数）"
                          % key, flush=True)
                else:
                    print("[dl] %s：主页资料没拿到（%s），留给批量补全" % (key, err2), flush=True)
            except Exception as e:                            # noqa: BLE001
                # 超频/超时都不该让这次下载失败，资料交给后面的批量补全
                print("[dl] %s：主页资料补全跳过（%s）" % (key, str(e)[:80]), flush=True)
    except Exception as e:                                    # noqa: BLE001
        print("[dl] 作者信息入库失败:", str(e)[:120], flush=True)
    return key


def _dl_ensure_root(root):
    """下载根目录没在数据源里就自动补一个（下载完的作品要能进本地库）"""
    if not root or not os.path.isdir(root):
        return
    cfg = load_cfg()
    rn = os.path.normcase(os.path.abspath(root))
    for r in cfg.get("roots", []):
        try:
            if r.get("path") and os.path.normcase(os.path.abspath(r["path"])) == rn:
                return
        except Exception:
            pass
    cfg.setdefault("roots", []).append({
        "path": root,
        "name": os.path.basename(root.rstrip("\\/")) or "download",
        "folder_author": "auto",
    })
    save_cfg(cfg)


# ---------------------------------------------------------------- 批量移档
# 作者主页多选作品 → 文件搬到「归档根目录\目的用户\」，**文件名一个字都不改**；
# 目标用户没有目录就新建。移给自己 = 归档到自己名下，走的是同一条路。
# 库里这一行跟着改 path/root/author/douyin，并打 manual=1 —— 否则下次扫描
# 会按文件名首段把它归回原来的号，白移（man 保护见 _flush 的 ON CONFLICT）。

def _move_key_of(tok):
    """目的用户（抖音号 / 昵称 / 作者 key）→ 库里已有的作者 key；查不到原样返回（新建用户）"""
    tok = (tok or "").strip()
    if not tok:
        return ""
    try:
        conn = connect()
        try:
            # 先认精确身份：key / 抖音号 / 新抖音号
            for col in ("author", "dy_id", "new_id"):
                row = conn.execute(
                    "SELECT author FROM profiles WHERE %s=? LIMIT 1" % col,
                    (tok,)).fetchone()
                if row and row["author"]:
                    return row["author"]
            # 昵称只在**唯一命中**时才认，避免两个同名号被并成一个
            rows = conn.execute("SELECT author FROM profiles WHERE nickname=? LIMIT 2",
                                (tok,)).fetchall()
            if len(rows) == 1 and rows[0]["author"]:
                return rows[0]["author"]
        finally:
            conn.close()
    except Exception:                                      # noqa: BLE001
        pass
    k = _norm_key(tok)
    if k:
        for nk, key in _author_index().items():
            if nk == k:
                return key
    return tok


def _root_name_of(path):
    """数据源目录的显示名（videos.root）"""
    try:
        rp = os.path.normcase(os.path.abspath(path or ""))
        for r in (load_cfg().get("roots") or []):
            p = (r.get("path") or "").strip()
            if p and os.path.normcase(os.path.abspath(p)) == rp:
                return (r.get("name") or "").strip() or \
                    (os.path.basename(p.rstrip("\\/")) or "root")
    except Exception:                                      # noqa: BLE001
        pass
    return os.path.basename((path or "").rstrip("\\/")) or "root"


def move_videos(ids, to, rename=False):
    """批量移档：ids 里的作品 → 归档根\\目的用户\\，默认文件名不改。

    「移给自己」由调用方传当前作者当 to；to 查不到就当新用户建文件夹。
    遇到同名冲突（目标目录已有同名文件 / 同批两条撞同名 / 库里已有行占这个路径）：
      rename=False（默认）：该条不动，errors 说明原因，conflicts 返回结构化名单
                            [{id, name, why, suggest}]，前端据此问用户要不要重命名；
      rename=True         ：只对冲突的作品自动改名 —— 原名末尾（扩展名前）加
                            `_dup_<6位hex>`；图文整套素材共用同一个后缀、album 清单同步；
                            不冲突的照旧原名搬。改名后缀解析时整体剥掉（_undup_stem），
                            和原名等价，扫描/重解析不会认错。
    返回 {ok, moved, to, dir, created, alt_cleared, errors, conflicts}；单条失败不影响其它条。
    """
    ids = [str(x or "").strip() for x in (ids or []) if str(x or "").strip()]
    if not ids:
        return {"ok": False, "error": "没有选中作品"}
    root = _arch_root()
    if not root:
        return {"ok": False, "error": "没有配置归档目录（配置面板 → 归档目录）"}
    try:
        os.makedirs(root, exist_ok=True)
    except Exception as e:                                 # noqa: BLE001
        return {"ok": False, "error": "归档目录建不出来：%s" % e}
    tkey = _move_key_of(to)
    if not tkey:
        return {"ok": False, "error": "目的用户不能为空"}
    prof = get_profile(tkey) or {}
    folder = (prof.get("dy_id") or "").strip() or tkey
    dname = _dl_safe(_dy_wrap(folder), 60)
    if not dname:
        return {"ok": False, "error": "目的用户的名字没法做文件夹名：%s" % folder}
    outdir = os.path.join(root, dname)
    created = not os.path.isdir(outdir)
    try:
        os.makedirs(outdir, exist_ok=True)
    except Exception as e:                                 # noqa: BLE001
        return {"ok": False, "error": "目的用户目录建不出来：%s" % e}

    conn = connect()
    errors, plan, conflicts = [], [], []

    def _clash_of(names_):
        """这批目标文件名在 outdir 的名称是否冲突 → 原因（空串 = 不冲突）"""
        for n in names_:
            dst = os.path.normcase(os.path.join(outdir, n))
            if dst in used:
                return "和「%s」撞同名文件：%s" % (used[dst], n)
            if os.path.exists(os.path.join(outdir, n)):
                return "目标目录已有同名文件：%s" % n
            # 磁盘上没文件、库里却有一行指向这个路径 → UPDATE 会撞 UNIQUE(path)
            if conn.execute("SELECT 1 FROM videos WHERE path=?",
                            (os.path.join(outdir, n),)).fetchone():
                return "库里已有作品指向这个路径：%s" % n
        return ""

    used = {}          # 目标文件(normcase) → 作品名，防两条作品撞同一个文件名
    for vid in ids:
        row = conn.execute("SELECT * FROM videos WHERE id=?", (vid,)).fetchone()
        if not row:
            errors.append("库里没有这条作品：%s" % vid)
            continue
        label = row["name"] or vid
        src = row["path"] or ""
        if not src or not os.path.exists(src):
            errors.append("%s：源文件不在了" % label)
            continue
        if _under_root(src, outdir):
            errors.append("%s：已经在目标目录里了" % label)
            continue
        sdir = os.path.dirname(src)
        names = [os.path.basename(src)]
        # 图文作品：同一目录下的素材（图 / 视频段 / bgm）整套搬，名字保持原样
        al = album_parse(row["album"] or "") if "album" in row.keys() else None
        if al:
            names = []
            # 主文件本身一定要带上：album 清单万一漏了它（老数据装的是合成 mp4），
            # 库里的 path 就指向一个没搬过去的文件了
            main = os.path.basename(src)
            if main and os.path.exists(src):
                names.append(main)
            for x in (al.get("files") or []):
                f = os.path.basename((x or {}).get("f") or "")
                if f and f not in names and os.path.exists(os.path.join(sdir, f)):
                    names.append(f)
            # 同一前缀的衍生文件一起带走：合成视频 `{前缀}（合成）.mp4`（清单里不记，
            # 以前漏搬）、背景音乐 `{前缀}_bgm.*`（老数据 album.bgm 可能为空，按名字补齐）
            bases = set()
            for f0 in [main] + [os.path.basename((x or {}).get("f") or "")
                                for x in (al.get("files") or [])]:
                stem = _undup_stem(os.path.splitext(f0)[0])
                if not stem:
                    continue
                m = MAT_ORD_RE.match(stem)
                if m:
                    bases.add(m.group("base"))
                m = MAT_MIX_RE.match(stem)
                if m:
                    bases.add(m.group("base"))
            try:
                for fn in sorted(os.listdir(sdir)):
                    if fn in names or not os.path.isfile(os.path.join(sdir, fn)):
                        continue
                    stem, ext = os.path.splitext(fn)
                    stem = _undup_stem(stem)
                    ext = ext.lower()
                    m = MAT_MIX_RE.match(stem)
                    if m and ext in VIDEO_EXT and m.group("base") in bases:
                        names.append(fn)
                        continue
                    m = MAT_BGM_RE.match(stem)
                    if m and ext in AUD_EXT and m.group("base") in bases:
                        names.append(fn)
            except Exception:                              # noqa: BLE001
                pass
            bg = os.path.basename(al.get("bgm") or "")
            if bg and bg not in names and os.path.exists(os.path.join(sdir, bg)):
                names.append(bg)
            if not names:
                errors.append("%s：图文素材都不在了" % label)
                continue
        clash = _clash_of(names)
        mapping = [(n, n) for n in names]
        did_rename = False
        if clash:
            if not rename:
                errors.append("%s：%s" % (label, clash))
                conflicts.append({
                    "id": vid, "name": label, "why": clash,
                    "suggest": _dup_file_name(os.path.basename(src), os.urandom(3).hex()),
                })
                continue
            # 用户确认「重命名移入」：换一个短 id 重试，直到整套新名字都不冲突
            picked = None
            for _try in range(30):
                sid = os.urandom(3).hex()
                trial = [(n, _dup_file_name(n, sid)) for n in names]
                if not _clash_of([b for _, b in trial]):
                    picked = trial
                    break
            if not picked:
                errors.append("%s：%s（自动重命名 30 次仍冲突）" % (label, clash))
                conflicts.append({"id": vid, "name": label, "why": clash})
                continue
            mapping = picked
            did_rename = True
        for _, b in mapping:
            used[os.path.normcase(os.path.join(outdir, b))] = label
        plan.append((row, mapping, did_rename, bool(al)))

    # 先把文件全部搬完，再一次性开**短事务**写库（2026-12-26 softvibe_715 卡死事故）：
    # 原来是「搬一条 → UPDATE 一条」，第一条 UPDATE 就开了写事务并一直挂到循环结束；
    # 中间某个大文件 rename 在系统层卡了几分钟时，整个库都被锁成 database is locked
    # （删号 / 别的移档全失败）。文件操作一律不占数据库锁，锁只覆盖毫秒级的 UPDATE。
    moved = []          # [(row, done, mapping, did_rename)] 文件已搬好、待写库
    for row, mapping, did_rename, is_album in plan:
        sdir = os.path.dirname(row["path"])
        done = []
        t0 = time.time()
        try:
            for a_name, b_name in mapping:
                a = os.path.join(sdir, a_name)
                b = os.path.join(outdir, b_name)
                shutil.move(a, b)
                done.append((a, b))
            # 改名时同目录同名 sidecar json（f2 / TikTokDownloader）跟着改名搬走，别掉队；
            # 目标已有同名 json 就不动它（留在原处，不覆盖）
            if did_rename and not is_album:
                a = os.path.splitext(os.path.join(sdir, mapping[0][0]))[0] + ".json"
                b = os.path.splitext(os.path.join(outdir, mapping[0][1]))[0] + ".json"
                if os.path.isfile(a) and not os.path.exists(b):
                    shutil.move(a, b)
                    done.append((a, b))
        except Exception as e:                             # noqa: BLE001
            # 图文搬了一半 → 退回原处，别留下半套
            for a, b in done:
                try:
                    shutil.move(b, a)
                except Exception:                          # noqa: BLE001
                    pass
            errors.append("%s：%s" % (row["name"] or row["id"], e))
            continue
        cost = time.time() - t0
        if cost >= 1.0:
            print("[move] 文件搬运 %.1fs：%s → %s"
                  % (cost, row["name"] or row["id"], outdir), flush=True)
        moved.append((row, done, mapping, did_rename))

    moved_ok = 0
    alt_cleared = 0
    if moved:
        root_name = _root_name_of(root)
        dy_id = (prof.get("dy_id") or "").strip() or tkey
        try:
            with conn:
                for row, done, mapping, did_rename in moved:
                    mp = dict(mapping)
                    main_old = os.path.basename(row["path"])
                    main_new = mp.get(main_old, main_old)
                    newpath = os.path.join(outdir, main_new)
                    # 移到别的号 = 归属彻底换成对方：alt_ids 是文件名里扫出来的共有/关联号，
                    # 不清掉的话旧号（如文件名里残留的 2343_）还能借 alt_ids LIKE 把这条查成
                    # 自己的作品（2026-12-26 用户：移档到 BanDianXiaoGou 后 2343_ 就该是空号，
                    # 不是靠墓碑挡）。移给自己（同 key 整理目录）保留原有 alt_ids。
                    keep_alt = _norm_key(tkey) == _norm_key((row["author"] or "").strip())
                    sets = ["path=?", "root=?", "author=?", "douyin=?"]
                    vals = [newpath, root_name, tkey, dy_id]
                    if did_rename:
                        album_raw = row["album"] if "album" in row.keys() else ""
                        if album_raw:
                            # 图文：整套素材改了名 → album 清单 / bgm 名同步改；
                            # name 列保持「前缀 + 主扩展名」（不含 _dup 后缀；扫描时也这么算）
                            try:
                                raw = json.loads(album_raw)
                                for it in (raw.get("files") or []):
                                    if isinstance(it, dict) and it.get("f") in mp:
                                        it["f"] = mp[it["f"]]
                                if raw.get("bgm") in mp:
                                    raw["bgm"] = mp[raw["bgm"]]
                                sets.append("album=?")
                                vals.append(json.dumps(raw, ensure_ascii=False))
                            except Exception:                  # noqa: BLE001
                                pass
                        else:
                            sets.append("name=?")
                            vals.append(main_new)
                    if not keep_alt:
                        sets.append("alt_ids=''")
                    sets += ["manual=1", "missing=0"]
                    conn.execute("UPDATE videos SET " + ", ".join(sets) + " WHERE id=?",
                                 vals + [row["id"]])
                    if not keep_alt:
                        alt_cleared += 1
                    moved_ok += 1
        except Exception as e:                             # noqa: BLE001
            # 库没更新成功 → 已搬的文件全部退回原处，保持「要么都成、要么都不动」
            for row, done, _mp, _rn in reversed(moved):
                for a, b in reversed(done):
                    try:
                        shutil.move(b, a)
                    except Exception:                      # noqa: BLE001
                        pass
            moved_ok = 0
            alt_cleared = 0
            errors.append("写库失败，文件已全部退回（%s）" % e)
    conn.close()
    if moved_ok:
        _dl_ensure_root(root)     # 归档根必须在数据源里，否则下次扫描把这批行标 missing
        if alt_cleared:
            # alt_ids 清了的行不再挂旧号的「同人异号」边
            try:
                rebuild_person_links()
            except Exception:                              # noqa: BLE001
                pass
        arch_touch()
    return {"ok": True, "moved": moved_ok, "to": tkey, "dir": outdir,
            "alt_cleared": alt_cleared, "created": created, "errors": errors,
            "conflicts": conflicts}


def move_pure_imgs(paths, to, rename=False):
    """纯图批量移档：paths 是纯图文件绝对路径（不入库）→ 归档根\\目的用户\\，默认文件名不改。

    和 move_videos 的区别：纯图本来就没有 videos 行，所以只搬文件、不写库；
    搬完清掉纯图 60 秒缓存，并把目标目录补进纯图目录索引，两端作者页刷新就能看到。
    同名冲突时同 move_videos：rename=False 返回 conflicts（[{id: 绝对路径, name, why, suggest}]）
    让前端问要不要重命名；rename=True 给冲突文件加 `_dup_<6位hex>` 后再搬。
    """
    paths = [str(x or "").strip() for x in (paths or []) if str(x or "").strip()]
    if not paths:
        return {"ok": False, "error": "没有选中图片"}
    root = _arch_root()
    if not root:
        return {"ok": False, "error": "没有配置归档目录（配置面板 → 归档目录）"}
    try:
        os.makedirs(root, exist_ok=True)
    except Exception as e:                                 # noqa: BLE001
        return {"ok": False, "error": "归档目录建不出来：%s" % e}
    tkey = _move_key_of(to)
    if not tkey:
        return {"ok": False, "error": "目的用户不能为空"}
    prof = get_profile(tkey) or {}
    folder = (prof.get("dy_id") or "").strip() or tkey
    dname = _dl_safe(_dy_wrap(folder), 60)
    if not dname:
        return {"ok": False, "error": "目的用户的名字没法做文件夹名：%s" % folder}
    outdir = os.path.join(root, dname)
    created = not os.path.isdir(outdir)
    try:
        os.makedirs(outdir, exist_ok=True)
    except Exception as e:                                 # noqa: BLE001
        return {"ok": False, "error": "目的用户目录建不出来：%s" % e}

    conn = connect()
    errors, plan, conflicts = [], [], []
    used = {}          # 目标文件(normcase) → 源标签
    for p in paths:
        src = os.path.abspath(p)
        label = os.path.basename(src) or src
        ext = os.path.splitext(src)[1].lower()
        if ext not in IMG_EXT:
            errors.append("%s：不是图片文件" % label)
            continue
        if not os.path.isfile(src):
            errors.append("%s：源文件不在了" % label)
            continue
        if _under_root(src, outdir):
            errors.append("%s：已经在目标目录里了" % label)
            continue
        try:
            if conn.execute("SELECT 1 FROM videos WHERE path=?", (src,)).fetchone():
                errors.append("%s：是已入库作品的文件，不能按纯图移" % label)
                continue
        except Exception:                                  # noqa: BLE001
            pass
        dst = os.path.normcase(os.path.join(outdir, label))
        why = ""
        if dst in used:
            why = "和「%s」撞同名文件" % used[dst]
        elif os.path.exists(os.path.join(outdir, label)):
            why = "目标目录已有同名文件"
        new_label = label
        if why:
            if not rename:
                errors.append("%s：%s" % (label, why))
                conflicts.append({"id": src, "name": label, "why": why,
                                  "suggest": _dup_file_name(label, os.urandom(3).hex())})
                continue
            picked = ""
            for _try in range(30):
                cand = _dup_file_name(label, os.urandom(3).hex())
                cdst = os.path.normcase(os.path.join(outdir, cand))
                if cdst not in used and not os.path.exists(os.path.join(outdir, cand)):
                    picked = cand
                    break
            if not picked:
                errors.append("%s：%s（自动重命名 30 次仍冲突）" % (label, why))
                conflicts.append({"id": src, "name": label, "why": why})
                continue
            new_label = picked
            dst = os.path.normcase(os.path.join(outdir, new_label))
        used[dst] = label
        plan.append((src, label, new_label))
    moved_ok = 0
    for src, label, new_label in plan:
        try:
            shutil.move(src, os.path.join(outdir, new_label))
        except Exception as e:                             # noqa: BLE001
            errors.append("%s：%s" % (label, e))
            continue
        moved_ok += 1
    conn.close()
    if moved_ok:
        _dl_ensure_root(root)
        arch_touch()
        _PURE_CACHE.update(key=None, ts=0.0, res=None)
        try:
            _PURE_ONLY["ts"] = 0.0
        except Exception:                                  # noqa: BLE001
            pass
        try:
            m = _PURE_IDX.get("map")
            if m is not None:
                k = os.path.normcase(_dy_unwrap(dname).strip())
                if k:
                    lst = m.setdefault(k, [])
                    if not any(_same_path(x[0], outdir) for x in lst):
                        lst.append((outdir, dname))
            _PURE_IDX["ts"] = 0.0
        except Exception:                                  # noqa: BLE001
            pass
    return {"ok": True, "moved": moved_ok, "to": tkey, "dir": outdir,
            "created": created, "errors": errors, "conflicts": conflicts}


def _dl_check_cancel(task):
    """下载/合成过程中的取消检查点。抛异常走既有 .part 清理，不留半成品。"""
    if task.get("cancel"):
        raise DownloadCancelled()


def _dl_hsize(n):
    n = int(n or 0)
    if n >= 1048576:
        return "%.1f MB" % (n / 1048576.0)
    return "%.0f KB" % (n / 1024.0)


def _dl_progress(task, got, total):
    """download_media 每块回写一次；前端轮询 /api/dy/download 直接读这两个字段。"""
    task["bytes"] = int(got or 0)
    task["total"] = int(total or 0)
    if task["total"] > 0:
        task["msg"] = "下载中 %d%%（%s / %s）" % (
            min(100, task["bytes"] * 100 // task["total"]),
            _dl_hsize(task["bytes"]), _dl_hsize(task["total"]))
    else:
        task["msg"] = "下载中 " + _dl_hsize(task["bytes"])


def _dl_pump():
    """从队列里起下一个任务；只在锁外开线程，不能在锁内跑下载。"""
    global _DL_RUNNING
    while True:
        with _dl_lock:
            if _DL_RUNNING >= _DL_MAX or not _DL_PENDING:
                return
            tid = _DL_PENDING.pop(0)
            t = DL_TASKS.get(tid)
            if not t or t.get("state") != "queued" or t.get("cancel"):
                continue
            t["state"] = "running"
            t["started"] = time.time()
            t["msg"] = "准备中…"
            t["bytes"] = 0
            t["total"] = 0
            body = _DL_BODIES.pop(tid, {})
            _DL_RUNNING += 1
        threading.Thread(target=_dl_run, args=(tid, body), daemon=True).start()


def _dl_run(tid, body):
    global _DL_RUNNING
    task = DL_TASKS[tid]
    try:
        _dl_check_cancel(task)
        root = (load_cfg().get("download_root") or "").strip()
        if body.get("local"):
            _dl_local(task, body, root)
        else:
            _dl_dy(task, body, root)
        if task["state"] == "running":
            task["state"] = "done"
            # 下载过程里已经写了更有用的说明（比如「已归档 5 个素材 + 背景音乐…」）就留着
            if not (task.get("msg") or "").strip() or task["msg"] == "排队中…":
                task["msg"] = "完成"
        # 记一笔「刚下过」：扫描是异步的，落库前再点同一作品只能靠它拦住（见 _DL_DONE）
        if not body.get("local") and task.get("files"):
            first = task["files"][0]
            _dl_done_put(str(body.get("id") or ""), {
                "author": task.get("author") or "",
                "name": first,
                "path": os.path.join(task.get("dir") or "", first),
            })
    except DownloadCancelled:
        task["state"] = "error"
        task["code"] = "cancel"
        task["error"] = "已取消"
        task["msg"] = "已取消"
    except DupError as e:
        # 「库里已经有了」——前端（网页/油猴）按提示气泡显示，不当失败
        task["state"] = "error"
        task["error"] = str(e)[:300]
        task["code"] = "dup"
        task["dup"] = dict(getattr(e, "info", {}) or {})
        print("[dl] 跳过重复：%s" % task["error"], flush=True)
    except Exception as e:                                    # noqa: BLE001
        task["state"] = "error"
        task["error"] = str(e)[:300]
        task["code"] = "err"
    except BaseException as e:                                # noqa: BLE001
        # 线程被 SystemExit / KeyboardInterrupt 之类打断（比如外部安全钩子拦删除）：
        # 也必须把任务标成失败，否则前端永远轮询到 running，整条下载队列跟着卡死
        task["state"] = "error"
        task["error"] = ("任务被中断：" + (str(e) or type(e).__name__))[:300]
        task["code"] = "err"
    finally:
        if task.get("state") == "running":                    # 兜底：任何退出路径都不许停在 running
            task["state"] = "error"
            task["code"] = task.get("code") or "err"
            task["error"] = task.get("error") or "下载线程异常结束（任务被中断）"
        # 落盘即入库：**不管这单成没成**都要扫一次 —— 失败的任务也可能已经写了半套文件
        # （素材下来了、合成/补资料那步出错 → state=error，原来直接跳过扫描，
        # 表现就是用户说的"下载完了但列表里没有，重下也没有"）。
        # 根目录进数据源 + 立刻增量扫描，本地作品马上能看到。
        try:
            if task.get("files"):
                _dl_ensure_root((load_cfg().get("download_root") or "").strip())
            threading.Thread(target=do_scan, daemon=True).start()
        except Exception:
            pass
        with _dl_lock:
            _DL_RUNNING = max(0, _DL_RUNNING - 1)
            _DL_BODIES.pop(tid, None)
        try:
            _dl_pump()          # 让排队的下一条开工
        except BaseException:                                 # noqa: BLE001
            pass
        task["finished"] = time.time()


def dl_start(body):
    """入一个下载任务，返回 tid（前端轮询 /api/dy/download?id=）。

    2026-12-05：改成真队列 —— 这里只入队，真正起线程由 _dl_pump 按并发上限调度。
    同一作品在 running/queued 都算「已在队列」，连点两下不会白下两份。
    """
    aid = str(body.get("id") or "").strip()
    with _dl_lock:
        if aid and not body.get("local") and not body.get("force"):
            for tid2, t2 in DL_TASKS.items():
                if t2.get("state") in ("running", "queued") and t2.get("aweme") == aid:
                    return tid2
        _dl_seq[0] += 1
        tid = "dl%d_%d" % (int(time.time()), _dl_seq[0])
        DL_TASKS[tid] = {"id": tid, "state": "queued", "msg": "排队中…",
                         "dir": "", "files": [], "error": "", "code": "", "dup": {},
                         "aweme": aid, "author": "",
                         "bytes": 0, "total": 0, "cancel": False,
                         "queued": time.time(), "started": 0}
        _DL_BODIES[tid] = body
        _DL_PENDING.append(tid)
        # 顺手清掉 1 小时前的旧任务记录（排队中的不能清）
        for k in [k for k, v in DL_TASKS.items()
                  if v.get("state") not in ("running", "queued")
                  and time.time() - v.get("started", v.get("queued", 0)) > 3600]:
            DL_TASKS.pop(k, None)
    _dl_pump()
    return tid


def _norm_key(s):
    """作者 key 归一：大小写、下划线/点/空白都不算区别（kk6.25 == kk6_25）。"""
    return re.sub(r"[\s_.\-]", "", (s or "").lower())


def _person_group(conn, author, cap=60):
    """同人异号整组：把 person_links 当**集合互联**（无向图）做传递闭包。

    不是「两两关联」—— A–B、B–C、B–D 是一个 4 号组，从 A 进也要看到 C/D 的作品
    （2026-12-25 用户：66929842449 是 4 号组里的叶子，只连到中心 21689899798，
    「全部」只出 2 个号的作品 → 逻辑不对）。封顶 cap 个号防误链拖入大群。
    返回组内全部号（含自己），按发现顺序；只在 Python 侧用（别塞进 SQL OR 逐行查）。
    """
    a = (author or "").strip()
    if not a:
        return []
    seen, order = {_norm_key(a)}, [a]
    frontier = [a]
    while frontier and len(order) < cap:
        nxt = []
        for k in frontier:
            for r in conn.execute(
                    "SELECT b FROM person_links WHERE a=? UNION SELECT a FROM person_links WHERE b=?",
                    (k, k)):
                v = (r[0] or "").strip()
                nv = _norm_key(v)
                if not v or nv in seen:
                    continue
                seen.add(nv)
                order.append(v)
                nxt.append(v)
                if len(order) >= cap:
                    break
            if len(order) >= cap:
                break
        frontier = nxt
    return order


_AUTH_IDX = {"t": 0.0, "m": {}}


def _author_index():
    """归一 key → 真实作者名。缓存 60 秒，批量补全时不用每条都全表扫。"""
    now = time.time()
    if now - _AUTH_IDX["t"] < 60 and _AUTH_IDX["m"]:
        return _AUTH_IDX["m"]
    conn = connect()
    m = {}
    for r in conn.execute("SELECT DISTINCT author FROM videos WHERE COALESCE(author,'')<>''"):
        k = _norm_key(r["author"])
        if k:
            m.setdefault(k, r["author"])
    conn.close()
    _AUTH_IDX["t"] = now
    _AUTH_IDX["m"] = m
    return m


def _claimed_elsewhere(author, p):
    """接口回来的这个人，是不是已经挂在库里另一个作者名下？是就返回那个作者名。

    只看号（uid/short_id/dy_id）。这是「按昵称抓人」的兜底闸门：
    昵称可以重名，号是唯一的，一个人的号不该同时属于两个作者 key。
    """
    idx = _author_index()
    own = _norm_key(author)
    for k in ("dy_id", "short_id", "uid"):
        v = _norm_key(str(p.get(k) or ""))
        if not v or v == "0" or v == own:
            continue
        other = idx.get(v)
        if other and _norm_key(other) != own:
            return other
    return ""


def _idlike(s):
    """这一串像不像「抖音号/uid」形态（多号关联用）。

    排除：中文、过长过短、纯日期（20120408 / 2030.1117 这种下载日期）、纯符号。
    """
    s = (s or "").strip()
    if not s or re.search(r"[\u4e00-\u9fa5]", s):
        return False
    if not re.fullmatch(r"[A-Za-z0-9_.\-]{2,30}", s):
        return False
    bare = re.sub(r"[_.\-]", "", s)
    if re.fullmatch(r"(?:19|20)\d{6}|\d{8}", bare):
        return False                      # 日期形态，不是号
    return True


def _key_ok(s):
    """人工填进来的「号」能不能当作者键（2026-11-19 用户：抖音号要支持特殊符号）。

    以前这里用 `_idlike` 卡，含中文/`·`/emoji 的号一律被拒（「这串不像抖音号」），
    可库里本来就有一批这种键（`x8016743萱宝.87177754924🦊老师`、纯中文昵称键），
    人工想关联它们反而关联不上。现在只拦真正不能进库的：空格、Windows 非法字符、
    纯符号、过长。
    """
    s = (s or "").strip()
    if not s or len(s) > 60:
        return False
    if re.search(r"[\s/\\:*?\"<>|]", s):
        return False
    return bool(re.search(r"[0-9A-Za-z\u4e00-\u9fa5]", s))


def _like_escape(s):
    return (s or "").replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def refresh_alt_ids(ids=None):
    """把「文件名里出现过多个抖音号」的记录写进 videos.alt_ids（JSON 数组）。
    ids=None 全库重算；传 id 集合时只算这些行（扫描增量用，2026-12-05）。

    老下载器会把同一个人的几个号合并成一个文件名（`zkhyy99 1314yaoyaomei (13).mp4`），
    这两条信息就是多账号关联的根据。**直接按当前解析规则对文件名重算**，
    不信库里的 douyin 列 —— 那列被 crossfill / 历史版本写过，不可靠。
    单号文件留空（''）。归属判定：alt_ids 非空 = 共有作品；空 = 只属于 author 一个号。
    """
    conn = connect()
    if ids is None:
        rows = conn.execute(
            "SELECT id, root, name, alt_ids FROM videos "
            "WHERE missing=0 AND COALESCE(manual,0)=0").fetchall()
    else:
        ids = list(ids)
        if not ids:
            conn.close()
            return 0
        rows = []
        # 大库全量重扫时 touched 可能上万，按 400 一批避开 SQL 变量上限
        for i in range(0, len(ids), 400):
            chunk = ids[i:i + 400]
            ph = ",".join("?" * len(chunk))
            rows.extend(conn.execute(
                "SELECT id, root, name, alt_ids FROM videos "
                "WHERE missing=0 AND COALESCE(manual,0)=0 AND id IN (%s)" % ph, chunk).fetchall())
    buf = []
    for r in rows:
        # 手动复制模板 `{号}_{昵称}_{短id}_{文案}`：短 id 固定在第 3 段（1 + 12 位字母数字）。
        # 这种文件只有最左边一个号，昵称段和短 id 段**都不算多号** —— 否则
        # `62944111711_Freyaaa_1mjwk5iibo2hx_…` 会被当成「62944111711 + Freyaaa 两个号」
        # （2026-11-15 用户纠错：Freyaaa 是昵称）。多号只存在于老下载器的空格分隔格式。
        # 注意：不能 continue 跳过 —— 历史版本误写的 alt_ids 必须清空。
        stem = TRAIL_RE.sub("", os.path.splitext(r["name"] or "")[0])
        segs = [x.strip() for x in stem.split("_") if x.strip()]
        ids = []
        # 文件名里带 12 位作品短 id = 下载器写的 `{号}_{昵称}_{短id}_…`，**只可能是一个号**。
        # 号里有点/短横被洗成下划线时（ZouJinYi.0527 → ZouJinYi_0527_Palpitate__1m4…），
        # 段位会错位，昵称段就被当成第二个号写进 alt_ids → person_links 里凭空多一个
        # 假账号（2026-11-19 用户报 IamXyl：Xiaoyulu_2 的**昵称**成了关联号）。
        # 所以只要任意一段是短 id，整条就按单号处理，不再猜多号。
        if any(re.fullmatch(r"1[0-9a-z]{12}", x) for x in segs):
            ids = []
        else:
            try:
                a, _t, _aw, dou = parse_media(os.path.join(r["root"] or "", r["name"] or ""),
                                              r["root"] or "", "never")
            except Exception:
                continue
            if a and _idlike(a):
                ids.append(a)
            if (dou and _norm_key(dou) != _norm_key(a or "†") and _idlike(dou)
                    and dou not in ids):
                ids.append(dou)
        j = json.dumps(ids, ensure_ascii=False) if len(ids) >= 2 else ""
        if (r["alt_ids"] or "") != j:
            buf.append((j, r["id"]))
    if buf:
        conn.executemany("UPDATE videos SET alt_ids=? WHERE id=?", buf)
        conn.commit()
    conn.close()
    return len(buf)


def _unlink_pair(a, b):
    """主动断开的「同人异号」对：规范化 key 后排成无序对（忽略大小写/下划线/点）。"""
    x, y = _norm_key(a), _norm_key(b)
    return (x, y) if x <= y else (y, x)


def _unlink_blocked(conn):
    """已经断开的关系集合（rebuild / 关联判定都要避开这些对）。"""
    out = set()
    try:
        for r in conn.execute("SELECT a, b FROM person_unlinks"):
            if r[0] and r[1]:
                out.add(_unlink_pair(r[0], r[1]))
    except Exception:                                      # noqa: BLE001
        pass
    return out


def _unlink_add(conn, a, b):
    """记一对「断开」关系（幂等）。"""
    if not a or not b or _norm_key(a) == _norm_key(b):
        return
    conn.execute("INSERT OR REPLACE INTO person_unlinks(a, b, ts) VALUES(?, ?, ?)",
                 (a, b, time.time()))


def _unlink_clear_pair(conn, a, b):
    """手动重新关联一对时清掉这对的断开记录（去掉两个方向的任意写法）。"""
    if not a or not b:
        return 0
    x, y = _norm_key(a), _norm_key(b)
    n = 0
    for r in conn.execute("SELECT rowid, a, b FROM person_unlinks").fetchall():
        if {_norm_key(r["a"]), _norm_key(r["b"])} == {x, y}:
            n += conn.execute("DELETE FROM person_unlinks WHERE rowid=?", (r["rowid"],)).rowcount
    return n


def _clear_author_unlinks(conn, a):
    """删号时清掉这个号相关的所有「断开」记录。"""
    if not a:
        return 0
    x = _norm_key(a)
    n = 0
    for r in conn.execute("SELECT rowid, a, b FROM person_unlinks").fetchall():
        if x in (_norm_key(r["a"]), _norm_key(r["b"])):
            n += conn.execute("DELETE FROM person_unlinks WHERE rowid=?", (r["rowid"],)).rowcount
    return n


def rebuild_person_links():
    """由 alt_ids 推出「同人异号」关系表（无向）。小表，全量重建也就几百行。

    只冲机器推的行（manual=0）；用户手动加的（manual=1，主页「＋ 加关联账号」）
    原样保留 —— 文件名里没有、但用户确认是同一个人的号，机器推不出来。

    🔴 组里必须带上**这条作品当前的 author**（2026-11-20 new_example 事故）：
    alt_ids 是拿文件名重算出来的，key 一旦改名/归位（33903688384 → new_example），
    文件名里还是旧号，边就只挂在两个已经不存在身份的旧号之间，新 key 成了孤岛 ——
    作者页「同人异号」空掉，看着就是「改了新旧抖音号，关联的号丢了」。
    """
    conn = connect()
    blocked = _unlink_blocked(conn)
    rows = conn.execute(
        "SELECT author, alt_ids FROM videos WHERE missing=0 AND COALESCE(alt_ids,'')<>''").fetchall()
    alias = _alias_map(conn)
    pairs = set()
    for r in rows:
        try:
            ids = json.loads(r["alt_ids"] or "[]")
        except Exception:
            continue
        ids = [x for x in ids if x and _idlike(x)]
        # 改过号的旧号折叠成当前 key（否则 old_example 会在「同人异号」里当第三个号）
        ids = [alias.get(_norm_key(x), x) for x in ids]
        ids = [x for x in ids if x and _idlike(x)]
        au = (r["author"] or "").strip()
        au = alias.get(_norm_key(au), au) if au else au
        # 当前身份也进组（昵称 key 不进来：昵称不是身份，中文/emoji 过不了 _idlike）
        if au and _idlike(au) and au not in ids:
            ids.append(au)
        for i in range(len(ids)):
            for k in range(i + 1, len(ids)):
                if _norm_key(ids[i]) != _norm_key(ids[k]):
                    # 用户主动断开过的对，重建时不再连回去（2026-12-26 需求）
                    if blocked and _unlink_pair(ids[i], ids[k]) in blocked:
                        continue
                    pairs.add((ids[i], ids[k]))
                    pairs.add((ids[k], ids[i]))
    conn.execute("DELETE FROM person_links WHERE COALESCE(manual,0)=0")
    conn.executemany("INSERT OR IGNORE INTO person_links(a, b, manual) VALUES(?, ?, 0)",
                     list(pairs))
    conn.commit()
    conn.close()
    return len(pairs)


# ── 作者页「纯图」：不入库的孤立图片展示 ──
# 扫描只收视频和带下载命名特征的图文素材（`作品名_序号` + 元数据块/作品 id），
# 老下载器 `号 (N).jpg` 这种括号命名的孤立图历来进不了 videos 表 —— 播放页看不到。
# 这里按需现取：遍历每个数据源下**第一层 = 该抖音号**的目录，收集不在库里的图片。
# mat 素材（`xxx_1.png`）虽不在 videos.path（素材挂在 album 清单里），但它们属于
# 已入库的图文作品，用 _is_mat_name 排除。60 秒缓存防连点。
# 纯图索引 TTL：每次失效都要 walk 全部数据源（5755 个目录）+ 扫 8.7 万行 videos，
# 盘一忙就几秒。作者列表要它，但没必要 60 秒一次 —— 纯图目录不会天天变。
_PURE_TTL = 300
_PURE_CACHE = {"key": None, "ts": 0.0, "res": None}
_PURE_IDX = {"ts": 0.0, "map": None}
_PURE_IDX_LOCK = threading.Lock()
_PURE_IDX_BUSY = {"on": False}
PURE_IDX_FILE = DATA / "pure_idx.json"


def _pure_idx_save(idx):
    """索引落盘：下次冷启动直接吃它，别让「打开作者列表」等一次全盘 walk。

    F 盘 2T 满、冷页缓存时走 5755 个目录要 **30 秒**（2026-11-19 实测 32.8s，
    用户报的「启动后第一次 /api/authors 超时」就是它）。
    """
    try:
        tmp = PURE_IDX_FILE.with_suffix(".tmp")
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump({"ts": int(time.time()),
                       "items": [[k, v] for k, v in idx.items()]}, f,
                      ensure_ascii=False)
        os.replace(tmp, PURE_IDX_FILE)
    except Exception:                                          # noqa: BLE001
        pass


def _pure_idx_load():
    try:
        with open(PURE_IDX_FILE, encoding="utf-8") as f:
            d = json.load(f)
        return {k: [tuple(x) for x in v] for k, v in (d.get("items") or [])}
    except Exception:                                          # noqa: BLE001
        return None


def _pure_idx_walk():
    idx = {}
    for r in load_cfg().get("roots", []):
        rp = (r.get("path") or "").strip()
        if not rp or not os.path.isdir(rp):
            continue
        try:
            for dp, dns, _fns in os.walk(rp):
                rel = os.path.relpath(dp, rp)
                depth = 0 if rel == "." else rel.count(os.sep) + 1
                if depth >= 3:
                    dns[:] = []
                for d in list(dns):
                    k = _dy_unwrap(d).strip()
                    if k:
                        idx.setdefault(os.path.normcase(k), []).append(
                            (os.path.join(dp, d), d))
        except OSError:
            continue
    return idx


def _pure_idx_refresh():
    """后台重算并落盘（单飞，别让几个请求同时走一遍全盘）。"""
    if _PURE_IDX_BUSY["on"]:
        return
    _PURE_IDX_BUSY["on"] = True
    try:
        t = time.time()
        idx = _pure_idx_walk()
        _PURE_IDX.update(ts=time.time(), map=idx)
        _pure_idx_save(idx)
        cost = time.time() - t
        if cost >= 1.0:
            print("[pure] 纯图索引重建 %.1fs（%d 个号）" % (cost, len(idx)), flush=True)
    except Exception as e:                                     # noqa: BLE001
        print("[pure] 索引重建失败：%s" % e, flush=True)
    finally:
        _PURE_IDX_BUSY["on"] = False


def _pure_dir_index():
    """号 → 该号的目录列表 [(目录绝对路径, 目录名原样)]。

    以前只找 `root/<号>` 第一层，`dy4\\____jing\\_old\\authorA` 这种分组目录里的号
    永远看不到自己的纯图。改成扫 depth ≤3 的所有子目录（和扫描器同深度），
    目录名剥壳后当号（多号目录 `[A][B]` 算 A）。
    目录名**原样留着** —— 作者列表要显示原始大小写的号（normcase 会把 authorA 变 authora）。

    取数顺序：内存缓存 → **落盘的上一份** → 现场 walk。
    过期不阻塞：先把旧的给出去，后台线程重算（stale-while-revalidate）。
    之前是「过期就同步重算」，冷启动第一次请求正好把 32 秒的 walk 算在自己头上，
    表现成「启动后第一次打开作者列表必超时」（2026-11-19）。
    """
    m = _PURE_IDX["map"]
    if m is None:
        m = _pure_idx_load()               # 只读文件，不用抢锁
        if m:
            _PURE_IDX.update(ts=time.time(), map=m)
    if _PURE_IDX["map"] is None:
        # 连落盘都没有（第一次跑）：谁抢到锁谁走一遍盘，别的人**立刻返回空**，
        # 宁可这一屏少几个纯图号，也不能把请求挂在 30 秒的 walk 上
        if _PURE_IDX_LOCK.acquire(blocking=False):
            try:
                if _PURE_IDX["map"] is None:
                    m = _pure_idx_walk()
                    _PURE_IDX.update(ts=time.time(), map=m)
                    _pure_idx_save(m)
            finally:
                _PURE_IDX_LOCK.release()
        else:
            return {}
    if time.time() - _PURE_IDX["ts"] >= _PURE_TTL:
        threading.Thread(target=_pure_idx_refresh, daemon=True).start()
    return _PURE_IDX["map"] or {}


def _root_paths():
    """数据源根目录集合（normcase）。根目录本身绝不能被当成「某个号的目录」。"""
    out = set()
    for r in load_cfg().get("roots", []):
        p = (r.get("path") or "").strip()
        if p:
            out.add(os.path.normcase(p))
    return out


def _root_loose_imgs():
    """数据源根目录**第一层**直接散落的图片文件：[(文件名, 绝对路径)]（不递归）。

    老下载器 / 手动收纳有时不建号目录，直接把纯图存成 `<作者号>.webp` 放在根目录
    （如 `<数据源根>/<作者号>.webp`）；这些不属于任何号目录，
    以前只扫号目录时永远挂不到作者名下。"""
    out = []
    for r in load_cfg().get("roots", []):
        rp = (r.get("path") or "").strip()
        if not rp or not os.path.isdir(rp):
            continue
        try:
            with os.scandir(rp) as it:
                for e in it:
                    try:
                        if not e.is_file():
                            continue
                    except OSError:
                        continue
                    nm = e.name
                    ext = os.path.splitext(nm)[1].lower()
                    if ext not in IMG_EXT or _is_mat_name(nm):
                        continue
                    out.append((nm, e.path))
        except OSError:
            continue
    return out


def _root_loose_key(name):
    """根目录散图的「作者号」：文件名去掉扩展名（去首尾空白），太短的（如 v.png）不认，
    免得把随手放的 v.png 误挂到恰好叫 v 的作者头上。"""
    nm = os.path.basename(name or "")
    stem = os.path.splitext(nm)[0].strip()
    return stem if len(stem) >= 4 else ""


# 号后面跟这些字符才算「同一个号的系列图」：`authorA 11i22i33 2.webp` → 号 `authorA`，
# `87172078840_.jpg` → 号 `87172078840`；不能直接 `startswith` 就认，
# 否则 `authorA2`、`abcdxxxx` 这种别的号会被误挂到 `authorA` / `abcd` 头上。
_LOOSE_SEP = " _-.(（#．·\u3000\t"


def _loose_match(stem, alias):
    s = os.path.normcase((stem or "").strip())
    a = os.path.normcase((alias or "").strip())
    if not s or not a or len(a) < 4:
        return False
    if s == a:
        return True
    return s.startswith(a) and len(s) > len(a) and s[len(a)] in _LOOSE_SEP


_PURE_SP_RE = re.compile(r"^[A-Za-z0-9_.\-]+$")


def _pure_name_keys(name):
    """纯图文件名里写着的「号」列表（用来判断多号共有 / 仅本号）。

    老下载器空格多号格式 `authorA 11i22i33 2.webp` / `authorB 1336779096 (1).jpg`
    → 前两段是号（第 3 段起是编号/记号 1j、2 之类，不算）；单号 `authorA (1).jpg`
    → 1 个号。带下划线的模板命名（`号_昵称_短id_文案`）不算多号。
    """
    stem = _undup_stem(os.path.splitext(os.path.basename(name or ""))[0])
    stem = TRAIL_RE.sub("", stem).strip()
    stem = META_TAIL_RE.sub("", stem).strip()
    stem = _dy_unwrap(stem)
    sp = [x.strip() for x in stem.split(" ") if x.strip()]
    if len(sp) >= 2 and all(_PURE_SP_RE.match(x) for x in sp):
        keys, seen = [], set()
        for x in sp:
            x = _dy_unwrap(x)
            if not x or len(x) <= 2 or not _idlike(x):
                continue
            nk = _norm_key(x)
            if nk in seen:
                continue
            seen.add(nk)
            keys.append(x)
            if len(keys) >= 2:
                return keys
        return keys
    if len(sp) == 1 and len(sp[0]) > 2 and _idlike(sp[0]):
        return [sp[0]]
    return []


def _pure_dir_keys(dirname):
    """目录名里写着的号：`[A][B][1j]` → ['A','B']（1~2 位记号不算号）；单号目录 → [号]。"""
    groups = re.findall(r"\[([^\[\]]{1,40})\]", dirname or "")
    keys, seen = [], set()
    for g in groups:
        k = _dy_unwrap(g).strip()
        if not k or len(k) <= 2 or not _idlike(k):
            continue
        nk = _norm_key(k)
        if nk in seen:
            continue
        seen.add(nk)
        keys.append(k)
    if not keys:
        k = _dy_unwrap(dirname).strip()
        if k and len(k) > 2 and _idlike(k):
            keys = [k]
    return keys


def _pure_links(author):
    """同人异号关联号（person_links 集合互联 → 整个同人组，不含自己）。"""
    a = (author or "").strip()
    if not a:
        return []
    try:
        conn = connect()
        try:
            grp = _person_group(conn, a)
        finally:
            conn.close()
    except Exception:                                      # noqa: BLE001
        return []
    na = _norm_key(a)
    return [x for x in grp if _norm_key(x) != na]


def _pure_dirs_for(who, idx):
    """号 → [(目录, 目录名原样)]：直接目录 + 多号目录 `[A][B]` 里算 B 的那些。"""
    out = list(idx.get(os.path.normcase(who), []))
    seen = {os.path.normcase(d) for d, _ in out}
    nw = _norm_key(who)
    for _k, lst in idx.items():
        for d, nm in lst:
            if not nm or "[" not in nm:
                continue
            nd = os.path.normcase(d)
            if nd in seen:
                continue
            if any(_norm_key(x) == nw for x in _pure_dir_keys(nm)):
                seen.add(nd)
                out.append((d, nm))
    return out


def _pure_build(a, key, now):
    """一个号的全部纯图（不过滤 scope），每条带 `s`：
    `mine` = 本号自己的（文件名里只有这一个号）；`shared` = 多号共有（文件名里有 ≥2 个号且含本号）；
    `other` = 同人异号关联号自己的（只有「全部」才显示，和作品 scope 的口径一致）。"""
    known, roots = set(), _root_paths()
    idx = _pure_dir_index()
    links = _pure_links(a)
    alias = {key}
    link_alias = {os.path.normcase(x) for x in links}
    dirs, seen_dir = [], set()       # [(目录, 目录名原样, 归属)]

    def _add(who, owner):
        for d, nm in _pure_dirs_for(who, idx):
            nd = os.path.normcase(d)
            if nd in seen_dir:
                continue
            seen_dir.add(nd)
            dirs.append((d, nm, owner))

    _add(a, "mine")
    try:
        conn = connect()
        for row in conn.execute("SELECT path FROM videos"):
            known.add(os.path.normcase(row["path"] or ""))
        for row in conn.execute("SELECT dy_id FROM profiles WHERE author=? OR lower(dy_id)=lower(?)", (a, a)):
            dk = (row["dy_id"] or "").strip()
            if len(dk) >= 4:
                alias.add(os.path.normcase(dk))
        for lk in links:
            _add(lk, "other")
            for row in conn.execute("SELECT dy_id FROM profiles WHERE author=? OR lower(dy_id)=lower(?)", (lk, lk)):
                dk = (row["dy_id"] or "").strip()
                if len(dk) >= 4:
                    link_alias.add(os.path.normcase(dk))
        # 老下载器的目录名可能是**昵称**或「昵称_号」，而作品键是号：光按目录名找，
        # 这些图就永远挂不到人头上。再把「这个号的作品所在目录」也算进来
        # （2026-11-19：89094492569 的 84 张图在 dyo\\89094492569，视频却挂在 Nnnnnn777_）。
        for who, owner in [(a, "mine")] + [(lk, "other") for lk in links]:
            # 另一个号的目录：`号 (N)_昵称_…` 的文件名第二段才是号，老下载器按号建了目录，
            # 作品却归在昵称键下 —— 按 douyin 列把那个目录也认回来。
            for row in conn.execute("SELECT DISTINCT douyin FROM videos WHERE author=? AND missing=0", (who,)):
                dk = (row["douyin"] or "").strip()
                if not dk:
                    continue
                for d, nm in idx.get(os.path.normcase(dk), []):
                    nd = os.path.normcase(d)
                    if nd not in seen_dir:
                        seen_dir.add(nd)
                        dirs.append((d, nm, owner))
            for row in conn.execute("SELECT DISTINCT path FROM videos WHERE author=? AND missing=0", (who,)):
                d = os.path.dirname(row["path"] or "")
                # 🔴 作品直接躺在**数据源根目录**下时（早期下载没建号目录），dirname 就是整个
                # root。拿它当「这个号的目录」会把根目录下一堆别人的杂图全挂上来
                # （2026-11-19 authorC 的纯图页混进 <下载目录> 的 31 张图）。
                if not d or os.path.normcase(d) in roots:
                    continue
                nd = os.path.normcase(d)
                if nd not in seen_dir:
                    seen_dir.add(nd)
                    dirs.append((d, os.path.basename(d), owner))
        conn.close()
    except Exception:                                      # noqa: BLE001
        pass

    norm_a = set(alias) | {key}
    norm_l = set(link_alias)

    def _classify(name, dir_keys, owner):
        """这张图对这个号算什么：shared / mine / other / ''（不属于，跳过）。"""
        keys, seen = [], set()
        for x in list(_pure_name_keys(name)) + list(dir_keys):
            nx = _norm_key(x)
            if nx and nx not in seen:
                seen.add(nx)
                keys.append(x)
        if len(keys) >= 2:
            # 多号共有：含本号才算本号的共有图；只含别的号的共有图不算（和作品 scope 一致）
            return "shared" if any(_norm_key(x) in norm_a for x in keys) else ""
        if keys:
            nk = _norm_key(keys[0])
            if nk in norm_a:
                return "mine"
            if nk in norm_l:
                return "other"
        return owner

    out, by_path = [], {}

    def _add_item(fp, nm, s_kind):
        nf = os.path.normcase(fp)
        if nf in known:
            return
        if nf in by_path:
            it = by_path[nf]
            rank = {"shared": 3, "mine": 2, "other": 1}
            if rank.get(s_kind, 0) > rank.get(it.get("s"), 0):
                it["s"] = s_kind
            return
        it = {"p": fp, "n": nm, "s": s_kind}
        by_path[nf] = it
        out.append(it)

    for d, dname, owner in dirs[:60]:
        dkeys = _pure_dir_keys(dname)
        try:
            names = sorted(os.listdir(d))
        except OSError:
            continue
        for nm in names:
            ext = os.path.splitext(nm)[1].lower()
            if ext not in IMG_EXT or _is_mat_name(nm):
                continue
            s_kind = _classify(nm, dkeys, owner)
            if s_kind:
                _add_item(os.path.join(d, nm), nm, s_kind)
    # 数据源根目录第一层直接散落的纯图：文件名里写着号（`1234567890.webp`、
    # `authorA 11i22i33 2.webp` → 多号共有），或「号 + 分隔符 + 系列名/编号」前缀。
    for nm, fp in _root_loose_imgs():
        stem = os.path.splitext(os.path.basename(nm))[0].strip()
        if len(stem) < 4:
            continue
        s_kind = _classify(nm, [], "")
        if not s_kind:
            if any(_loose_match(stem, al) for al in alias):
                s_kind = "mine"
            elif any(_loose_match(stem, al) for al in link_alias):
                s_kind = "other"
        if s_kind:
            _add_item(fp, nm, s_kind)
    # 按文件名里的数字自然排序：`… 2.webp` < `… 10.webp` < `…webp`
    out.sort(key=lambda x: [(0, int(t)) if t.isdigit() else (1, t.lower())
                            for t in re.split(r"(\d+)", x["n"] or "")])
    res = {"items": out, "n": len(out)}
    _PURE_CACHE.update(key=key, ts=now, res=res)
    return res


def pure_imgs(author, scope="all"):
    a = (author or "").strip()
    if not a:
        return {"items": [], "n": 0}
    key = os.path.normcase(a)
    now = time.time()
    if _PURE_CACHE["key"] == key and now - _PURE_CACHE["ts"] < 60:
        res = _PURE_CACHE["res"]
    else:
        res = _pure_build(a, key, now)
    scope = (scope or "all").lower()
    if scope not in ("all", "mine", "shared"):
        scope = "all"
    if scope == "all":
        return res
    items = [x for x in res["items"] if x.get("s") == scope]
    return {"items": items, "n": len(items), "scope": scope}


_PURE_ONLY = {"ts": 0.0, "res": None}


def _pure_only_authors():
    """只有图片、没有视频的号 → [(号, 图片数)]（60 秒缓存，按图片数倒序）。

    用户 2026-11-19：作者列表只看 videos，这些号在页面上**根本不存在**，
    纯图标签也就无从点进去。这里把 `<下载根>`（= 下载根的上一级）下
    「有图、库里没作品」的号补进作者列表，n=0、img=图片数。
    <下载目录> 的杂目录（testtmp / 听泉 / 新建文件夹）不算 —— 用户明确不要。
    """
    now = time.time()
    if _PURE_ONLY["res"] is not None and now - _PURE_ONLY["ts"] < _PURE_TTL:
        return _PURE_ONLY["res"]
    study = os.path.dirname((load_cfg().get("download_root") or "").rstrip("\\/"))
    bases = []
    for r in load_cfg().get("roots", []):
        p = (r.get("path") or "").strip()
        if p and os.path.isdir(p) and study and \
                os.path.normcase(p).startswith(os.path.normcase(study) + os.sep):
            bases.append(os.path.normcase(p))
    known, have, dyset = set(), set(), set()
    try:
        conn = connect()
        for row in conn.execute("SELECT path, COALESCE(douyin,'') douyin FROM videos"):
            known.add(os.path.normcase(row["path"] or ""))
            if row["douyin"]:
                dyset.add(os.path.normcase(row["douyin"]))
        for row in conn.execute("SELECT DISTINCT author FROM videos WHERE missing=0"):
            have.add(os.path.normcase(row["author"] or ""))
        conn.close()
    except Exception:
        pass

    def _ok(k):
        """目录名像不像一个抖音号（宁缺毋滥：宁可少列，也不把「封面」「_b」当作者）。"""
        return (3 <= len(k) <= 40 and not re.search(r"[\u4e00-\u9fff]", k)
                and re.search(r"[0-9A-Za-z]", k)
                and (k.isdigit() or not _is_junk_dir(k)))

    out = {}
    for key, dirs in _pure_dir_index().items():
        if key in have or key in dyset or not bases:
            continue
        for dp, nm in dirs:
            if not os.path.normcase(dp).startswith(tuple(bases)):
                continue
            name = _dy_unwrap(nm).strip()
            if not _ok(name):
                continue
            cnt, has_vid = 0, False
            try:
                with os.scandir(dp) as it:
                    for e in it:
                        if not e.is_file():
                            continue
                        ev = os.path.normcase(e.path)
                        if ev in known:
                            # 目录里已经有入库作品（视频/图文主图）→ 这个号在列表里
                            # 已有归属（视频的作者键），别再单列一条纯图号，否则
                            # 89094492569 会出现两次（视频挂在 Nnnnnn777_ 名下）。
                            if os.path.splitext(e.name)[1].lower() in VIDEO_EXT:
                                has_vid = True
                            continue
                        ext = os.path.splitext(e.name)[1].lower()
                        if ext not in IMG_EXT or _is_mat_name(e.name):
                            continue
                        cnt += 1
            except OSError:
                continue
            if has_vid:
                continue
            if cnt:
                out[name] = out.get(name, 0) + cnt
    # 数据源根目录第一层的散图（`authorA 11i22i33 2.webp`）也算进对应纯图号，
    # 否则作者列表还显示旧的 39 张，页面上看不到新放进去的那批。
    if out:
        loose = []
        for nm, _fp in _root_loose_imgs():
            stem = os.path.splitext(os.path.basename(nm))[0].strip()
            if len(stem) >= 4:
                loose.append(stem)
        for stem in loose:
            best = ""
            for name in out:
                if _loose_match(stem, name) and len(name) > len(best):
                    best = name
            if best:
                out[best] += 1
    res = sorted(out.items(), key=lambda x: (-x[1], x[0]))
    _PURE_ONLY.update(ts=now, res=res)
    return res


def raw_image_ok(fp):
    """「纯图」原图输出：路径必须落在某个数据源根目录之内 + 是图片扩展名。
    防止 /api/raw 被当任意文件读。"""
    if not fp:
        return None
    try:
        rp = os.path.realpath(fp)
    except OSError:
        return None
    if os.path.splitext(rp)[1].lower() not in IMG_EXT or not os.path.isfile(rp):
        return None
    ncase = os.path.normcase(rp)
    for r in load_cfg().get("roots", []):
        rt = (r.get("path") or "").strip()
        if not rt or not os.path.isdir(rt):
            continue
        base = os.path.normcase(os.path.realpath(rt))
        if ncase == base or ncase.startswith(base + os.sep):
            return rp
    return None


def q_author_links(author):
    """作者页头部的「同人异号」同级下拉数据（2026-11-18 改版：chips → 下拉框）。

    同人组 = person_links 沿关联边做传递闭包（BFS，封顶 60 个号防误链拖入大群）
    —— 组内**所有号（含当前号自己）都是同级**，从组里任何一号进去看到的都是
    同一份列表，只是选中项不同。下拉切换 = 跳那个号的主页。
    关联来源 = person_links（同名文件里共存过的号 + 用户手动加的，双向都查）。
    号自己没建档案时，按 dy_id / uid / short_id 反查一次 profile，只借来**展示**
    昵称（alias）；选它进的是号自己的主页，没资料就显示「空账号 · 待抓取」。
    """
    a = (author or "").strip()
    if not a:
        return {"current": a, "shared": 0, "items": []}
    conn = connect()
    # 传递闭包：把整条同人链拉平（A-B、B-C → A 也能看到 C；集合互联）
    seen = set(_person_group(conn, a, cap=60)) or {a}
    esc = _like_escape(a)
    shared = conn.execute(
        "SELECT COUNT(*) FROM videos WHERE alt_ids LIKE ? ESCAPE '\\'",
        (f'%"{esc}"%',)).fetchone()[0]
    # 旧号 → 当前 key。改号前那串号不是「另一个账号」，只是这个号的历史名字，
    # 列表里**不能占一项**（用户口径：同人异号只列真的两个号，新旧号名挂在其中一号上）。
    alias = _alias_map(conn)
    seen_keys = {_norm_key(x) for x in seen}
    items = []
    for b in sorted(seen):
        kb = _norm_key(b)
        tgt = alias.get(kb)
        if tgt and _norm_key(tgt) != kb and _norm_key(tgt) in seen_keys:
            continue                      # 折到组内的新号上：只作备注，不单列
        pb = get_profile(b, conn=conn) or {}
        if not pb:
            row = conn.execute(
                "SELECT author, nickname, avatar_file, sec_uid FROM profiles "
                "WHERE dy_id=? OR uid=? OR short_id=? LIMIT 1", (b, b, b)).fetchone()
            if row:
                pb = {"nickname": row["nickname"] or "", "avatar_file": row["avatar_file"] or "",
                      "sec_uid": row["sec_uid"] or "", "_alias": row["author"]}
        eb = _like_escape(b)
        n = conn.execute(
            "SELECT COUNT(*) FROM videos WHERE author=? OR alt_ids LIKE ? ESCAPE '\\'",
            (b, f'%"{eb}"%')).fetchone()[0]
        # 展示名：改过号的显示新抖音号，其次资料 dy_id，最后才是库内 key
        # （key 可能是文件名里的昵称槽，如 ovo；用户认的是抖音号）。
        # 选它仍进 key 自己的主页，作品不会丢。
        label = (pb.get("new_id") or pb.get("dy_id") or b).strip() or b
        # 旧号（两种记法都认）：old_id = key 已迁成新号；key 还是旧号时旧号就是 key 自己，
        # 新号记在 new_id（老路子）。展示时只跟「新号」比，重复就不写。
        oldid = (pb.get("old_id") or "").strip()
        if not oldid:
            nid = (pb.get("new_id") or "").strip()
            if nid and _norm_key(nid) != kb and _norm_key((pb.get("dy_id") or "").strip() or b) == kb:
                oldid = (pb.get("dy_id") or "").strip() or b
        shown = label or b
        if oldid and _norm_key(oldid) == _norm_key(shown):
            oldid = ""
        items.append({
            "id": b, "label": label if _norm_key(label) != _norm_key(b) else "",
            "old": oldid,
            "nickname": pb.get("nickname") or "",
            "avatar": pb.get("avatar_file") or "", "sec": bool(pb.get("sec_uid")),
            "alias": pb.get("_alias") or "", "n": n,
            "cur": kb == _norm_key(a),
        })
    conn.close()
    items.sort(key=lambda x: -x["n"])
    return {"current": a, "shared": shared, "items": items}


def del_video_record(vid):
    """播放页「删除」：本地文件（图文含整套素材 + bgm）进回收站 + 库记录清掉。

    文件走 send2trash 进回收站（可恢复）；环境不支持回收站才退回直接删除。
    fav / liked / history / coll_items 里指向它的记录一并清，免得列表里留幽灵；
    缩略图缓存同步删。作者档案、person_links 不动 —— 那是「人」的数据，不是这条作品的。
    """
    vid = (vid or "").strip()
    if not vid:
        return {"ok": False, "error": "缺 id"}
    conn = connect()
    row = conn.execute("SELECT id, path, album FROM videos WHERE id=?", (vid,)).fetchone()
    if not row:
        conn.close()
        return {"ok": False, "error": "记录不存在（可能已经删过）"}
    files = []
    if row["album"]:
        try:
            a = json.loads(row["album"])
            base = os.path.dirname(row["path"] or "")
            for f in a.get("files") or []:
                if f.get("f"):
                    files.append(os.path.join(base, f["f"]))
            if a.get("bgm"):
                files.append(os.path.join(base, a["bgm"]))
        except Exception:
            pass
    if row["path"]:
        files.append(row["path"])
    removed, failed = 0, []
    try:
        from send2trash import send2trash
    except Exception:
        send2trash = None
    for fp in files:
        if not fp or not os.path.isfile(fp):
            continue
        try:
            if send2trash:
                send2trash(fp)
            else:
                os.remove(fp)
            removed += 1
        except Exception as e:                                   # noqa: BLE001
            failed.append("%s: %s" % (os.path.basename(fp), e))
    conn.execute("DELETE FROM videos WHERE id=?", (vid,))
    conn.execute("DELETE FROM fav WHERE id=?", (vid,))
    conn.execute("DELETE FROM liked WHERE id=?", (vid,))
    conn.execute("DELETE FROM history WHERE id=?", (vid,))
    conn.execute("DELETE FROM coll_items WHERE vid=?", (vid,))
    conn.commit()
    conn.close()
    try:
        variant_purge(vid)
    except Exception:                                        # noqa: BLE001
        pass
    try:
        (THUMBS / ("%s.jpg" % vid)).unlink()
    except OSError:
        pass
    return {"ok": True, "removed": removed, "failed": failed}


def open_in_explorer(vid):
    """播放页「资源管理器里打开」：在 Windows 资源管理器里定位并选中这个本地文件。

    路径只按 id 从库里查，绝不信任前端传来的路径（本地服务也要防被当成任意文件打开器）。
    图文作品定位到主文件（videos.path）；文件已移走/删除就明确报错，别静默打开空文件夹。
    """
    vid = (vid or "").strip()
    if not vid:
        return {"ok": False, "error": "缺 id"}
    conn = connect()
    try:
        row = conn.execute("SELECT path FROM videos WHERE id=?", (vid,)).fetchone()
    finally:
        conn.close()
    if not row or not row["path"]:
        return {"ok": False, "error": "这条作品没有本地路径（可能是线上作品）"}
    fp = row["path"]
    if not os.path.isfile(fp):
        return {"ok": False, "error": "本地文件已不存在（可能已移走或删除）"}
    try:
        if os.name == "nt":
            subprocess.Popen(["explorer", "/select,", os.path.normpath(fp)])
        elif sys.platform == "darwin":
            subprocess.Popen(["open", "-R", fp])
        else:
            subprocess.Popen(["xdg-open", os.path.dirname(fp)])
    except Exception as e:                                       # noqa: BLE001
        return {"ok": False, "error": "打开失败：%s" % e}
    return {"ok": True, "path": fp}


def del_videos(ids):
    """作者页「批量删除」：一批作品按单条删除的口径处理（文件进回收站 + 库记录清掉）。

    逐条复用 del_video_record —— 图文整套素材（图/视频段/bgm）、fav/liked/history/
    coll_items 的清理、缩略图缓存都在那儿，批量再写一遍只会跟单条分叉。
    一条失败不影响其它条，失败原因按 id 收进 errors 回给前端；
    「记录不存在」不算失败（可能别处已经删过、或用户连点了两下）。
    """
    ids = [str(x or "").strip() for x in (ids or [])]
    ids = [x for x in ids if x]
    if not ids:
        return {"ok": False, "error": "缺 ids"}
    out = {"ok": True, "deleted": 0, "removed": 0, "failed": [], "errors": []}
    for vid in ids:
        try:
            r = del_video_record(vid)
        except Exception as e:                                   # noqa: BLE001
            out["failed"].append(vid)
            out["errors"].append("%s: %s" % (vid, e))
            continue
        if not r.get("ok"):
            if "不存在" in str(r.get("error") or ""):
                continue
            out["failed"].append(vid)
            out["errors"].append("%s: %s" % (vid, r.get("error")))
            continue
        out["deleted"] += 1
        out["removed"] += int(r.get("removed") or 0)
        # 文件没进成回收站（占用/权限）：库记录已经清了，这条要如实报出来
        if r.get("failed"):
            out["failed"].append(vid)
            out["errors"].extend("%s: %s" % (vid, x) for x in r["failed"])
    return out


# ---------------------------------------------------------------- 整号删除
# 作者页右上角「删除」：作品文件进回收站 + 库记录全清（这个人的所有痕迹）。
# 文件**一定**走回收站（可还原），绝不直接 unlink —— 这是不可逆操作的最后一道保险。
_AUTHOR_DEL_LOCK = threading.Lock()

FO_DELETE = 3
FOF_SILENT = 0x0004
FOF_NOCONFIRMATION = 0x0010
FOF_ALLOWUNDO = 0x0040
FOF_NOERRORUI = 0x0400


class _SHFILEOPSTRUCTW(ctypes.Structure):
    _fields_ = [
        ("hwnd", wintypes.HWND),
        ("wFunc", wintypes.UINT),
        ("pFrom", wintypes.LPCWSTR),
        ("pTo", wintypes.LPCWSTR),
        ("fFlags", wintypes.WORD),
        ("fAnyOperationsAborted", wintypes.BOOL),
        ("hNameMappings", ctypes.c_void_p),
        ("lpszProgressTitle", wintypes.LPCWSTR),
    ]


def _recycle_one(path):
    """单个路径丢回收站。返回 (ok, 错误说明)。"""
    if "\x00" in path:
        # 路径里带空字符：任何 os.stat / SHFileOperation 都会 ValueError，
        # 直接在调用前拦下来报给用户，别让整个删除接口 500（2026-11-19）
        return False, "路径含空字符，已跳过：%r" % path
    try:
        if not os.path.exists(path):
            return True, ""                      # 已经不在了，不算失败
    except (OSError, ValueError):
        return False, "路径不可访问，已跳过：%r" % path
    # pFrom 是「\0 分隔 + 双 \0 结尾」的列表。
    # **不能**直接 op.pFrom = src：ctypes 把 str 转成 wchar 指针时只拷到第一个
    # \0 为止（实测 len(pFrom)==1），多条路径会被静默截成一条（只删掉第一个，
    # 其余原样留着却报成功）。必须自己建缓冲区再 cast。
    src = path + "\0\0"
    buf = ctypes.create_unicode_buffer(src)
    op = _SHFILEOPSTRUCTW()
    op.hwnd = None
    op.wFunc = FO_DELETE
    op.pFrom = ctypes.cast(buf, wintypes.LPCWSTR)
    op.pTo = None
    op.fFlags = FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_SILENT | FOF_NOERRORUI
    try:
        rc = ctypes.windll.shell32.SHFileOperationW(ctypes.byref(op))
    except Exception as e:                                     # noqa: BLE001
        return False, "回收站调用失败（%s）：%s" % (e, path)
    if rc != 0 or op.fAnyOperationsAborted:
        return False, "回收站失败（错误码 %s）：%s" % (rc, path)
    return True, ""


def _send_to_recycle(paths):
    """把文件/目录丢进 **Windows 回收站**（右键删除同效果，可还原）。

    为什么不用 send2trash：本机 pip 装不上（无外网源）。用 ctypes 直接调
    shell32.SHFileOperationW + FOF_ALLOWUNDO，进程内完成、不弹窗、不需要子进程，
    中文/括号/`·` 路径都走 Unicode(PyUNICODE)，不会被引号或 ANSI 搞散。
    返回 (成功数, 失败列表)。**失败不退回 os.remove** —— 宁可留着也不能悄悄永久删。

    **逐个调用**而不是一次传一批：SHFileOperationW 一批里有一个失败（占用/权限）
    就整批回滚，还分不清是谁失败；逐个来才能如实报「哪几个没进回收站」。
    """
    n, fails = 0, []
    for p in paths:
        if not p:
            continue
        ok, why = _recycle_one(p)
        if ok:
            n += 1
        elif why:
            fails.append(why)
    return n, fails


def _video_files_of(row):
    """一条作品记录涉及的所有文件：图文素材 + bgm + 主文件"""
    out = []
    if row["album"]:
        try:
            a = json.loads(row["album"])
            base = os.path.dirname(row["path"] or "")
            for f in (a.get("files") or []):
                if f.get("f"):
                    out.append(os.path.join(base, f["f"]))
            if a.get("bgm"):
                out.append(os.path.join(base, a["bgm"]))
        except Exception:                                      # noqa: BLE001
            pass
    if row["path"]:
        out.append(row["path"])
    return out


def _author_dirs(author, prof):
    """这个账号在数据源根下的文件夹（名字**严格**等于号 / 带壳的号）。

    只认精确名，绝不做模糊匹配 —— 删号是破坏性操作，宁可漏一个目录，
    也不能把别人的目录（或数据源根）当成他的删掉。
    """
    names = set()
    prof = dict(prof) if prof else {}
    for v in (author, prof.get("dy_id"), prof.get("new_id")):
        v = (v or "").strip()
        if v:
            names.add(v)
            names.add(_dy_wrap(v))
    names.discard("")
    hits = []
    for root in _all_roots():
        try:
            for d in os.listdir(root):
                if d in names and os.path.isdir(os.path.join(root, d)):
                    hits.append(os.path.join(root, d))
        except (OSError, ValueError):
            continue
    return hits


def author_delete_plan(author):
    """删号前的清单（只读）：多少作品、多少文件、哪些目录。前端拿它做确认弹窗。"""
    a = (author or "").strip()
    if not a:
        return {"ok": False, "error": "缺作者"}
    conn = connect()
    try:
        prof = conn.execute("SELECT * FROM profiles WHERE author=?", (a,)).fetchone()
        rows = conn.execute(
            "SELECT id, path, album FROM videos WHERE author=?", (a,)).fetchall()
    finally:
        conn.close()
    dirs = _author_dirs(a, prof)
    dirpre = [os.path.normcase(d).rstrip("\\/") + os.sep for d in dirs]
    files, seen = [], set()
    for r in rows:
        for fp in _video_files_of(r):
            k = os.path.normcase(fp)
            if k and k not in seen:
                seen.add(k)
                files.append(fp)
    loose = [f for f in files
             if not any(os.path.normcase(f).startswith(p) for p in dirpre)]
    loose = [f for f in loose if os.path.isfile(f)]
    size = 0
    try:
        for d in dirs:
            for dp, _, fs in os.walk(d):
                for fn in fs:
                    try:
                        size += os.path.getsize(os.path.join(dp, fn))
                    except OSError:
                        pass
        for f in loose:
            try:
                size += os.path.getsize(f)
            except OSError:
                pass
    except Exception:                                          # noqa: BLE001
        pass
    return {"ok": True, "author": a, "videos": len(rows), "files": len(files),
            "loose": len(loose), "dirs": dirs, "bytes": size,
            "nickname": (prof["nickname"] if prof else "") or "",
            "linked": [r["b"] if r["a"] == a else r["a"] for r in _author_links(a)]}


def _author_links(a):
    """跟这个号绑在一起的其它号（同人异号），删号时要一起断掉"""
    conn = connect()
    try:
        return [dict(r) for r in conn.execute(
            "SELECT a, b FROM person_links WHERE a=? OR b=?", (a, a))]
    finally:
        conn.close()


def author_delete(author):
    """删掉这个账号的**全部**相关：文件进回收站 + 所有库记录。

    清的范围：videos（含缩略图）、profiles、person_links、followed、
    liked/fav（按 info 里的 author_key 认）、history/coll_items/chash（按作品）、
    dirs 缓存（不然扫描还以为目录枚举过）。
    返回逐项计数，前端照着报给用户。
    """
    a = (author or "").strip()
    if not a:
        return {"ok": False, "error": "缺作者"}
    with _AUTHOR_DEL_LOCK:
        conn = connect()
        try:
            prof = conn.execute("SELECT * FROM profiles WHERE author=?", (a,)).fetchone()
            rows = conn.execute(
                "SELECT id, path, album, aweme FROM videos WHERE author=?", (a,)).fetchall()
            vids = [r["id"] for r in rows]
            awemes = set()
            for r in rows:
                awemes |= _aweme_forms((r["aweme"] or "").strip())
            dirs = _author_dirs(a, prof)
            dirpre = [os.path.normcase(d).rstrip("\\/") + os.sep for d in dirs]
            loose = []
            for r in rows:
                for fp in _video_files_of(r):
                    if not os.path.isfile(fp):
                        continue
                    if any(os.path.normcase(fp).startswith(p) for p in dirpre):
                        continue                      # 跟着目录整体走
                    if fp not in loose:
                        loose.append(fp)
        finally:
            conn.close()

        # 转码压缩版本（data/variants/<id>/）不在这位作者的目录里，按作品 id 一并清掉
        for _vid in vids:
            try:
                variant_purge(_vid)
            except Exception:                                # noqa: BLE001
                pass

        # ① 文件进回收站：先整目录，再目录外的散文件
        moved, failed = 0, []
        if dirs:
            n, fail = _send_to_recycle(dirs)
            moved += n
            failed += fail
        if loose:
            n, fail = _send_to_recycle(loose)
            moved += n
            failed += fail
            # 散文件的父目录名如果**就是**这个号（嵌套存放，_author_dirs 只认数据源根第一层，
            # 所以 `dy4\某某\3_xx\[12120122.]` 这种找不到），删完空了就顺手把空壳也丢了，
            # 别在树里留一堆以已删账号命名的空文件夹。目录里还有别人的东西就跳过。
            for d in {os.path.dirname(p) for p in loose}:
                try:
                    if _dy_unwrap(os.path.basename(d.rstrip("\\/"))) != _dy_unwrap(a):
                        continue
                    if os.path.isdir(d) and not os.listdir(d):
                        n, fail = _send_to_recycle([d])
                        moved += n
                        failed += fail
                except (OSError, ValueError):
                    continue
        # 头像也一起（这个人都不在了，头像没意义）
        ava = (prof["avatar_file"] if prof else "") or ""
        if ava:
            ap = ava if os.path.isabs(ava) else str(AVA_DIR / os.path.basename(ava))
            if os.path.isfile(ap):
                n, fail = _send_to_recycle([ap])
                moved += n
                failed += fail

        # ② 库记录（一个事务，要么全清要么不动）
        st = {}
        conn = connect()
        try:
            with conn:
                for v in vids:
                    conn.execute("DELETE FROM history WHERE id=?", (v,))
                    conn.execute("DELETE FROM coll_items WHERE vid=?", (v,))
                    conn.execute("DELETE FROM liked WHERE id=?", (v,))
                    conn.execute("DELETE FROM fav WHERE id=?", (v,))
                st["videos"] = conn.execute(
                    "DELETE FROM videos WHERE author=?", (a,)).rowcount
                st["profiles"] = conn.execute(
                    "DELETE FROM profiles WHERE author=?", (a,)).rowcount
                st["links"] = conn.execute(
                    "DELETE FROM person_links WHERE a=? OR b=?", (a, a)).rowcount
                try:
                    st["unlinks"] = _clear_author_unlinks(conn, a)
                except Exception:                              # noqa: BLE001
                    st["unlinks"] = 0
                try:
                    st["sigs"] = conn.execute(
                        "DELETE FROM profile_sigs WHERE author=?", (a,)).rowcount
                except Exception:                          # noqa: BLE001
                    st["sigs"] = 0
                st["followed"] = conn.execute(
                    "DELETE FROM followed WHERE author=?", (a,)).rowcount
                # 喜欢/收藏是按作品 id 记的，info 里带 author_key：两个都扫
                like_ids = []
                for r in conn.execute("SELECT id, info FROM liked "
                                      "UNION ALL SELECT id, info FROM fav"):
                    try:
                        inf = json.loads(r["info"] or "{}")
                    except Exception:                          # noqa: BLE001
                        continue
                    if a in ((inf.get("author_key") or "").strip(),
                             (inf.get("author") or "").strip()):
                        like_ids.append(r["id"])
                for lid in set(like_ids):
                    conn.execute("DELETE FROM liked WHERE id=?", (lid,))
                    conn.execute("DELETE FROM fav WHERE id=?", (lid,))
                st["marks"] = len(set(like_ids))
                # chash / dirs：按真实路径清（Python 里比，别用 LIKE —— 路径里的
                # `[` `_` `%` 在 LIKE 里都是通配符，转义很容易漏）
                paths = [r["path"] for r in rows if r["path"]]
                ch = 0
                for i in range(0, len(paths), 400):
                    chunk = paths[i:i + 400]
                    qs = ",".join("?" * len(chunk))
                    ch += conn.execute(
                        "DELETE FROM chash WHERE path IN (%s)" % qs, chunk).rowcount
                st["chash"] = ch
                dpre = [os.path.normcase(d).rstrip("\\/") for d in dirs]
                kill = []
                for r in conn.execute("SELECT path FROM dirs"):
                    p = os.path.normcase(r["path"] or "").rstrip("\\/")
                    if any(p == d or p.startswith(d + os.sep) for d in dpre):
                        kill.append(r["path"])
                for p in kill:
                    conn.execute("DELETE FROM dirs WHERE path=?", (p,))
                st["dirs_cache"] = len(kill)
        finally:
            conn.close()

        # ③ 缓存失效：归档判重、作者索引、缩略图
        arch_touch()
        # 「刚下过」登记也清掉 —— 不然删完再下同一作品会被当成重复挡回去
        for form in awemes:
            _DL_DONE.pop(form, None)
        _AUTH_IDX["t"] = 0.0
        _AUTH_IDX["m"] = {}
        for v in vids:
            try:
                (THUMBS / ("%s.jpg" % v)).unlink()
            except (OSError, ValueError):
                pass
        try:
            analyze_db()
        except Exception:                                      # noqa: BLE001
            pass
        print("[del] 删除账号 %s：作品 %s 条、目录 %s 个、回收站 %s 项"
              % (a, st.get("videos", 0), len(dirs), moved), flush=True)
        return {"ok": True, "author": a, "moved": moved, "failed": failed,
                "dirs": dirs, "rows": st}


def clear_author_profile(author):
    a = (author or "").strip()
    if not a:
        return 0
    conn = connect()
    n = conn.execute("DELETE FROM profiles WHERE author=?", (a,)).rowcount
    try:
        conn.execute("DELETE FROM profile_sigs WHERE author=?", (a,))
    except Exception:                                      # noqa: BLE001
        pass
    conn.commit()
    conn.close()
    return n


def q_used_roots(author="", scope="all"):
    """作品实际所在的「数据源根目录」分布（videos.root），只回有作品的根（n>0）。

    作者页根目录下拉的选项来源：不读配置里写死的 roots（空数据源/已删目录不该占位），
    而是按已入库作品实时统计 —— 归档根（_dl_ensure_root 后加的）、后加的其它根、
    库里残留的老根名都能自动出现；按作品数倒序。
    带 author 时按作者页同一套 scope（all/mine/shared）只统计这个号的作品，
    下拉里不会出现「这个号根本没有作品的根」。也一并忽略其它筛选条件（文件名/关键字等），
    选项集合稳定不抖。
    """
    a = (author or "").strip()
    sc = (scope or "all").lower()
    if sc not in ("all", "mine", "shared"):
        sc = "all"
    where = ["v.missing=0", "COALESCE(v.root,'') <> ''"]
    args = []
    if a:
        if sc == "mine":
            where.append("v.author = ? AND (v.alt_ids IS NULL OR v.alt_ids = '')")
            args.append(a)
        elif sc == "shared":
            where.append("v.alt_ids LIKE ? ESCAPE '\\'")
            args.append(f'%"{_like_escape(a)}"%')
        else:
            # 和 q_items 的 author + scope=all 完全一致：本号 + 共有 + 同人组关联号
            like = f'%"{_like_escape(a)}"%'
            conds, cargs = ["v.author = ?", "v.alt_ids LIKE ? ESCAPE '\\'"], [a, like]
            conn0 = connect()
            try:
                for x in _person_group(conn0, a):
                    if _norm_key(x) == _norm_key(a):
                        continue
                    conds.append("v.author = ?")
                    cargs.append(x)
            except Exception:                             # noqa: BLE001
                pass
            finally:
                conn0.close()
            where.append("(" + " OR ".join(conds) + ")")
            args += cargs
    conn = connect()
    try:
        rows = conn.execute(
            "SELECT v.root AS root, COUNT(*) AS n FROM videos v WHERE "
            + " AND ".join(where)
            + " GROUP BY v.root ORDER BY n DESC, v.root", args).fetchall()
    finally:
        conn.close()
    return {"ok": True, "roots": [{"root": r["root"], "n": r["n"]} for r in rows]}


def q_author_info(author):
    """作者页头部资料的独立来源。

    以前头部资料从作品列表第一条里借（S.list[0]），结果「仅本号」筛出 0 条时
    整块信息跟着消失、切到没作品的关联号时还挂着上一个人的资料。
    现在主页头部永远单独取：profile 平铺字段 + 本号/共有作品数 + 关注状态。
    没资料的号返回 profile=null（前端显示「空账号 · 待抓取」）。
    """
    a = (author or "").strip()
    conn = connect()
    p = get_profile(a, conn=conn) or {}
    # 历史签名集：被更新掉的旧签名（ts 倒序，不设上限。当前签名在 signature 里）
    sig_hist = []
    try:
        for r in conn.execute(
                "SELECT sig, ts FROM profile_sigs WHERE author=? ORDER BY ts DESC, sig",
                (a,)):
            sg = (r["sig"] or "").strip()
            if sg and sg != (p.get("signature") or "").strip():
                sig_hist.append({"sig": r["sig"], "ts": r["ts"] or 0})
    except Exception:                                      # noqa: BLE001
        sig_hist = []
    own = conn.execute(
        "SELECT COUNT(*) FROM videos WHERE missing=0 AND author=?", (a,)).fetchone()[0]
    esc = _like_escape(a)
    shared = conn.execute(
        "SELECT COUNT(*) FROM videos WHERE missing=0 AND alt_ids LIKE ? ESCAPE '\\'",
        (f'%"{esc}"%',)).fetchone()[0]
    fwed = conn.execute("SELECT 1 FROM followed WHERE author=?", (a,)).fetchone() is not None
    conn.close()
    it = {
        "author": a,
        "nickname": p.get("nickname") or "",
        "avatar_file": p.get("avatar_file") or "",
        "dy_id": p.get("dy_id") or "",
        "new_id": p.get("new_id") or "",
        # 改号前的旧号（key 已是新号）：只作备注，页面挂「旧号 XXXX」徽章用
        "old_id": p.get("old_id") or "",
        "uid": p.get("uid") or "",
        "sec_uid": p.get("sec_uid") or "",
        "signature": p.get("signature") or "",
        "sig_hist": sig_hist,
        "follower": p.get("follower") or 0,
        "following": p.get("following") or 0,
        "likes": p.get("likes") or 0,
        "works": p.get("works") or 0,
        "ip_loc": p.get("ip_loc") or "",
        "age": p.get("age") or 0,
        "gender": p.get("gender") or "",
        "city": p.get("city") or "",
        "bg": p.get("bg") or "",
        "verify": p.get("verify") or "",
        "school": p.get("school") or "",
        "cover_color": p.get("cover_color") or "",
        "live": p.get("live") or 0,
        # 私密账号：接口 user.secret=1（special_state=4）。0 作品是正常现象 ——
        # 没关注看不到内容，所以「库里视频数 > 接口作品数」不矛盾（2026-11-19 110577515.）
        "secret": 1 if p.get("secret") else 0,
        "gone": bool(p.get("gone")),
        "fail": bool(p.get("fail")),
        "fail_reason": p.get("fail_reason") or "",
        "review": bool(p.get("review")),
        "review_reason": p.get("review_reason") or "",
        "nf": bool(p.get("nf")),
        "note": p.get("note") or "",
        "profile_at": p.get("updated_at") or 0,
        "has_profile": bool(p),
        "own": own,
        "shared": shared,
        "followed": fwed,
    }
    # 「抖音号」展示口径：改过号的账号显示新号（new_id），
    # 没改过的与卡片一致：文件名号 > 资料 dy_id > 作者 key 本身
    it["show_dy"] = it["new_id"] or it["dy_id"] or a
    return it


# ---------------- 找同源作者（文件夹级比对，转 Drecall /api/folder_match） ----------------
# 一个抖音号在磁盘上就是一个目录（`<下载根>/<号>/`）。两个人（或同一个人的
# 两个号）互相搬运作品时，两个目录里会有一批**逐帧高度重合**的文件 —— Drecall 早就有
# 这个能力（`/api/folder_match`：「给一个文件夹，找出库里和它多处相似的其它文件夹」，
# 原来给桌面版 sortFile 找同源文件夹用的）。这里只是把「作者 → 目录」接上去，
# 再把命中的目录翻回「这是库里的哪个号」。
#
# 口径提醒：同源 ≠ 同人。搬运号、二创号、同一个人的小号都会命中，所以结果只做
# **候选展示**，要不要并进「同人异号」由人点（复用 /api/dy/author/link 那条手动关联）。

def _drecall_json(path, payload, timeout=180):
    """POST 一段 JSON 给 Drecall（folder_match 系列都是 JSON 入参）。"""
    c = drecall_cfg()
    base = str(c["base"]).rstrip("/")
    req = urllib.request.Request(
        base + path,
        data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
        headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=float(timeout)) as r:
        return json.loads(r.read().decode("utf-8"))


def _dir_guess_id(name):
    """目录名 → 它像哪个抖音号（不查库，纯猜）。

    目录名就是号本身（含尾下划线、点号，`[Liiuuu_]` 只是壳），多号目录/重名目录
    才需要剥：`[A][B]` 取 A（`_dy_unwrap` 已处理）、`Liiuuu_ (1)` 去掉重名后缀、
    `A B` 空格分段取第一段（和 parse_media 的口径一致）。中文名一律不当号。
    """
    s = _dy_unwrap((name or "").strip())
    s = re.sub(r"\s*\(\d+\)\s*$", "", s)
    if " " in s:
        s = s.split(" ")[0]
    if not s or len(s) > 40 or re.search(r"[\u4e00-\u9fff]", s):
        return ""
    return s if re.match(r"^[A-Za-z0-9_.\-]+$", s) else ""


def author_dirs(author):
    """一个号在磁盘上的目录候选：[{dir, n}]（n = 库里挂在这个目录下的作品数）。

    首选 videos.path 的父目录（最权威：就是归档规则算出来的那个目录）；一个号散在
    多个 root 时全列出来，按作品数降序 —— 前端可以切。
    本号**一条作品都没有**（纯图号 / 空账号）时退回目录索引（`_pure_dir_index`，
    按目录名认号，depth≤3）。那个索引首次要 walk 全盘，所以只在真没作品时才碰。
    """
    a = (author or "").strip()
    if not a:
        return []
    cnt = {}
    conn = connect()
    try:
        for r in conn.execute("SELECT path FROM videos WHERE missing=0 AND author=?", (a,)):
            d = os.path.dirname(r["path"] or "")
            if d:
                k = os.path.normcase(d)
                # 键用 normcase 去重，值存**原始大小写**的路径：
                # normcase 会把 authorA 变成 authora，Windows 能打开但显示/复制都难看
                if k in cnt:
                    cnt[k]["n"] += 1
                else:
                    cnt[k] = {"dir": d, "n": 1}
    finally:
        conn.close()
    out = {}
    for k, v in cnt.items():
        out[k] = v
    if not out:
        for dp, _nm in (_pure_dir_index().get(os.path.normcase(a)) or []):
            out.setdefault(os.path.normcase(dp), {"dir": dp, "n": 0})
    rows = list(out.values())
    rows.sort(key=lambda x: -x["n"])
    for x in rows:
        x["name"] = os.path.basename(x["dir"]) or x["dir"]
    return rows


def author_same(params):
    """「找同源作者」：作者目录 → Drecall 文件夹比对 → 命中的其它目录翻回号。

    入参（GET/POST 都认，都是可选的）：
      author    作者 key（库里那个号）；没有就按 sec_uid / douyin 反查
      sec_uid   线上主页地址里的那串（油猴从 /user/<sec_uid> 拿得到）
      douyin    抖音号（人工补全里那个）
      dir       指定要比对的目录（作者有多个目录时前端切换用）
      min_score 相似度下限，默认 0.90（Drecall 侧默认 0.82 偏松，找同源作者会串味）
      min_files 至少几个文件在这两个目录里对上了，默认 2（1 = 只一条也算）
      limit     最多回多少个候选目录，默认 30

    只读：不改索引、不动磁盘、不写库。
    """
    def g(k, d=""):
        v = params.get(k)
        if isinstance(v, (list, tuple)):
            v = v[0] if v else ""
        return str(v if v is not None else d).strip()

    author = g("author")
    sec = g("sec_uid")
    dy = g("douyin")
    conn = connect()
    try:
        if not author and sec:
            row = conn.execute(
                "SELECT author FROM profiles WHERE COALESCE(sec_uid,'')=? LIMIT 1",
                (sec,)).fetchone()
            author = (row["author"] if row else "") or ""
        if not author and dy:
            row = conn.execute(
                "SELECT author FROM profiles WHERE dy_id=? COLLATE NOCASE OR "
                "new_id=? COLLATE NOCASE OR author=? COLLATE NOCASE LIMIT 1",
                (dy, dy, dy)).fetchone()
            author = (row["author"] if row else "") or ""
        if not author and dy:
            row = conn.execute(
                "SELECT author FROM videos WHERE douyin=? COLLATE NOCASE LIMIT 1",
                (dy,)).fetchone()
            author = (row["author"] if row else "") or ""
    finally:
        conn.close()
    if not author:
        return {"ok": False, "error": "库里没有这个号（先把它下载几条作品、或先补全资料）",
                "code": "nofound"}

    # 昵称（给油猴「投给」主列表显示用；纯本地读，顺带回来不另发请求）
    nick = ""
    try:
        _c2 = connect()
        try:
            _r2 = _c2.execute("SELECT nickname FROM profiles WHERE author=? LIMIT 1",
                              (author,)).fetchone()
            nick = ((_r2["nickname"] if _r2 else "") or "").strip()
        finally:
            _c2.close()
    except Exception:                                      # noqa: BLE001
        nick = ""

    dirs = author_dirs(author)
    if not dirs:
        return {"ok": False, "author": author, "nickname": nick, "dirs": [],
                "error": "这个号在磁盘上还没落到一个目录里（作品可能直接摊在数据源根下）",
                "code": "nodir"}

    want = g("dir")
    use = dirs[0]["dir"]
    if want:
        nw = os.path.normcase(os.path.normpath(want))
        for x in dirs:
            if os.path.normcase(os.path.normpath(x["dir"])) == nw:
                use = x["dir"]
                break
    if not os.path.isdir(use):
        return {"ok": False, "author": author, "dirs": dirs,
                "error": "目录不在了（可能被移动/删除）：%s" % use, "code": "nodir"}

    def num(k, dv, lo, hi):
        try:
            v = float(g(k) or dv)
        except ValueError:
            v = float(dv)
        return max(lo, min(hi, v))

    # probe=1：只解析「这个号 / 目录在哪」，不跑比对。
    # 油猴在抖音主页点按钮时用：它只要一个「跳哪个作者页」的答案，几秒的全库扫描
    # 留给本地页面（那边有进度提示），别让人盯着抖音页面白等。
    if g("probe") in ("1", "true", "yes"):
        return {"ok": True, "author": author, "nickname": nick, "dir": use, "dirs": dirs,
                "probe": True, "files": 0, "queried": 0, "candidates": [], "total": 0}

    min_score = num("min_score", 0.90, 0.5, 0.999)
    min_files = int(num("min_files", 2, 1, 20))
    limit = int(num("limit", 30, 1, 100))

    t0 = time.time()
    # 先让它把新归档的作品收进索引（没变动 ~1s），再比 —— 刚下下来的目录还没索引会漏
    idx = drecall_index()
    try:
        res = _drecall_json("/api/folder_match", {
            "dir": use,
            "recursive": False,
            "kind": "",
            "min_score": min_score,
            "min_files": min_files,
            "topk": 60,
            "max_q": 12,
            "limit": limit,
            "evidence_per_dir": 8,
            "encode_missing": True,
        }, timeout=240)
    except urllib.error.HTTPError as e:
        try:
            detail = e.read().decode("utf-8", "ignore")[:200]
        except Exception:                                  # noqa: BLE001
            detail = ""
        return {"ok": False, "author": author, "dir": use, "dirs": dirs,
                "error": "Drecall 说：%s" % (detail or e.reason), "code": "drecall"}
    except Exception as e:                                 # noqa: BLE001
        return {"ok": False, "author": author, "dir": use, "dirs": dirs,
                "error": "连不上 Drecall（%s）—— 那边服务是不是没开？" % str(e)[:120],
                "code": "drecall"}

    cands = res.get("candidates") or []
    # 候选目录里会混进**数据源根目录本身**（<下载目录>）和配置里排除的中转站
    # （temp_dy）—— 根目录不是「某个号的目录」（MEMORY 第 16 条同一条口径），
    # 列出来只会让人以为「有个号叫 <下载目录>」。根下那些散文件本来也没号。
    roots_nc = set()
    excl_nc = []
    for r in (load_cfg().get("roots") or []):
        rp = (r.get("path") or "").strip()
        if rp:
            roots_nc.add(os.path.normcase(os.path.normpath(rp)))
        for x in (r.get("exclude") or []):
            x = (x or "").strip()
            if x:
                excl_nc.append(os.path.normcase(os.path.normpath(x)) + os.sep)

    def _cand_ok(d):
        nc = os.path.normcase(os.path.normpath(d or ""))
        if not nc or nc in roots_nc:
            return False
        if any((nc + os.sep).startswith(ex) for ex in excl_nc):
            return False
        return True

    cands = [c for c in cands if _cand_ok(c.get("dir"))]

    # 候选目录 → 库里的号：扫一遍库（8.7 万行，~0.2s），按目录前缀归堆。
    # 不用 LIKE 逐个查：SQLite 的 path 没索引，50 条 OR 也是一次全表扫，还不如一次读完。
    prefixes = []
    for c in cands:
        d = os.path.normcase(os.path.normpath(c.get("dir") or ""))
        if d:
            prefixes.append((d + os.sep, c))
    by_author = {}      # author -> {"n": 文件数, "dirs": set()}
    dir_hit = {}        # 候选目录 normcase -> {author: n}
    if prefixes:
        conn = connect()
        try:
            for r in conn.execute("SELECT path, author FROM videos WHERE missing=0"):
                np_ = os.path.normcase(r["path"] or "")
                if not np_:
                    continue
                au = r["author"]
                # author 为 NULL（库里 102 行：<下载目录> 根下没识别出号的散文件）
                # 绝不能当键：后面 os.path.normcase(None) 直接炸「expected str…not NoneType」
                if not au:
                    continue
                for pre, c in prefixes:
                    if np_.startswith(pre):
                        k = os.path.normcase(os.path.normpath(c.get("dir") or ""))
                        m = dir_hit.setdefault(k, {})
                        m[au] = m.get(au, 0) + 1
                        break
        finally:
            conn.close()

    # 同人异号整组（用来标「已关联」）：集合互联，隔着中间号也算关联
    linked = set()
    conn = connect()
    try:
        for x in _person_group(conn, author):
            if _norm_key(x) != _norm_key(author):
                linked.add(_norm_key(x))
        profs = {}
        for r in conn.execute(
                "SELECT author, nickname, dy_id, new_id, old_id, avatar_file, sec_uid, "
                "works, gone, fail FROM profiles"):
            profs[os.path.normcase(r["author"] or "")] = r
    finally:
        conn.close()

    base = str(drecall_cfg()["base"]).rstrip("/")
    out = []
    for c in cands:
        d = c.get("dir") or ""
        k = os.path.normcase(os.path.normpath(d))
        hits = dir_hit.get(k) or {}
        guess = _dir_guess_id(c.get("name") or os.path.basename(d))
        # 目录名猜出来的号只有在库里真有这个 key 时才算数（防「目录名是昵称」）
        uniq = sorted(hits.items(), key=lambda kv: -kv[1])
        authors = []
        for an, n in uniq[:4]:
            if not an:
                continue
            p = profs.get(os.path.normcase(an))
            authors.append({
                "author": an,
                "n": n,
                "nickname": (p["nickname"] if p else "") or "",
                "dy_id": ((p["new_id"] or p["dy_id"]) if p else "") or "",
                "avatar_file": (p["avatar_file"] if p else "") or "",
                "gone": bool(p["gone"]) if p else False,
                "self": _norm_key(an) == _norm_key(author),
                "linked": _norm_key(an) in linked,
            })
        # 证据缩略图要**候选目录那一侧**的文件，不是自己这一侧。
        # Drecall 两份明细的字段是反着的（见 Drecall match.py 的 dir_match）：
        #   evidence_rev（目标→源）：name/path/frame_id 指**查询（自己）**那一侧，
        #     query / query_path / query_frame_id 才是候选目录里的文件；
        #   evidence（源→目标）：name/path/frame_id 本来就是候选侧。
        # 以前只读 evidence_rev 的 frame_id，于是每个候选行贴出来的都是自己那几条片子的帧
        # —— 就是用户 2026-11-21 说的「列表显示的图片不对」。
        ev, seen_ev = [], set()
        rev = c.get("evidence_rev") or []
        for x in (rev if rev else (c.get("evidence") or [])):
            if rev:
                frame = x.get("query_frame_id")
                name = x.get("query") or ""
                src = x.get("name") or ""          # 自己这条片子的名字（悬停提示用）
            else:
                frame = x.get("frame_id")
                name = x.get("name") or ""
                src = x.get("query") or ""
            if frame in (None, "") or frame in seen_ev:
                continue
            seen_ev.add(frame)
            ev.append({
                "name": name,
                "src": src,
                "score": x.get("score") or 0,
                "thumb": base + "/api/thumb/" + str(frame) + "?size=180",
            })
            if len(ev) >= 6:
                break
        first = authors[0]["author"] if authors else ""
        out.append({
            "dir": d,
            "name": c.get("name") or os.path.basename(d),
            "guess": guess,
            "best": c.get("best") or 0,
            "avg": c.get("avg_top") or 0,
            "matched": c.get("matched_query_files") or 0,
            "target_files": c.get("target_files") or 0,
            "in_lib": bool(authors),
            # 库里认的号优先；目录名猜的号只作提示
            "author": first,
            "authors": authors,
            "guess_in_lib": bool(guess and os.path.normcase(guess) in profs),
            "evidence": ev,
        })
    # 已经在「同人异号」里的排后面（人已经确认过关系了，不用再来抢眼球）
    out.sort(key=lambda x: (0 if not x["authors"] else (1 if x["authors"][0]["linked"] else 0),
                            -float(x["best"] or 0)))
    return {
        "ok": True,
        "author": author,
        "dir": use,
        "dirs": dirs,
        "min_score": min_score,
        "min_files": min_files,
        "files": res.get("files") or 0,
        "queried": res.get("queried") or 0,
        "candidates": out,
        "total": len(out),
        "idx": idx,
        "elapsed_ms": int((time.time() - t0) * 1000),
    }


def dy_author_link(body):
    """主页「＋ 加关联账号」：把一个号手动挂到当前作者的同人异号里。

    **先解析、后关联，绝不新建重复资料**（2026-11-15 用户纠错：给 new_id
    关联 authorC，结果没挂到库里已有账号（key「ovo」）名下，反而新建了一行
    一模一样的资料）。解析顺序：key / dy_id / new_id 精确对上（不区分大小写），
    数字串再对 uid / short_id —— 对上了就直接把 person_links 写到**那个 key**。

    - 库里没有 → 游客通道抓：api_fill（联想 → 主页，全程不碰 discover/search，
      不吃配额），**want=号 严格验号**（铁律 2：联想 content 等于关键词 ≠ 就是这个人）。
    - 抓回来发现 sec_uid 已被别的 key 占用 → 说明账号在库里（dy_id 是旧号对不上），
      关联到那个 key，同样不新建。
    - 真查无此号 → 只挂空账号（待抓取），不下死号结论、不烧搜索。
    """
    author = (body.get("author") or "").strip()
    nid = (body.get("id") or "").strip()

    def _link_to(key):
        conn = connect()
        existed = conn.execute("SELECT 1 FROM person_links WHERE a=? AND b=?",
                               (author, key)).fetchone() is not None
        # 之前主动断开过这一对 → 这次用户明示要连，清掉阻断记录
        _unlink_clear_pair(conn, author, key)
        conn.execute("INSERT OR REPLACE INTO person_links(a, b, manual) VALUES(?, ?, 1)",
                     (author, key))
        conn.execute("INSERT OR REPLACE INTO person_links(a, b, manual) VALUES(?, ?, 1)",
                     (key, author))
        conn.commit()
        conn.close()
        return existed

    url = (body.get("url") or body.get("home_url") or "").strip()
    if url and not nid:
        # 粘主页链接关联：链接 → sec_uid → 游客主页接口直接拿号。
        # 不搜抖音号、不吃搜索配额，也不会「按号搜到同名的另一个人」。
        sec, err = _sec_from_home(url)
        if not sec:
            return {"ok": False, "error": err or "主页链接里没找到 id"}
        conn = connect()
        hrow = conn.execute(
            "SELECT author, nickname FROM profiles WHERE COALESCE(sec_uid,'')=? LIMIT 1",
            (sec,)).fetchone()
        conn.close()
        if hrow:
            # 库里已挂这个主页 → 直接关联那个 key（key 可能是纯字母昵称 key，
            # 过不了下面的 _idlike 校验，所以在这里提前完成关联）
            real = hrow["author"]
            if _norm_key(real) == _norm_key(author):
                return {"ok": False, "error": "这就是本号自己，不用关联"}
            existed = _link_to(real)
            return {"ok": True, "linked": True, "existed": existed, "fetched": True,
                    "nickname": hrow["nickname"] or "",
                    "note": "已关联到库里已有账号（key「%s」）" % real}
        try:
            p, _err = _dy().api_profile(sec)
        except Exception as e:               # noqa: BLE001
            p, _err = None, str(e)[:120]
        if not p:
            return {"ok": False, "error": "主页抓取失败：" + (_err or "接口没配合")}
        nid = (p.get("dy_id") or "").strip()
        if not nid:
            return {"ok": False, "error": "主页抓到了，但没拿到抖音号（号可能是纯字母"
                    "或未公开，去抖音 App 名片页核对后按号关联）"}
    if not author or not nid:
        return {"ok": False, "error": "缺少作者或抖音号"}
    if _norm_key(nid) == _norm_key(author):
        return {"ok": False, "error": "这就是本号自己，不用关联"}
    if not _key_ok(nid):
        return {"ok": False, "error": "这个号填得不对：不能有空格或 / \\ : * ? \" < > |，"
                                      "也不能只有符号；下划线、点号、横线、中文、emoji 都可以"}

    # ① 解析：这个号是不是库里已有账号？
    conn = connect()
    row = conn.execute(
        "SELECT author, dy_id, new_id, nickname FROM profiles WHERE "
        "author=? COLLATE NOCASE OR dy_id=? COLLATE NOCASE OR new_id=? COLLATE NOCASE "
        "LIMIT 1", (nid, nid, nid)).fetchone()
    if not row and nid.isdigit():
        row = conn.execute(
            "SELECT author, dy_id, new_id, nickname FROM profiles WHERE uid=? OR short_id=? "
            "LIMIT 1", (nid, nid)).fetchone()
    conn.close()
    if row:
        real = row["author"]
        if _norm_key(real) == _norm_key(author):
            return {"ok": False, "error": "这就是本号自己（资料就挂在当前作者名下）"}
        existed = _link_to(real)
        return {"ok": True, "linked": True, "existed": existed, "fetched": True,
                "nickname": row["nickname"] or "",
                "note": "已关联到库里已有账号（key「%s」，抖音号 %s）"
                        % (real, row["new_id"] or row["dy_id"] or nid)}

    # ② 库里没有：游客通道抓，严格验号（want=nid，对不上宁可不认）
    try:
        d = _dy()
        p, _how, err = d.api_fill(nid, sec_uid="", kw=nid, want=nid, mode="visitor")
        if not p:
            _link_to(nid)
            if err and "查无此号" in err:
                note = "已关联；游客联想查无此号，先挂空账号（可稍后补抓）"
            elif err:
                note = "已关联；联想接口这会儿没配合（%s），资料稍后再抓" % err[:60]
            else:
                note = "已关联；资料没抓到，可稍后补抓"
            return {"ok": True, "linked": True, "existed": False, "fetched": False,
                    "note": note}
        # sec_uid 占用：账号其实在库里（挂的 dy_id 是旧号），关联到那个 key
        seco = (p.get("sec_uid") or "").strip()
        if seco:
            conn = connect()
            ow = conn.execute("SELECT author, nickname FROM profiles WHERE sec_uid=? LIMIT 1",
                              (seco,)).fetchone()
            conn.close()
            if ow and _norm_key(ow["author"]) not in (_norm_key(nid), _norm_key(author)):
                existed = _link_to(ow["author"])
                return {"ok": True, "linked": True, "existed": existed, "fetched": True,
                        "nickname": ow["nickname"] or "",
                        "note": "这个号的资料库里已有（挂在 key「%s」名下，dy_id 是旧号），"
                                "已直接关联" % ow["author"]}
        # 🔴 先落关联、再存资料：这一支以前直接 _save_full 就返回，profiles 里
        # 有了号但 person_links 一行没写，作者页 chips 是空的（2026-11-17
        # miemie_yy. → 29017216537 事故）。手动关联是用户明示的动作，
        # 抓资料只是附带，任何失败都不能影响关联本身。
        existed = _link_to(nid)
        _save_full(nid, p)
        prof = get_profile(nid) or {}
        return {"ok": True, "linked": True, "existed": existed, "fetched": True,
                "nickname": prof.get("nickname") or "", "profile": prof,
                "note": "已关联并抓到资料：%s" % (prof.get("nickname") or nid)}
    except Exception as e:                                 # noqa: BLE001
        _link_to(nid)
        return {"ok": True, "linked": True, "existed": False, "fetched": False,
                "note": "已关联；抓资料失败（%s），可稍后补抓" % str(e)[:60]}


def dy_author_unlink(body):
    """作者页「断开关联」：把**当前作者自己**从同人异号组里分出去（2026-12-26 用户改口径）。

    用户口径：点一下「断开关联」就该直接把当前这个号分离出去，不要弹管理窗选别的号。
    语义：
      · 删掉所有挂在当前作者名下的 person_links 边（不管 manual=0/1）—— 它与组内
        每个号之间的关系全断；组里**其它号之间**原有的边原样保留（B-C 仍同组）。
      · 在 person_unlinks 记下当前作者与组内每个号的规范化无序对 ——
        rebuild_person_links 按文件名重算 alt_ids 时跳过，不会一扫描又连回来；
        之后用「＋ 加关联账号」手动连回同一对会清掉该对的阻断。
      · 作品 / 文件 / 资料一律不动；组内只有自己一个号时直接报「没有同人异号」。"""
    author = (body.get("author") or "").strip()
    if not author:
        return {"ok": False, "error": "缺少当前作者"}
    conn = connect()
    try:
        group = _person_group(conn, author, cap=60)
        na = _norm_key(author)
        others = [x for x in group if _norm_key(x) != na]
        if not others:
            return {"ok": False, "error": "当前没有同人异号，不用断开"}
        # 按归一 key 匹配删除：person_links 里同一号的写法可能大小写/下划线有出入，
        # 只按原串 DELETE 会漏行。表很小（几百行），全表过一遍即可。
        removed = 0
        for r in conn.execute("SELECT rowid, a, b FROM person_links").fetchall():
            if na in (_norm_key(r["a"]), _norm_key(r["b"])):
                removed += conn.execute(
                    "DELETE FROM person_links WHERE rowid=?", (r["rowid"],)).rowcount
        for x in others:
            _unlink_add(conn, author, x)
        conn.commit()
    finally:
        conn.close()
    return {"ok": True, "author": author, "removed": removed, "others": others}


def _kw_for(author):
    """补全时用什么关键词搜：库里 douyin 列 > 作者 key（key 像号才当身份锚点）。

    **多号文件（alt_ids 非空）douyin 列是另一个号，key 像号就优先用 key。**
    同人异号是两个账号（就算可能是同一号改名也无法验证，按用户口径必须判两号），
    拿 douyin 列当 want 会把另一个号的资料整份挂在 key 名下（2026-11-15
    ZN20003120 的「抖音号」被写成 59108418422 就是这么来的，严重 bug）。

    **普通文件 douyin 列优先**（手动复制模板 `号_昵称_短id_文案` 的 douyin 列
    就是剪贴板里的真号）。key 兜底当号有硬门槛：**必须含数字或 _ / .**——
    纯字母的 key（ovo、Freyaaa）是昵称，绝不能当抖音号去搜（2026-11-15 用户纠错：
    「你就算查不到也不该用 ovo 当抖音号去搜」）。
    """
    conn = connect()
    a = (author or "").strip()
    # 身份 = 抖音号：资料里的抖音号就是 key 本身时（人工确认/已归位），直接按它抓。
    # 这条优先于文件名的 douyin 列 —— 人工改过号后，文件名里的旧串一律不算数。
    cur = conn.execute("SELECT dy_id FROM profiles WHERE author=?", (a,)).fetchone()
    dyd = ((cur["dy_id"] if cur else "") or "").strip()
    if dyd and _norm_key(dyd) == _norm_key(a):
        conn.close()
        # 返回**资料里的抖音号原样**（不是 key）：`lbs333` 的 key 可能少了尾下划线，
        # 真正的号是 `lbs333_`，按原样搜才不会搜到同号的另一个人。
        return dyd, clean_search_kw(dyd)
    r = conn.execute(
        "SELECT douyin FROM videos WHERE author=? AND douyin IS NOT NULL AND douyin<>'' "
        "ORDER BY mtime DESC LIMIT 1", (author,)).fetchone()
    multi = conn.execute(
        "SELECT 1 FROM videos WHERE author=? AND missing=0 AND COALESCE(alt_ids,'')<>'' LIMIT 1",
        (author,)).fetchone()
    conn.close()
    dy = ((r["douyin"] if r else "") or "").strip()
    a = (author or "").strip()
    # key 能当号的门槛：_idlike（非中文、非纯日期）**且含数字或 _ / .**。
    # 不卡 DOUYIN_RE 的 ≥3 字符：3m / 1j / ss 这种 2 字符号被卡住就会退回
    # douyin 列，又被另一个号的资料污染。
    strong = bool(a) and _idlike(a) and bool(re.search(r"[0-9_.]", a))
    if multi and strong:
        return a, clean_search_kw(a)     # 多号文件：key 自己就是号，douyin 列是别人的
    if dy:
        return dy, clean_search_kw(author)
    if strong and DOUYIN_RE.match(a):
        return a, clean_search_kw(author)
    return "", clean_search_kw(author)


# ---------------------------------------------------------------- 身份校验
# 抖音一个人的「号」有四个说法，接口分散在三个字段里，用户复制的往往是数字那个：
#   uid       内部数字 ID（19 位）
#   short_id  数字抖音号（11 位左右，抖音 App 里复制出来的就是它）
#   dy_id     unique_id，自定义抖音号（Fery5670 这种，可能为空）
# 只要有一个等于文件名最左边那串，就是同一个人。

def _ids_of(p):
    """这个人身上所有「号」的集合（统一小写：抖音号不区分大小写）。"""
    return {str(p.get(k) or "").strip().lower() for k in ("uid", "short_id", "dy_id")
            if str(p.get(k) or "").strip()}


def _is_same(p, want):
    """接口返回的这个人是不是我们要的那串号（want 为空则不校验）。

    注意这是**必要条件不是充分条件**：实测 Freyaaa 的文件名号 62944111711
    在接口的 uid(61837071583) / short_id(0) / dy_id(Fery5670) 里一个都没有 ——
    抖音 App 侧复制的号和 Web 接口那套字段并不总是同一套编号。
    所以这里返回 False 只代表「不能靠号确认」，不能直接判定抓错人，
    要再按昵称 / 搜索结果比一遍（见 dy_refill）。
    """
    if not want:
        return True
    return str(want).strip().lower() in _ids_of(p)      # 抖音号不区分大小写


def clear_sec(author, reason=""):
    """把库里错挂的 sec_uid 摘掉（不删资料，只断开，免得一直抓错人）"""
    conn = connect()
    conn.execute("UPDATE profiles SET sec_uid='', fail=1, fail_reason=?, updated_at=? "
                 "WHERE author=?", ((reason or "sec_uid 与抖音号对不上")[:160], time.time(), author))
    conn.commit()
    conn.close()


def _save_full(author, p, download_ava=True, want_bg=True, force_bg=False, sync_id=True):
    """把接口拿到的资料写进库；头像、主页背景图顺手存本地，离线也能看。

    背景图不再分「单个抓 / 批量不抓」：profile 接口本来就返回 cover_url，
    下载一张图而已，所有补全入口统一走这里就都齐了。

    sync_id：写完后若这个键是**昵称**、而资料里已经有真抖音号，就把 key 归位成抖音号
    （`_sync_identity`）。下载链路要传 False —— 那里的 key 是从文件名来的，
    库里的 key 必须跟文件名首段一致，不能自己跑掉。
    """
    sec = (p.get("sec_uid") or "").strip()
    ava = ""
    if download_ava and p.get("avatar"):
        try:
            ava = _dy().download_avatar(p["avatar"], sec, author)
        except Exception:
            ava = ""
    bg = ""
    cover = (p.get("cover") or "").strip()
    if want_bg and sec and cover.startswith("http"):
        cur = get_profile(author) or {}
        # 换了 sec_uid（说明之前挂的是另一个人）→ 背景图也得跟着重下，
        # 否则页面上还是那个人的图，白换
        sec_changed = sec != (cur.get("sec_uid") or "").strip()
        if force_bg or sec_changed or not (cur.get("bg") or "").strip():
            try:
                bg, _ = _dy().api_bg(sec, cover, force=force_bg)
            except Exception:
                bg = ""
    # 界面上显示的「抖音号」以文件名最左边那串为准（用户自己复制的那串），
    # 接口的 unique_id 只在这串没有的时候才用 —— 否则「重新抓取」会把用户看到的号改掉。
    # 库里已有的 dy_id（人工补全改过的）排在接口值前面，别被接口冲掉。
    want, _ = _kw_for(author)
    cur = get_profile(author) or {}
    dyid = (want or cur.get("dy_id") or p.get("dy_id") or "").strip()
    # want 是人工确认过的新抖音号（new_id）→ dy_id 列继续保留文件名里的旧号：
    # 旧号是这批文件的归属锚点，不能被新号冲掉（显示层用 new_id 优先，不冲突）
    cur_new = (cur.get("new_id") or "").strip()
    if dyid and cur_new and _norm_key(dyid) == _norm_key(cur_new) \
            and (cur.get("dy_id") or "").strip():
        dyid = (cur.get("dy_id") or "").strip()
    prof = save_profile(author, {
        "sec_uid": sec,
        "dy_id": dyid,
        # 主页接口的 short_id 常年是 "0"（没设置），只有搜索接口才给真值，
        # 别拿 "0" 去覆盖已经存好的抖音号
        "short_id": ("" if str(p.get("short_id") or "").strip() in ("", "0")
                     else str(p.get("short_id")).strip()),
        "nickname": p.get("nickname") or "",
        "signature": p.get("signature") or "",
        "avatar_file": ava,
        "avatar_remote": p.get("avatar") or "",
        "follower": p.get("follower") or 0,
        "following": p.get("following") or 0,
        "likes": p.get("likes") or 0,
        "works": p.get("works") or 0,
        "ip_loc": p.get("ip_loc") or "",
        "age": p.get("age") or 0,
        "gender": p.get("gender") or "",
        "city": p.get("city") or "",
        "bg": bg,
        "verify": p.get("verify") or "",
        "school": p.get("school") or "",
        "cover_color": p.get("cover_color") or "",
        "live": p.get("live") or 0,
        "secret": p.get("secret") or 0,
        "follow_status": p.get("follow_status") or 0,
        "mix_count": p.get("mix_count") or 0,
        "favoriting": p.get("favoriting") or 0,
        "uid": str(p.get("uid") or ""),
        # 线上已注销/已封号（主页接口 user_deleted / special_state_info）
        "gone": 1 if p.get("gone") else 0,
        "fail_reason": p.get("fail_reason") or "",
    })
    if sync_id:
        nk = _sync_identity(author, p)
        if nk != author:
            prof = get_profile(nk) or prof
    return prof


def _write_gates(author, p):
    """写库前的最后一道闸（所有补全路径共用，**昵称兜底也必须过**）。

    1. 抓回来的账号号（uid/short_id/dy_id）已挂在库里另一个作者 key 名下
       → 同名陌生人，宁可空手也不写（2026-11-14 `_SinYo` 事故）。
    2. sec_uid 已被别的 key 占用 → 同一个抖音账号不许挂两行资料
       （2026-11-15「婷不秃」事故）。
    返回 (ok, how, msg)；ok=False 时已打好「待细查」标记。
    """
    dup = _claimed_elsewhere(author, p)
    if dup:
        mark_review(author, "同名他人（库里已有 %s），未写入" % dup)
        return False, "sugmiss", "同名他人：%s" % dup
    seco = (p.get("sec_uid") or "").strip()
    if seco:
        conn = connect()
        ow = conn.execute("SELECT author FROM profiles WHERE sec_uid=? AND author<>?",
                          (seco, author)).fetchone()
        conn.close()
        if ow:
            mark_review(author, "该账号（sec_uid）已挂在 %s 名下，未写入，需人工确认" % ow["author"])
            return False, "secdup", ow["author"]
    return True, "", ""


_RE_HOME_SEC = re.compile(r"/user/([A-Za-z0-9_\-]{6,})")
_RE_SEC_ONLY = re.compile(r"^MS4wLjABAAAA[A-Za-z0-9_\-]+$")


def _sec_from_home(s):
    """「主页链接」→ sec_uid。

    人工肉眼能拿到、抖音和本库都通用的唯一标识，就是主页 URL 里那串 sec_uid
    （https://www.douyin.com/user/MS4wLjABAAAA... ）。所以定位到号以后，粘链接就能直接
    抓资料 —— 不用再按抖音号搜（不吃搜索配额，也不会搜到「叫这个搜索词的另一个人」）。
    支持：完整主页链接（带 ? 参数也行）、直接粘 sec_uid、v.douyin.com 短链。
    返回 (sec_uid, err)。
    """
    s = (s or "").strip().strip("\"'").strip()
    if not s:
        return "", "没有主页链接"
    m = _RE_HOME_SEC.search(s)
    if m:
        return m.group(1), ""
    if _RE_SEC_ONLY.match(s):
        return s, ""
    # 整段分享文案（极速版「分享 → 复制」给的就是这个）：
    # 「8- 长按复制此条消息… https://v.douyin.com/OXXJF8oyNMU/ 4@5.com :0pm」
    # 从里面抽出链接交给 share_to_sec 跟随 302 —— 不用人再手工剪。
    if "douyin.com" in s or s.startswith("http"):
        sec, err = _dy().share_to_sec(s)
        if sec:
            return sec, ""
        if not err:
            err = "链接跳转后没找到主页 id"
        # 纯 sec_uid 但带了前缀的情况再兜一次
        m2 = re.search(r"(MS4wLjABAAAA[A-Za-z0-9_\-]+)", s)
        if m2:
            return m2.group(1), ""
        return "", err
    return "", "链接里没找到 /user/<id>，请复制完整的主页链接"


def dy_fill_link(author, url, adopt=False, force_bg=True, steal=False):
    """按「主页链接」直接抓资料 —— 全程不搜抖音号、不吃搜索配额。

    人工已经定位到号时走这个入口（APuuu_ 的主页链接），比按号搜快，也不会认错人。
    返回 dict：{ok, sec, dy_id, nickname, author, moved, profile, error, code}

    **身份规则**（2026-12-10 按用户要求改过一次）：
    · 当前作者**本身就是一个抖音号**时，链接里那个号不同 = 账号改过号 → **不动身份**，
      把链接里的号记进 `new_id`（人工补全里的「新抖音号」栏），旧号仍是 key、
      「抖音号」栏也不变，作品不搬家。返回 ok=True + new_id=新号。
      抓取永远不许覆盖人工维护的抖音号（那是文件名首段的归属锚点）。
    · 当前作者 key 不是号（unknown / 昵称还没归位）时，才按主页把身份归位成号 ——
      这时仍要人工确认（code=dy_mismatch），确认后带 adopt=True 再来。

    steal：sec_uid 已挂在别的 key 名下（code=secdup）时，人工确认「那边是同一账号
    的旧抖音号」后带 steal=True 重来 —— 旧号档案整体并入当前 key（作品/资料/关联
    走 rekey_to_dy），然后照常按主页写资料。"""
    d = _dy()
    sec, err = _sec_from_home(url)
    if not sec:
        return {"ok": False, "error": err}
    key = (author or "").strip()
    # 这个主页是不是已经挂在库里别的作者名下了？先讲清楚，别写脏数据
    conn = connect()
    ow = conn.execute("SELECT author, nickname FROM profiles WHERE sec_uid=? AND author<>?",
                      (sec, key)).fetchone()
    conn.close()
    try:
        p, err = d.api_profile(sec)
    except d.RateLimited:
        raise
    except Exception as e:
        p, err = None, str(e)[:120]
    if not p:
        return {"ok": False, "sec": sec, "error": err or "主页接口没拿到资料"}
    ldy = (p.get("dy_id") or "").strip()
    nick = (p.get("nickname") or "").strip()
    if ow:
        if not steal:
            return {"ok": False, "sec": sec, "dy_id": ldy, "nickname": nick,
                    "code": "secdup", "owner": ow["author"],
                    "owner_nick": ow["nickname"] or "",
                    "error": "这个主页已经挂在「%s」名下了，先把那边处理掉（误判清除）再挂过来"
                             % ow["author"]}
        # 人工确认：那边是同一个账号的旧抖音号 —— 旧号档案整体并入当前 key。
        # rekey_to_dy 会迁作品（manual=1 防重扫打回）、合并资料、改指关联；
        # 合并后 sec_uid 跟着过来，紧接着 _save_full 用主页新资料覆盖旧字段。
        rr = rekey_to_dy(ow["author"], key)
        if not rr.get("ok"):
            return {"ok": False, "code": "secdup", "owner": ow["author"],
                    "error": "旧号并入失败：" + (rr.get("error") or "")}
    moved = None
    newid = ""            # 主页上那个号 = 账号改过号之后的新号（只记 new_id，不动身份）
    if ldy and ldy.lower() != key.lower():
        row = get_profile(key) or {}
        dyd = (row.get("dy_id") or "").strip()
        # 「当前作者本身就是一个抖音号」才算改号。key 是 unknown/昵称那种（身份还没
        # 归位）不属于这一档，那种情况仍然按主页归位。
        as_num = bool(dyd) and _norm_key(dyd) == _norm_key(key)
        if not as_num:
            w0, _c0 = _kw_for(key)
            as_num = bool(w0) and _norm_key(w0) == _norm_key(key)
        # 🔴 2026-12-10 用户：抓取不许把新号写进「抖音号」栏、把旧号冲掉。
        # 抖音号是这批文件名首段的归属锚点，只能人工改（人工补全里的「新抖音号」栏）。
        # 这里只记 new_id：旧号仍是身份，作品不搬家，作者页显示新号 +「旧号」徽章。
        if as_num:
            newid = ldy
        elif not adopt:
            return {"ok": False, "sec": sec, "dy_id": ldy, "nickname": nick,
                    "code": "dy_mismatch",
                    "error": "主页抖音号是「%s」，当前作者是「%s」" % (ldy, key)}
        else:
            rr = rekey_to_dy(key, ldy)
            if rr.get("ok"):
                moved = rr["author"]
                key = moved
    ok, how, msg = _write_gates(key, p)
    if not ok:
        return {"ok": False, "sec": sec, "dy_id": ldy, "nickname": nick,
                "code": how, "error": msg}
    _save_full(key, p, force_bg=force_bg)
    prof = _after_fill_key(key, get_profile(key) or {})
    key = (prof.get("author") or key)
    # new_id 在 _save_full 之后写：那时行一定在（新作者是刚 insert 出来的）
    kept = ""
    if newid:
        cur_nid = ((get_profile(key) or {}).get("new_id") or "").strip()
        if cur_nid and _norm_key(cur_nid) != _norm_key(newid):
            # 人工已经填过另一个「新抖音号」→ 不覆盖（人工优先），只把主页号带回去提示
            kept = newid
            newid = ""
        else:
            try:
                conn = connect()
                conn.execute("UPDATE profiles SET new_id=? WHERE author=?", (newid, key))
                conn.commit()
                conn.close()
            except Exception:
                pass
    prof = get_profile(key) or prof
    return {"ok": True, "sec": sec, "dy_id": (prof.get("dy_id") or ldy),
            "nickname": nick or (prof.get("nickname") or ""),
            "author": key, "moved": moved, "new_id": newid, "new_id_kept": kept,
            "link_dy": ldy, "profile": prof}


def dy_fill_one(author, kw=None, force_bg=False, want=None, mode=None):
    """给一个作者补资料。走接口，一次 0.5~1 秒；拿不到就打标记等人工。

    这是所有补全入口（单个 / 批量 / 补全缺字段 / 重新抓取）共用的唯一实现：
    有 sec_uid 先打主页接口，**但要能对上抖音号**，对不上就改按号搜；
    成功后头像 + 背景图一起落库。返回 (ok, how, msg)

    want：文件名最左边那串号。不传就自动从库里取 —— 也就是「按抖音号抓」。
    mode：接口通道。visitor = 游客接口（纯 HTTP，不占搜索配额）；
          login = 登录接口（带浏览器 cookie，旧的备用方案）。
          不传就跟随前端当前选择（FILL_CHANNEL）。
    """
    d = _dy()
    ch = (mode or FILL_CHANNEL["mode"] or "visitor").strip().lower()
    if ch not in ("visitor", "login"):
        ch = "visitor"
    row = get_profile(author) or {}
    sec = (row.get("sec_uid") or "").strip()
    want_explicit = want is not None
    dy_id, cleaned = _kw_for(author)
    want = (want if want_explicit else dy_id) or ""
    want = want.strip()
    kw = (kw or dy_id or cleaned or author).strip()
    # 账号改过抖音号（new_id 人工确认过）：旧号多半搜不到了，按新号抓。
    # 优先级高于文件名旧号 —— new_id 只有人工确认才写，可信。
    nid = (row.get("new_id") or "").strip()
    if nid and not want_explicit:
        want = nid
        kw = nid
    try:
        p, how, err = d.api_fill(author, sec_uid=sec, kw=kw, want=want, mode=ch)
    except d.RateLimited:
        raise                      # 风控必须往上抛：上层据此**整批当场停 + 冻结 1 小时**，不能标失败
    except Exception as e:
        p, how, err = None, "", str(e)[:120]
    if p:
        ok, how2, msg = _write_gates(author, p)
        if not ok:
            return False, how2, msg
        prof = _save_full(author, p, force_bg=force_bg)
        if how == "gone" or p.get("gone"):
            # 线上已注销：sec_uid 只要拿到就存（账号确实存在过）。
            # **不打 fail/review** —— gone 是终态，前端只挂「线上已注销」徽章；
            # 打 fail 会同时冒出「待人工」，语义也错（不需要人来处理）。
            return True, "gone", "账号已注销"
        _after_fill_key(author, prof)
        return True, how, ""
    if how == "sugmiss":
        # 联想接口已经明确「查无此号」：抖音号不存在，不用再拿昵称去烧搜索配额。
        # 但**游客通道的结论不算终审** —— 联想能力弱于「登录 + 搜索」，
        # 所以游客只打「待细查」，留给登录接口复核；登录通道才打「待人工」。
        if ch == "visitor":
            mark_review(author, err or "游客联想查无此号")
            return False, "sugmiss", (err or "游客联想查无此号")
        mark_fail(author, err or "联想查无此号")
        return False, "sugmiss", (err or "联想查无此号")
    if how == "sugerr":
        # 联想这次自己抽风（空响应/零候选/网络抖动），**不是**「查无此号」。
        # 绝不能打死标记 —— 否则一次抖动就把一大批正常作者变成「待人工」。
        # 批量层会把这类排到末尾重试一轮；单条则等下次再补。
        return False, "sugerr", (err or "联想接口异常")
    if how == "sugnocard":
        # 联想认得这个词但没发用户卡：没有 sec_uid 就访问不了主页信息，
        # 游客手段到此为止。**不下死号结论** —— 人可能在，只有登录搜索
        # 精确搜一遍才能定论，所以打「待细查」并写明原因。
        mark_review(author, err or "联想有此号但未发用户卡，需登录精确搜索复核")
        return False, "sugnocard", (err or "联想有此号但未发用户卡，需登录精确搜索复核")
    # 数字搜不到再退回昵称试一次（很多作者名是「昵称 123456」这种）。
    # 昵称兜底**仍然带着 want**：pick_candidate 只认抖音号精确对上的结果，
    # 所以就算按昵称搜出来一堆人，也绝不会抓错 —— 抓不到宁可不补。
    alt = alt_search_kw(author)
    if alt and alt.lower() != kw.lower():
        try:
            p, how, err2 = d.api_fill(author, sec_uid="", kw=alt, want=want, mode=ch)
        except d.RateLimited:
            raise
        except Exception as e:
            p, err2 = None, str(e)[:120]
        if p:
            # 兜底路径**同样要过闸**：按昵称找到的人可能已经是别人的号
            ok, how2, msg = _write_gates(author, p)
            if not ok:
                return False, how2, msg
            prof = _save_full(author, p, force_bg=force_bg)
            _after_fill_key(author, prof)
            return True, (how or "nickname") + "+want", ""
        err = err or err2
    msg = err or ("抖音号 %s 搜不到对应的人" % want if want else "搜不到这个人")
    if "空响应" in msg:
        # 空响应是搜索端点被软封，**不是**「搜不到这个人」——绝不能打死标记
        # （否则一轮下来几千个作者全变「待人工」）。当成限流往上抛，让批量层整批停手。
        e = d.RateLimited(msg)
        e.wait = min(1800.0, getattr(e, "wait", 0) or 120)
        raise e
    if ch == "visitor":
        # 游客通道没查到：进「待细查」，等登录接口单独复核（不打待人工）
        mark_review(author, msg)
        return False, "", msg
    mark_fail(author, msg)
    return False, "", msg


def _after_fill_key(author, prof=None):
    """`_save_full` 之后收尾：key 可能刚被归位成抖音号，按**最终 key** 打标记。

    不这么做的话，`_after_fill(旧昵称键)` 扑空（资料已搬到新 key），
    「IP 属地未公开」这种终审标记就丢了，那些人下次又会被反复补全。
    """
    key = ((prof or {}).get("author") or _cur_key(author) or author or "").strip()
    if key and key != author:
        prof = get_profile(key) or prof
    _after_fill(key)
    return prof or {}


def _after_fill(author):
    """补完之后统一收尾：抖音真的不给 IP 属地的，打个标记别再反复跑。

    判据必须**先确认人抓到了**（有昵称），才谈得上「IP 属地不公开」。
    以前只看 profiles 行存在 + ip_loc 空就盖章，结果 21 个「只有 author 一行、
    昵称/粉丝/作品全空」的人也被盖上这个终审结论 —— 而 `_prof_thin()` 见到它
    直接返回 False，这些人就永远不会再被自动补全（2026-11-19 查 325822914 时发现）。
    """
    prof = get_profile(author) or {}
    if not (prof.get("nickname") or "").strip():
        return
    if (prof.get("ip_loc") or "").strip():
        return
    try:
        mark_fail(author, NO_IP_REASON)
    except Exception:
        pass


def dy_refill(author, force_bg=False, mode=None):
    """重新抓一个作者的全套资料（单个作者页的「重新抓取资料」走这里）。

    和以前最大的区别：**先按抖音号验身份，再决定信不信库里那个 sec_uid**。
    以前只要 sec_uid 在就直接拉，历史上一次模糊匹配错了就会一直抓错人；
    现在拉回来先比 uid / short_id / dy_id，对不上就把 sec_uid 摘掉，改按号重新搜。
    返回 (ok, how, profile/msg)。
    """
    row = get_profile(author) or {}
    sec = (row.get("sec_uid") or "").strip()
    want, _ = _kw_for(author)
    want = (want or "").strip()

    if sec:
        try:
            p, err = _dy().api_profile(sec)
        except Exception as e:
            p, err = None, str(e)[:120]
        if p and p.get("gone"):
            prof = _save_full(author, p, force_bg=force_bg)
            return True, "gone", prof
        if p and _is_same(p, want):
            prof = _save_full(author, p, force_bg=force_bg)
            _after_fill_key(author, prof)
            return True, "profile", prof
        if p and not _is_same(p, want):
            # 号对不上，先看按号能不能搜到一个**明确是这号**的人：
            # 搜到了就说明库里这个 sec_uid 挂错人了，换掉；搜不到就认 sec_uid
            #（抖音 App 的号和 Web 字段经常不是同一套编号，不能因此否掉）
            other = None
            try:
                items, _e = _dy().api_search(want, limit=8)
                other, _h = _dy().pick_candidate(want, items, want=want)
            except Exception:
                other = None
            if other and (other.get("sec_uid") or "") != sec:
                clear_sec(author, "sec_uid 指向 %s（%s），与抖音号 %s 不符，已改正"
                          % (p.get("dy_id") or p.get("nickname") or "另一个人",
                             p.get("nickname") or "", want))
                print("[refill] %s: 换人 %s -> %s（抖音号 %s）" % (
                    author, p.get("nickname") or "", other.get("nickname") or "", want), flush=True)
                prof = _save_full(author, other, force_bg=force_bg)
                _after_fill_key(author, prof)
                return True, "id_search", prof
            # 搜不到更匹配的 → 认为号只是 App 侧的编号，沿用 sec_uid 的资料
            print("[refill] %s: 号 %s 未在接口字段中，沿用 sec_uid" % (author, want), flush=True)
            prof = _save_full(author, p, force_bg=force_bg)
            _after_fill_key(author, prof)
            return True, "profile~", prof
    ok, how, msg = dy_fill_one(author, kw=(want or None), force_bg=force_bg, want=want,
                               mode=mode)
    if ok:
        return True, how, (get_profile(_cur_key(author)) or {})
    return False, "", msg


def dy_refill_api(body):
    """「重新抓取资料」的统一入口：POST /api/dy/refill，或地址栏 GET ?author=xxx。

    以前只在 do_POST 里处理，用户直接在浏览器打开这个地址（GET）会拿到 404 页面，
    看起来就是「没响应」。这里两种方法走同一段逻辑，并带上耗时，慢的时候能看出卡在哪。
    """
    body = body if isinstance(body, dict) else {}
    author = (body.get("author") or "").strip()
    if not author:
        return {"ok": False, "error": "缺少作者（POST {\"author\":\"作者键\"} 或 GET ?author=作者键）",
                "usage": "POST /api/dy/refill  {\"author\": \"<作者键>\", \"bg\": true}"}
    t0 = time.time()
    try:
        ok, how, prof = dy_refill(author, force_bg=bool(body.get("bg", True)),
                                  mode=(_channel_of(body) or None))
    except Exception as e:                                 # noqa: BLE001
        return {"ok": False, "error": str(e)[:200], "took": round(time.time() - t0, 2)}
    took = round(time.time() - t0, 2)
    if not ok:
        return {"ok": False, "error": prof if isinstance(prof, str) else "抓取失败",
                "author": author, "took": took}
    return {"ok": True, "author": ((prof or {}).get("author") or author), "how": how,
            "profile": prof, "took": took}


def dy_apply(author, cand, enrich=True):
    """用户手选了候选：直接写；再补一次主页接口把关注/IP属地/性别/年龄/地区补齐。

    搜索结果里的 user 对象往往只有昵称/粉丝/签名，没有这些字段，所以只要有 sec_uid 就补。
    """
    prof = _save_full(author, cand)
    # 键是昵称、候选里带了真号 → _save_full 已经把身份归位成抖音号
    key = (prof or {}).get("author") or author
    sec = (cand.get("sec_uid") or "").strip() or ((prof or {}).get("sec_uid") or "").strip()
    if enrich and sec:
        threading.Thread(target=_enrich_profile, args=(key, sec), daemon=True).start()
    return prof


def _enrich_profile(author, sec, want_bg=True, download_ava=True):
    """后台补全一次（接口版，秒回；失败不覆盖已有资料）。

    和单个补全/批量补全走的是同一条 `_save_full`：头像、背景图、认证、学校等一起落库。
    """
    author = _cur_key(author)
    ENRICH[author] = "running"
    try:
        p, err = _dy().api_profile(sec)
        if not p:
            ENRICH[author] = "error:" + (err or "接口没返回")[:70]
            return
        prof = _save_full(author, p, download_ava=download_ava, want_bg=want_bg)
        key = (prof or {}).get("author") or author
        if key != author:
            ENRICH.pop(author, None)      # key 归位了，状态挂到新键上，前端才查得到
        ENRICH[key] = "done"
    except Exception as e:
        ENRICH[author] = "error:" + str(e)[:70]


def dy_search_one(author, kw=None):
    """搜一个作者：先用数字抖音号，没精确命中再退回昵称，取最靠谱的那个"""
    d = _dy()
    dy_id, cleaned = _kw_for(author)
    kw = (kw or "").strip() or dy_id or cleaned
    if not kw:
        return {"ok": False, "error": "没有可用的搜索关键词", "items": []}
    try:
        items, err = d.api_search(kw, limit=8)
    except Exception as e:
        items, err = [], str(e)[:160]
    hit = any((x.get("dy_id") or "").lower() == kw.lower() for x in items)
    alt = alt_search_kw(author)
    if not hit and alt and alt.lower() != kw.lower():
        items2, err2 = [], ""
        try:
            items2, err2 = d.api_search(alt, limit=8)
        except Exception as e:
            err2 = str(e)[:160]
        if items2:
            if (any((x.get("dy_id") or "").lower() == alt.lower() for x in items2)
                    or any((x.get("nickname") or "") == alt for x in items2)
                    or any(alt.lower() in (x.get("dy_id") or "").lower() for x in items2)):
                items, kw = items2, alt
            elif not items:
                items, kw = items2, alt
    return {"ok": bool(items) or not err, "error": err, "items": items, "kw": kw}


# 搜索请求的间隔（用户定档：**只用 20 秒**，不再由我改。节流强度是用户自己要调的参数。）
# 唯一必须守住的规则是另一条：撞到限频 → **整批当场停 + 冻结搜索端点 1 小时**
# （见 dyfetch.freeze_*），冻结期内一个请求都不发，也绝不后台自动回来重试。
# 纯主页接口（没动搜索）不需要这么久，保持原节奏）
GAP_SEARCH = (20.0, 20.0)
# 联想通道（sug）的间隔：它跟 discover/search 不是一条路，实测 0.5~1 秒连打
# 几十次都没有 2484，所以不用套 20 秒那条规矩。想更保守就把它调大。
GAP_SUG = (1.0, 1.4)
# 补全走哪条通道：
#   visitor = 游客联想（纯 HTTP、不带 cookie，不碰搜索配额，也不受搜索冻结影响）
#   login   = 登录联想（借浏览器标签页带登录 cookie）
FILL_CHANNEL = {"mode": "visitor"}


def _gap_for(ok, how, gap, fixed=None):
    """每个作者之间该等多久。

    fixed 是前端设置的「自定义间隔秒数」——**一旦设了它就只认它**，
    否则用户改了间隔却发现联想通道还按 1 秒跑，等于设置没生效。
    """
    if fixed and fixed > 0:
        return (fixed, fixed * 1.15)
    h = how or ""
    if h.startswith("sug"):
        return GAP_SUG
    if ok and h.startswith("profile"):
        return gap
    return GAP_SEARCH


def _gap_of(body):
    """前端传的间隔秒数 → float；不传/非法就 None（各通道走自己的默认节奏）。"""
    v = body.get("gap")
    try:
        v = float(v)
    except (TypeError, ValueError):
        return None
    if v <= 0:
        return None
    return max(0.2, min(300.0, v))


def _channel_of(body):
    ch = (body.get("channel") or "").strip().lower()
    return ch if ch in ("visitor", "login") else ""


def dy_batch(authors, gap=(0.45, 1.0), mode=None, fixed=None):
    """批量补全：不限数量，一个一个来，拿不到的跳过并打标记"""
    tid = "dy%d" % int(time.time() * 1000)
    DY_TASK[tid] = {"id": tid, "state": "running", "total": len(authors), "done": 0,
                    "ok": 0, "fail": 0, "log": [], "current": "", "started": time.time(),
                    "channel": mode or FILL_CHANNEL["mode"], "gap": fixed}
    t = DY_TASK[tid]

    def run():
        def attempt(a):
            """跑一个作者。**限频直接往上抛，整批立刻停手**。

            以前这里是「限频就一直等、等到恢复为止」的循环，结果 2026-11-14 整夜
            每 ~30 分钟自动戳一次搜索接口，把惩罚期一次次续期，半天没解封。
            现在定了：撞到限频 = 这个出口已经被盯上，任务当场停，绝不后台重试；
            什么时候解封由用户手动「探一次」确认（`/api/dy/freeze {op:probe}`）。"""
            return dy_fill_one(a, mode=mode)

        def record(a, ok, how, msg):
            if ok:
                t["ok"] += 1
                prof = get_profile(a) or {}
                # 注销号也算「这条线索走完了」，单独计数：它不是补全成功（无资料可补），
                # 但也不该留在待补列表里反复重试。
                if how == "gone" or prof.get("gone"):
                    t["gone"] = t.get("gone", 0) + 1
                t["log"].append({"author": a, "state": "ok", "how": how,
                                 "nick": prof.get("nickname") or "",
                                 "dy": prof.get("dy_id") or "",
                                 "fans": prof.get("follower") or 0,
                                 "bg": bool(prof.get("bg"))})
            else:
                t["fail"] += 1
                t["log"].append({"author": a, "state": "none", "msg": msg})

        failed = []
        for i, a in enumerate(authors):
            if t.get("stop"):
                t["state"] = "stopped"
                break
            # 人工查无：人工确认过查不到的，批量时直接划过，不发请求
            if (get_profile(a) or {}).get("nf"):
                t["log"].append({"author": a, "state": "nf", "msg": "人工查无，跳过"})
                t["done"] = i + 1
                continue
            t["current"] = a
            try:
                ok, how, msg = attempt(a)
            except Exception as e:                             # noqa: BLE001
                if type(e).__name__ == "RateLimited":
                    # 风控：这个出口已经被盯上，立刻收手，不再发任何请求
                    t["state"] = "blocked"
                    t["blocked"] = str(e)[:180]
                    t["stop"] = True
                    t["log"].append({"author": a, "state": "block", "msg": str(e)[:180]})
                    break
                ok, how, msg = False, "", str(e)[:120]
            if not ok and how not in ("sugmiss", "sugnocard"):
                failed.append(a)          # 查无此号/没发卡的别再重试，重试也是白发一趟
            record(a, ok, how, msg)
            t["done"] = i + 1
            if i < len(authors) - 1 and not t.get("stop"):
                # 联想通道 → GAP_SUG；主页接口 → gap；动过搜索 → GAP_SEARCH
                time.sleep(random.uniform(*_gap_for(ok, how, gap, fixed)))
        # 首轮跑完：把失败的排到末尾整体重试一轮 —— 很多失败是临时的
        # （风控抖动、搜索偶发空结果），歇过一阵再搜常常就有了。
        # 重试成功的把 fail 挪回 ok；再失败维持原判（dy_fill_one 会刷新「待人工」原因）
        if failed and not t.get("stop"):
            t["log"].append({"author": "", "state": "phase",
                             "msg": "首轮完成，末尾重试 %d 个失败的" % len(failed)})
            for a in failed:
                if t.get("stop"):
                    t["state"] = "stopped"
                    break
                t["current"] = a
                try:
                    ok, how, msg = attempt(a)
                except Exception as e:                         # noqa: BLE001
                    if type(e).__name__ == "RateLimited":
                        t["state"] = "blocked"
                        t["blocked"] = str(e)[:180]
                        t["stop"] = True
                        t["log"].append({"author": a, "state": "block", "msg": str(e)[:180]})
                        break
                    ok, how, msg = False, "", str(e)[:120]
                if ok:
                    t["fail"] -= 1
                    record(a, True, (how or "retry") + "+retry", "")
                else:
                    t["log"].append({"author": a, "state": "none", "msg": msg})
                time.sleep(random.uniform(*_gap_for(ok, how, gap, fixed)))
        # 游客通道跑完仍没搞定的，统一挂「待细查」，等登录接口单独复核。
        # （联想抽风 sugerr 在 dy_fill_one 里不打死标记，这里补一次，保证列表不漏人）
        if (mode or FILL_CHANNEL["mode"]) == "visitor":
            for a in failed:
                try:
                    prof = get_profile(a) or {}
                    # 已有「待细查」的保留原来那条更具体的原因，不被这句笼统原因盖掉
                    if not (prof.get("nickname") or "").strip() and not prof.get("review"):
                        mark_review(a, "游客接口跑完仍没查到")
                except Exception:
                    pass
        if t.get("state") == "running":
            t["state"] = "done"
        t["finished"] = time.time()

    threading.Thread(target=run, daemon=True).start()
    return tid


def batch_start(body):
    """真正启动一个批量补全。`/api/dy/batch` 和「定时开跑」共用这一份逻辑，
    免得两处判断走偏（尤其是并发守卫）。返回给前端的 dict 原样返回。"""
    # 并发守卫：同一时间只允许一个批量任务在跑（dy_repair / dy_batch 共用限流池，
    # 两个批次并行只会互相挤占频率额度，双双超频失败）
    running = [t for t in DY_TASK.values() if t.get("state") == "running"]
    if running:
        t0 = running[0]
        return {"ok": False, "running": True, "id": t0["id"],
                "error": "已有批量任务在跑（%d/%d），等它结束或点停止"
                         % (t0["done"], t0["total"])}
    # 冻结守卫：搜索端点被判风控后，在解冻前**一个请求都不许发**。
    # 这是 2026-11-14 的硬教训 —— 惩罚期里反复试会把封禁无限续期。
    #
    # 例外：游客联想通道（channel=visitor）压根不碰 discover/search ——
    # 它走 /aweme/v1/web/search/sug/，是另一条独立的接口线，命中后接主页接口，
    # 也跟搜索配额无关。搜索冻结对它没有意义，硬拦只会白白浪费时间。
    import dyfetch
    channel = (body.get("channel") or "visitor").strip().lower()
    if channel not in ("visitor", "login"):
        channel = "visitor"
    FILL_CHANNEL["mode"] = channel
    gap_fixed = _gap_of(body)
    if channel != "visitor":
        left, fz = dyfetch.freeze_left()
        if left > 0 and not body.get("force"):
            return {"ok": False, "frozen": True, "left": left,
                    "error": "搜索端点还在风控冻结期（%s），剩 %.1f 小时。期间不发任何搜索请求；"
                             "要提前确认是否解封，点「探一次」。"
                             "（想绕开就选「游客联想」通道，它不碰搜索）"
                             % (fz.get("reason") or "未解除", left / 3600.0)}
    authors = [a.strip() for a in (body.get("authors") or []) if a and a.strip()]
    only_failed = bool(body.get("failed"))
    mode = (body.get("mode") or "").strip()
    if mode == "incomplete":
        # 只补「资料不全」的：有 sec_uid 的打接口，没有的退回搜索。
        # retry=True 时连「待人工」一起重跑（除「抖音未公开 IP 属地」这类无解的）
        retry = bool(body.get("retry"))
        if not authors:
            authors = q_incomplete(include_fail=retry)
        if not authors:
            return {"ok": False, "error": "没有资料不全的作者"}
        return {"ok": True, "id": dy_repair(authors, mode=channel, fixed=gap_fixed),
                "count": len(authors), "mode": "incomplete",
                "channel": channel, "gap": gap_fixed}
    if not authors:
        # 没指定就按「还没补全的」全量排队，不限数量
        authors = q_fill_targets(limit=int(body.get("limit") or 0), only_failed=only_failed)
    if not authors:
        return {"ok": False, "error": "没有需要补全的作者"}
    return {"ok": True, "id": dy_batch(authors, mode=channel, fixed=gap_fixed),
            "count": len(authors), "channel": channel, "gap": gap_fixed}


# ---------------------------------------------------------------- 定时开跑
# 用户睡觉前挂一个「N 秒后自动开跑」：状态落盘到 data/fill_schedule.json，
# 服务中途重启也会照着这个时间点接着等（不会因为重启就丢）。
SCHED_PATH = DATA / "fill_schedule.json"
SCHED = {"at": 0.0, "payload": {}}
SCHED_LOCK = threading.Lock()
_SCHED_TH = {"t": None}


def _sched_save():
    try:
        with SCHED_LOCK:
            data = {"at": SCHED["at"], "payload": SCHED["payload"]}
        SCHED_PATH.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
    except Exception as e:                                    # noqa: BLE001
        print("[sched] 定时任务落盘失败:", str(e)[:100], flush=True)


def _sched_clear():
    with SCHED_LOCK:
        SCHED["at"] = 0.0
        SCHED["payload"] = {}
    try:
        SCHED_PATH.unlink()
    except Exception:
        pass


def dy_freeze(d):
    """搜索端点的风控冻结：查询 / 手动探一次 / 直接解冻。

    为什么要有这个东西（2026-11-14 教训）：以前的批量任务撞到限频会「等一会儿再
    重试」，整夜每 ~30 分钟戳一次搜索接口，惩罚期被一次次续期，平时 1~2 小时自己
    就好的封禁，被我们喂成了一整天都没解。现在的规矩是：
      1. 撞到限频 → 冻结 1 小时并写盘（`data/search_freeze.json`），冻结期内
         `api_search` 直接抛，一个请求都不发；
      2. 解封只认人：用户点「探一次」才发**一次**请求，通了自动解冻；
      3. 任何后台循环都不许自己回来重试。
    """
    op = (d.get("op") or "status").strip()
    import dyfetch
    left, fz = dyfetch.freeze_left()
    base = {"frozen": left > 0, "left": left,
            "left_text": ("%.1f 小时" % (left / 3600.0)) if left > 0 else "未冻结",
            "reason": fz.get("reason") or "", "hits": fz.get("hits") or 0,
            "since": time.strftime("%m-%d %H:%M", time.localtime(fz["since"])) if fz.get("since") else ""}
    if op == "clear":
        dyfetch.freeze_clear()
        return dict(base, ok=True, frozen=False, left=0, left_text="未冻结",
                    msg="已手动解冻（没有发请求，是不是真通了还得跑起来才知道）")
    if op == "probe":
        if left > 0 and not d.get("force"):
            return dict(base, ok=False, error="还在冻结期（剩 %.1f 小时）。"
                                              "确实想现在试一次就带 force" % (left / 3600.0))
        dyfetch.freeze_clear()          # 先解冻，否则 api_search 自己就把请求挡了
        try:
            items, err = dyfetch.api_search("抖音", limit=3)
        except Exception as e:          # noqa: BLE001
            left2, fz2 = dyfetch.freeze_left()
            if left2 <= 0:              # 抛了却没重新冻结（比如签名器问题）→ 保守冻上
                dyfetch.freeze_set(dyfetch.FREEZE_HOURS, str(e)[:40])
                left2 = dyfetch.freeze_left()[0]
            return {"ok": False, "frozen": True, "probe": True, "left": left2,
                    "left_text": "%.1f 小时" % (left2 / 3600.0),
                    "reason": fz2.get("reason") or str(e)[:60],
                    "error": "还是不通：%s" % str(e)[:120]}
        if items:
            return {"ok": True, "frozen": False, "probe": True, "left": 0,
                    "left_text": "未冻结", "n": len(items),
                    "msg": "搜索通了（返回 %d 个用户），已解冻，可以开跑" % len(items)}
        dyfetch.freeze_set(dyfetch.FREEZE_HOURS, "探一次没有结果")
        left2 = dyfetch.freeze_left()[0]
        return {"ok": False, "frozen": True, "probe": True, "left": left2,
                "left_text": "%.1f 小时" % (left2 / 3600.0),
                "error": "还是不通：%s" % (err or "空响应")}
    return dict(base, ok=True)


def sched_info():
    """给前端/curl 看：还有多久开跑"""
    with SCHED_LOCK:
        at, payload = SCHED["at"], dict(SCHED["payload"])
    if not at:
        return {"pending": False}
    left = int(max(0, at - time.time()))
    return {"pending": True, "at": at, "in": left, "label": payload.get("label") or "批量补全",
            "clock": time.strftime("%H:%M:%S", time.localtime(at)),
            "left_text": ("%d 小时 %d 分" % (left // 3600, left % 3600 // 60)) if left >= 3600
                         else ("%d 分 %d 秒" % (left // 60, left % 60))}


def _sched_loop():
    with SCHED_LOCK:
        at, payload = SCHED["at"], dict(SCHED["payload"])
    if not at:
        return
    while True:                        # 每 30 秒醒一次，机器睡眠/时间跳变都不怕
        left = at - time.time()
        if left <= 0:
            break
        time.sleep(min(left, 30.0))
    label = payload.get("label") or "批量补全"
    print("[sched] 到点，开始%s" % label, flush=True)
    tries = 0
    while True:
        tries += 1
        try:
            r = batch_start(payload)
        except Exception as e:                                # noqa: BLE001
            r = {"ok": False, "error": str(e)[:160]}
        print("[sched] 启动结果 %s" % json.dumps(r, ensure_ascii=False)[:220], flush=True)
        if r.get("ok"):
            break
        if tries >= 6:                 # 半小时一次，最多重试 6 次
            print("[sched] 连续 %d 次没启动起来，这次定时放弃" % tries, flush=True)
            break
        time.sleep(600)
    _sched_clear()


def _sched_kick():
    t = _SCHED_TH.get("t")
    if t and t.is_alive():
        return
    t = threading.Thread(target=_sched_loop, daemon=True)
    _SCHED_TH["t"] = t
    t.start()


def schedule_batch(delay, payload=None):
    """delay 秒后自动开一批补全（payload 跟 /api/dy/batch 的 body 一样）"""
    delay = max(5.0, float(delay or 0))
    with SCHED_LOCK:
        SCHED["at"] = time.time() + delay
        SCHED["payload"] = dict(payload or {})
    _sched_save()
    _sched_kick()
    info = sched_info()
    print("[sched] 已排定 %s 后开跑（%s）" % (info.get("left_text"), info.get("clock")),
          flush=True)
    return info


def _sched_resume():
    """服务启动时把落盘的定时任务接回来（没到点就继续等，过了点立刻开跑）"""
    try:
        if not SCHED_PATH.exists():
            return
        d = json.loads(SCHED_PATH.read_text(encoding="utf-8"))
        at = float(d.get("at") or 0)
        if not at:
            return
        with SCHED_LOCK:
            SCHED["at"] = at
            SCHED["payload"] = dict(d.get("payload") or {})
        info = sched_info()
        print("[sched] 接回定时任务：%s（%s）" % (info.get("left_text") or "已到点",
                                                info.get("clock")), flush=True)
        _sched_kick()
    except Exception as e:                                    # noqa: BLE001
        print("[sched] 读取定时任务失败:", str(e)[:100], flush=True)


# 这些失败原因是「环境/对方账号」造成的，重试也是同样结果，不再自动重跑
NO_RETRY_REASON = ("抖音未公开 IP 属地", "账号已注销", "账号已封禁")


def q_incomplete(limit=0, include_fail=False):
    """资料不全、值得再跑一次的作者。

    两类：
    1) 有 sec_uid 但 IP属地还空着（历史数据，直接补打主页接口就行）；
    2) 被打过「待人工」标记、但原因不是「抖音未公开 IP 属地」的 —— 包括早期模糊匹配
       误判、接口临时失败、没有 sec_uid 的。这类重跑时走搜索，能对上号就自动改好。
       「待人工」不是永久黑名单，否则早期一次误判会把人永久卡死。
    """
    conn = connect()
    cond = ("(COALESCE(fail,0)=0"
            " AND COALESCE(sec_uid,'')<>'' AND COALESCE(nickname,'')<>''"
            " AND COALESCE(ip_loc,'')='')")
    args = []
    if include_fail:
        cond += (" OR (COALESCE(fail,0)=1 AND COALESCE(fail_reason,'') NOT IN (%s))"
                 % ",".join("?" * len(NO_RETRY_REASON)))
        args.extend(NO_RETRY_REASON)
    sql = ("SELECT author, nickname, sec_uid, ip_loc, fail_reason FROM profiles"
           " WHERE " + cond + " ORDER BY follower DESC")
    if limit:
        sql += " LIMIT %d" % int(limit)
    rows = conn.execute(sql, args).fetchall()
    conn.close()
    return [r["author"] for r in rows]


def dy_repair(authors, gap=(0.25, 0.6), mode=None, fixed=None):
    """把「资料不全」的作者补齐。

    和批量补全走同一条 dy_refill：有 sec_uid 直打主页接口，没有的退回搜索，
    完成后头像/背景图/认证等一起落库（不再有「这条路抓背景图、那条路不抓」）。
    """
    tid = "dr%d" % int(time.time() * 1000)
    DY_TASK[tid] = {"id": tid, "state": "running", "total": len(authors), "done": 0,
                    "ok": 0, "fail": 0, "log": [], "current": "", "started": time.time(),
                    "channel": mode or FILL_CHANNEL["mode"], "gap": fixed}
    t = DY_TASK[tid]

    def run():
        for i, a in enumerate(authors):
            if t.get("stop"):
                t["state"] = "stopped"
                break
            # 人工查无：不发请求（补缺字段也一样跳过）
            if (get_profile(a) or {}).get("nf"):
                t["log"].append({"author": a, "state": "nf", "msg": "人工查无，跳过"})
                t["done"] = i + 1
                continue
            t["current"] = a
            # 限频：和 dy_batch 一样**整批立刻停手**，绝不后台自动重试
            try:
                ok, how, prof = dy_refill(a, mode=mode)
            except Exception as e:                             # noqa: BLE001
                if type(e).__name__ == "RateLimited":
                    t["state"] = "blocked"
                    t["blocked"] = str(e)[:180]
                    t["stop"] = True
                    t["log"].append({"author": a, "state": "block", "msg": str(e)[:180]})
                    break
                ok, how, prof = False, "", str(e)[:120]
            if ok and isinstance(prof, dict):
                t["ok"] += 1
                t["log"].append({"author": a, "state": "ok", "how": how,
                                 "nick": prof.get("nickname") or "",
                                 "dy": prof.get("dy_id") or "",
                                 "fans": prof.get("follower") or 0,
                                 "bg": bool(prof.get("bg"))})
            else:
                t["fail"] += 1
                t["log"].append({"author": a, "state": "none",
                                 "msg": prof if isinstance(prof, str) else "没返回"})
            t["done"] = i + 1
            if i < len(authors) - 1 and not t.get("stop"):
                time.sleep(random.uniform(*_gap_for(ok, how, gap, fixed)))
        if t.get("state") == "running":
            t["state"] = "done"
        t["finished"] = time.time()

    threading.Thread(target=run, daemon=True).start()
    return tid


def q_fill_targets(limit=0, only_failed=False, skip_filled=True):
    """还要补的作者：没资料的、或者上次失败打了标记的"""
    conn = connect()
    sql = """
        SELECT v.author AS author, COUNT(*) n,
               COALESCE(p.nickname,'') nick, COALESCE(p.fail,0) fail,
               COALESCE(p.sec_uid,'') sec
        FROM videos v LEFT JOIN profiles p ON p.author = v.author
        WHERE v.missing=0 AND v.author IS NOT NULL AND v.author<>''
    """
    if only_failed:
        sql += " AND COALESCE(p.fail,0)=1"
    elif skip_filled:
        sql += (" AND (p.author IS NULL OR COALESCE(p.nickname,'')='' "
                "OR COALESCE(p.sec_uid,'')='')")
    # 人工查无的绝不再进候选：人工确认过查不到，重试也是白发请求
    sql += " AND COALESCE(p.nf,0)=0"
    # 失败过 / 待细查的排到最后：先补没试过的，免得每次一开跑就先撞一排旧失败
    # （待细查的还留在 targets 里 —— 换个通道或者过几天，联想常常就又有了）
    sql += (" GROUP BY v.author"
            " ORDER BY COALESCE(p.review,0) ASC, COALESCE(p.fail,0) ASC, n DESC")
    if limit:
        sql += " LIMIT %d" % int(limit)
    rows = conn.execute(sql).fetchall()
    conn.close()
    return [r["author"] for r in rows]


def q_review(limit=0):
    """「待细查」列表：游客接口没查到、等登录接口复核的作者。

    游客通道只打联想接口（search/sug），能力本来就比「登录 + 搜索」弱：英文短号、
    下划线号、刚改过号的作者经常联想不出来，但登录通道一次就命中。所以这类不判死刑，
    单独列出来，由用户挑个时间用登录接口批量复核。

    数作品数用**一次 GROUP BY 预聚合再 LEFT JOIN**，不用相关子查询：
    子查询版本是「每个待细查作者各扫一遍 videos」，执行计划一度被优化器选中
    idx_videos_missing（实际命中 4.4 万行），2920 人 × 4.4 万行 = 207 秒，接口直接超时。
    预聚合是全表只扫一遍（O(视频数) 而不是 O(人数 × 视频数)），实测 0.05~0.18 秒。
    """
    conn = connect()
    sql = """
        SELECT p.author AS author, COALESCE(p.review_reason,'') reason,
               COALESCE(p.nickname,'') nick, COALESCE(p.dy_id,'') dy,
               COALESCE(p.fail,0) fail, COALESCE(p.fail_reason,'') fmsg,
               COALESCE(p.updated_at,0) at,
               COALESCE(c.n,0) n
        FROM profiles p
        LEFT JOIN (SELECT author, COUNT(*) AS n FROM videos
                    WHERE missing=0 AND author IS NOT NULL AND author<>''
                    GROUP BY author) c ON c.author = p.author
        WHERE COALESCE(p.review,0)=1 AND COALESCE(p.nf,0)=0
        ORDER BY CASE WHEN COALESCE(p.review_reason,'') LIKE '%未发用户卡%' THEN 0 ELSE 1 END,
                 n DESC, at DESC
    """
    if limit:
        sql += " LIMIT %d" % int(limit)
    rows = conn.execute(sql).fetchall()
    conn.close()
    return [{"author": r["author"], "reason": r["reason"] or "",
             "nickname": r["nick"] or "", "dy_id": r["dy"] or "",
             "n": r["n"] or 0, "at": r["at"] or 0,
             "fail": bool(r["fail"]), "fail_reason": r["fmsg"] or ""} for r in rows]


def review_start(body):
    """处理「待细查」列表。默认走**登录接口**：它带 cookie，联想拿不到还能退搜索，
    结论才算终审；复核成功会自动清掉 review，失败的按老方案改打「待人工」。

    body: {authors?, limit?, gap?, channel?, force?} —— 不传 authors 就取全部待细查。
    """
    body = body if isinstance(body, dict) else {}
    channel = _channel_of(body) or "login"
    authors = [str(a).strip() for a in (body.get("authors") or []) if str(a).strip()]
    if not authors:
        authors = [x["author"] for x in q_review(limit=int(body.get("limit") or 0))]
    if not authors:
        return {"ok": False, "error": "待细查列表是空的"}
    b = dict(body)
    b["authors"] = authors
    b["channel"] = channel
    b.pop("mode", None)          # 别落进「补全缺字段」那条分支
    r = batch_start(b)
    if r.get("ok"):
        r["mode"] = "review"
        r["count"] = len(authors)
    return r


def q_stats():
    conn = connect()
    total = conn.execute("SELECT COUNT(*) FROM videos WHERE missing=0").fetchone()[0]
    authors = conn.execute("SELECT COUNT(DISTINCT author) FROM videos WHERE missing=0 "
                           "AND author IS NOT NULL AND author<>''").fetchone()[0]
    noauthor = conn.execute("SELECT COUNT(*) FROM videos WHERE missing=0 "
                            "AND (author IS NULL OR author='')").fetchone()[0]
    favs = conn.execute("SELECT COUNT(*) FROM fav WHERE id NOT GLOB 'dy_*'").fetchone()[0]
    liked = conn.execute("SELECT COUNT(*) FROM liked WHERE id NOT GLOB 'dy_*'").fetchone()[0]
    fav_dy = conn.execute("SELECT COUNT(*) FROM fav WHERE id GLOB 'dy_*'").fetchone()[0]
    liked_dy = conn.execute("SELECT COUNT(*) FROM liked WHERE id GLOB 'dy_*'").fetchone()[0]
    followed = conn.execute("SELECT COUNT(*) FROM followed").fetchone()[0]
    watched = conn.execute("SELECT COUNT(*) FROM history").fetchone()[0]
    need = conn.execute("SELECT COUNT(DISTINCT v.author) FROM videos v WHERE missing=0 "
                        "AND v.author IS NOT NULL AND v.author<>'' "
                        "AND v.author NOT IN (SELECT author FROM profiles "
                        "WHERE COALESCE(nickname,'')<>'' OR COALESCE(nf,0)=1)"
                        ).fetchone()[0]
    missing = conn.execute("SELECT COUNT(*) FROM videos WHERE missing=1").fetchone()[0]
    review = conn.execute("SELECT COUNT(*) FROM profiles WHERE COALESCE(review,0)=1"
                          ).fetchone()[0]
    # 待人工只算「连人都没对上号」的（没有昵称），口径同 q_authors 的 st=fail：
    # 有昵称 = 已核对，后面补字段的失败不进这个池子
    failn = conn.execute("SELECT COUNT(*) FROM profiles WHERE COALESCE(fail,0)=1"
                         " AND COALESCE(nickname,'')=''"
                         ).fetchone()[0]
    roots = conn.execute("SELECT root, COUNT(*) n FROM videos WHERE missing=0 GROUP BY root").fetchall()
    conn.close()
    return {"total": total, "authors": authors, "noauthor": noauthor, "fav": favs,
            "liked": liked, "followed": followed, "watched": watched, "need_fill": need,
            "liked_dy": liked_dy, "fav_dy": fav_dy,
            "review": review, "fail": failn,
            "missing": missing, "roots": [{"name": r["root"], "n": r["n"]} for r in roots]}


def _mark_info(info):
    """标记接口里顺手带的线上作品快照 → 存成 JSON。
    展示字段（文案/作者/头像/封面/点赞数/原链）和**播放地址**（视频直链、图文每一项、
    背景音乐，都是本地代理路径 `/dyvid?u=` `/dyimg?u=`）一起存。
    这样点赞/收藏列表点开就能直接播，不用再去抖音拉列表——那是用户明确禁止的。"""
    if not isinstance(info, dict):
        return None
    keep = ("desc", "nickname", "author", "author_key", "avatar", "sec_uid",
            "cover", "raw_cover", "digg", "digged", "at", "url", "duration",
            "src", "imgs", "music", "music_title")
    d = {k: info.get(k) for k in keep if info.get(k) not in (None, "", [], {})}
    return json.dumps(d, ensure_ascii=False) if d else None


def _mark_set(conn, tb, vid, info):
    """写入标记：没带快照就沿用旧值（重复点赞/收藏不把快照抹掉）"""
    j = _mark_info(info)
    if j is None:
        old = conn.execute(f"SELECT info FROM {tb} WHERE id=?", (vid,)).fetchone()
        j = old["info"] if old else None
    conn.execute(f"INSERT OR REPLACE INTO {tb}(id,ts,info) VALUES(?,?,?)",
                 (vid, time.time(), j))


def q_collections():
    """收藏夹列表 + 每个夹里各有多少（本地作品 / 抖音作品分开数）+ 未分类多少。
    收藏项（fav.id）就是本地视频 id 或 dy_<作品id>，两本账都能归档。"""
    conn = connect()
    try:
        rows = conn.execute("""
            SELECT c.id, c.name,
                   SUM(CASE WHEN ci.vid GLOB 'dy_*' THEN 0 ELSE 1 END) AS n_local,
                   SUM(CASE WHEN ci.vid GLOB 'dy_*' THEN 1 ELSE 0 END) AS n_dy
            FROM collections c LEFT JOIN coll_items ci ON ci.coll_id = c.id
            GROUP BY c.id ORDER BY COALESCE(c.ord, 1000000000), c.id
        """).fetchall()
        unf = conn.execute("""
            SELECT SUM(CASE WHEN f.id GLOB 'dy_*' THEN 0 ELSE 1 END),
                   SUM(CASE WHEN f.id GLOB 'dy_*' THEN 1 ELSE 0 END)
            FROM fav f
            WHERE NOT EXISTS(SELECT 1 FROM coll_items ci WHERE ci.vid = f.id)
        """).fetchone()
    finally:
        conn.close()
    return {"ok": True,
            "items": [{"id": r["id"], "name": r["name"],
                       "n_local": r["n_local"] or 0, "n_dy": r["n_dy"] or 0} for r in rows],
            "unfiled": {"local": (unf[0] or 0) if unf else 0,
                        "dy": (unf[1] or 0) if unf else 0}}


def set_coll(vid, coll_id):
    """把一条收藏归到某个夹（coll_id=0 → 退回未分类）"""
    conn = connect()
    if coll_id:
        conn.execute("INSERT OR REPLACE INTO coll_items(vid, coll_id, ts) VALUES(?,?,?)",
                     (vid, int(coll_id), time.time()))
    else:
        conn.execute("DELETE FROM coll_items WHERE vid=?", (vid,))
    conn.commit()
    conn.close()


def set_fav(vid, on, info=None):
    conn = connect()
    if on:
        _mark_set(conn, "fav", vid, info)
    else:
        conn.execute("DELETE FROM fav WHERE id=?", (vid,))
        conn.execute("DELETE FROM coll_items WHERE vid=?", (vid,))
    conn.commit()
    conn.close()


def set_liked(vid, on, info=None):
    conn = connect()
    if on:
        _mark_set(conn, "liked", vid, info)
    else:
        conn.execute("DELETE FROM liked WHERE id=?", (vid,))
    conn.commit()
    conn.close()


def set_followed(author, on):
    conn = connect()
    if on:
        conn.execute("INSERT OR REPLACE INTO followed(author,ts) VALUES(?,?)",
                     (author, time.time()))
    else:
        conn.execute("DELETE FROM followed WHERE author=?", (author,))
    conn.commit()
    conn.close()


def save_progress(vid, pos, dur):
    """记录看到第几秒，用于「继续观看」和续播"""
    conn = connect()
    conn.execute(
        "INSERT INTO history(id,ts,pos,dur) VALUES(?,?,?,?) "
        "ON CONFLICT(id) DO UPDATE SET ts=excluded.ts, pos=excluded.pos, dur=excluded.dur",
        (vid, time.time(), float(pos or 0), float(dur or 0)))
    conn.commit()
    conn.close()


def del_progress(vid):
    conn = connect()
    conn.execute("DELETE FROM history WHERE id=?", (vid,))
    conn.commit()
    conn.close()


def q_history(params):
    limit = min(int(params.get("limit", ["80"])[0] or 80), 500)
    conn = connect()
    rows = conn.execute("""
        SELECT v.id, v.author, v.title, v.root, v.size, v.mtime, v.name, v.douyin, v.aweme, v.path,
               COALESCE(v.ntime,0) AS ntime,
               COALESCE(v.ndigg,0) AS ndigg,
               h.ts AS wts, h.pos, h.dur,
               EXISTS(SELECT 1 FROM fav WHERE fav.id = v.id) AS fav,
               COALESCE(p.nickname,'') AS p_nick, COALESCE(p.avatar_file,'') AS p_ava,
               COALESCE(p.follower,0) AS p_fans, COALESCE(p.dy_id,'') AS p_dy,
               COALESCE(p.sec_uid,'') AS p_sec, COALESCE(p.signature,'') AS p_sig,
               COALESCE(p.following,0) AS p_follow, COALESCE(p.likes,0) AS p_likes,
               COALESCE(p.works,0) AS p_works, COALESCE(p.ip_loc,'') AS p_ip,
               COALESCE(p.age,0) AS p_age, COALESCE(p.gender,'') AS p_gender,
               COALESCE(p.city,'') AS p_city,
               COALESCE(p.updated_at,0) AS p_at
        FROM history h JOIN videos v ON v.id = h.id
        LEFT JOIN profiles p ON p.author = v.author
        WHERE v.missing = 0
        ORDER BY h.ts DESC LIMIT ?
    """, (limit,)).fetchall()
    conn.close()
    return {"items": [{
        "id": r["id"],
        "author": r["author"] or "",
        "douyin": r["douyin"] or "",
        "aweme": r["aweme"] or "",
        "title": r["title"] or r["name"],
        "name": r["name"] or "",
        # 完整路径：播放页点文件名要复制它（只复制文件名还得自己去目录里翻）
        "path": r["path"] if "path" in r.keys() else "",
        "root": r["root"] or "",
        "size": r["size"],
        "mtime": r["mtime"],
        # 文件名里的发布时间（`[202611151128·669]` 的第一段），0 = 文件名里没有。
        # 前端「时间用发布」开关打开时优先用它，否则用 mtime（文件属性时间）。
        "ntime": (r["ntime"] if "ntime" in r.keys() else 0) or 0,
        # 文件名里的点赞数（块的第二段，下载那一刻的快照），0 = 没有 / 下载时没赞。
        "ndigg": (r["ndigg"] if "ndigg" in r.keys() else 0) or 0,
        # 已经在归档目录里 → 播放页显示「已归档」、不再重复归档
        "archived": _is_archived(r["path"] if "path" in r.keys() else "",
                                 r["aweme"] if "aweme" in r.keys() else "",
                                 r["root"] if "root" in r.keys() else ""),
        "fav": bool(r["fav"]),
        "pos": r["pos"] or 0,
        "dur": r["dur"] or 0,
        "watched_at": r["wts"] or 0,
        "album": (album_parse(r["album"]) if "album" in r.keys() else None),
        "nickname": r["p_nick"] or "",
        "avatar_file": r["p_ava"] or "",
        "follower": r["p_fans"] or 0,
        "dy_id": r["p_dy"] or "",
        "sec_uid": r["p_sec"] or "",
        "signature": r["p_sig"] or "",
        "following": r["p_follow"] or 0,
        "likes": r["p_likes"] or 0,
        "works": r["p_works"] or 0,
        "ip_loc": r["p_ip"] or "",
        "age": r["p_age"] or 0,
        "gender": r["p_gender"] or "",
        "city": r["p_city"] or "",
        "profile_at": r["p_at"] or 0,
    } for r in rows], "total": len(rows)}


def media_path(vid):
    conn = connect()
    row = conn.execute("SELECT path FROM videos WHERE id=?", (vid,)).fetchone()
    conn.close()
    return row["path"] if row else None


def media_ctype(path):
    """按**文件内容**给图片定 Content-Type。

    老版本的坑：抖音素材本来是 webp，却存成了 `.jpg`（后缀和内容不一致），
    按后缀猜会回 image/jpeg，浏览器可能不认 → 预览一片空白。这里嗅一下文件头，
    后缀是啥都不影响显示（新下载的文件后缀本身就已经是对的）。
    """
    ext = os.path.splitext(path)[1].lower()
    if ext == ".mp4":
        return "video/mp4"
    if ext in AUD_EXT or ext in (".mp3", ".m4a"):
        return mimetypes.guess_type(path)[0] or "audio/mpeg"
    try:
        with open(path, "rb") as f:
            head = f.read(16)
    except OSError:
        return mimetypes.guess_type(path)[0] or "application/octet-stream"
    if head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        return "image/webp"
    if head[:3] == b"\xff\xd8\xff":
        return "image/jpeg"
    if head[:8] == b"\x89PNG\r\n\x1a\n":
        return "image/png"
    if head[:6] in (b"GIF87a", b"GIF89a"):
        return "image/gif"
    return mimetypes.guess_type(path)[0] or "application/octet-stream"


def album_file(vid, n):
    """图文作品的第 n 个素材 / 背景音乐的真实路径。n 只当序号用，路径从清单里取。"""
    conn = connect()
    row = conn.execute("SELECT path, album FROM videos WHERE id=?", (vid,)).fetchone()
    conn.close()
    if not row:
        return None
    al = album_parse(row["album"])
    if not al:
        return None
    d = os.path.dirname(row["path"] or "")
    if str(n).lower() == "bgm":
        name = al.get("bgm") or ""
    else:
        try:
            i = int(n)
        except Exception:                                  # noqa: BLE001
            return None
        files = al["files"]
        if i < 0 or i >= len(files):
            return None
        name = files[i].get("f") or ""
    if not name:
        return None
    p = os.path.join(d, os.path.basename(name))
    return p if os.path.exists(p) else None


# ---------------------------------------------------------------- thumbnails

def make_thumb(vid, path):
    out = THUMBS / f"{vid}.jpg"
    if out.exists() and out.stat().st_size > 0:
        return out
    with _thumb_sem:
        if out.exists() and out.stat().st_size > 0:
            return out
        flags = 0
        if os.name == "nt":
            flags = subprocess.CREATE_NO_WINDOW
        for ss in ("0.5", "0", "1.5"):
            tmp = THUMBS / f"{vid}.{threading.get_ident()}.part.jpg"
            cmd = ["ffmpeg", "-y", "-v", "error", "-ss", ss, "-i", path,
                   "-frames:v", "1", "-vf", "scale=480:-2", "-q:v", "5", str(tmp)]
            try:
                subprocess.run(cmd, timeout=30, creationflags=flags,
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            except Exception:
                return None
            if tmp.exists() and tmp.stat().st_size > 0:
                tmp.replace(out)
                return out
        return None


# ---------------------------------------------------------------- transcode

def start_fix(vid):
    with _fix_lock:
        if _fix.get(vid) == "running":
            return "running"
        _fix[vid] = "running"
    out = FIXDIR / f"{vid}.mp4"
    if out.exists() and out.stat().st_size > 0:
        _fix[vid] = "done"
        return "done"

    def run():
        src = media_path(vid)
        if not src:
            _fix[vid] = "error"
            return
        flags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
        tmp = FIXDIR / f"{vid}.part.mp4"
        cmd = ["ffmpeg", "-y", "-v", "error", "-i", src,
               "-c:v", "libx264", "-preset", "veryfast", "-crf", "23",
               "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", str(tmp)]
        try:
            subprocess.run(cmd, timeout=1200, creationflags=flags,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            if tmp.exists() and tmp.stat().st_size > 0:
                tmp.replace(out)
                _fix[vid] = "done"
            else:
                _fix[vid] = "error"
        except Exception:
            _fix[vid] = "error"

    threading.Thread(target=run, daemon=True).start()
    return "running"


def fix_state(vid):
    if _fix.get(vid):
        return _fix[vid]
    out = FIXDIR / f"{vid}.mp4"
    return "done" if out.exists() and out.stat().st_size > 0 else "idle"


# ---------------------------------------------------------------- 直播录制 → 归档
# 用户 2026-12-29：推荐页 / 直播页上「直播」不是作品（api_detail 查不到，以前点存入会拿
# 上一条作品的残留 id 去下，下成无关视频）。现在油猴识别到直播就弹「录制直播」面板，
# 这里负责：解析直播流 → ffmpeg -c copy 录成分段 mpegts（断流 / 签名过期自动重解析续录）
# → 停止后转封装 mp4（HEVC 打 hvc1）→ 按库里命名规则落到归档目录并扫描入库。
#
# 直播流地址（2026-12-29 第三轮口径）：**匿名 GET `https://live.douyin.com/<web_rid>`
# 页面 HTML，从 SSR 数据块（self.__pace_f）里的 roomInfo.room 解析**（status / title /
# owner 主播资料 / stream_url.flv_pull_url / hls_pull_url 全都有）。
# 🔴 不许再带登录 cookie 去调 `/webcast/room/web/enter/`（无论从用户页面上下文 fetch 还是
# 开直播页）：抖音会当成「同一个账号在另一个地方进入直播间」，把用户正在看的直播顶成
# 「账号已在其他地方进入直播间」（2026-12-29 用户截图）。Python 直连 enter 接口则返回
# 200 空 body（缺页面环境），也别走回头路。

LIVE_STATES = ("resolving", "recording", "stopping", "archiving")
LIVE_KEEP_SECS = 3600
LIVE_JOBS = {}
_LIVE_LOCK = threading.Lock()
_LIVE_SEQ = [0]

_LIVE_UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
            "(KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36")


def _live_ff():
    cfg = load_cfg()
    ff = FT.clean_path((cfg.get("ffmpeg") or "ffmpeg").strip() or "ffmpeg")
    fp = FT.probe_of(ff, (cfg.get("ffprobe") or "").strip())
    return ff, fp


_LIVE_SDK_TO_FLV = {
    "origin": "FULL_HD1", "uhd": "FULL_HD1", "bluray": "FULL_HD1",
    "hd": "HD1", "ld": "SD1", "sd": "SD2",
}
# 直播间页面清晰度菜单实际显示的文字与顺序：原画 / 超清 / 高清 / 标清。
# 对应 flv_pull_url 键：原画=FULL_HD1(origin)、超清=HD1(hd)、高清=SD2(sd)、标清=SD1(ld)。
# 🔴 2026-12-29 用户实测：直播间页面菜单里 origin 显示「原画」（不是 SSR options 里的「蓝光」），
# 且页面菜单固定四项（原画/超清/高清/标清），和我们以前只列有地址的档位对不上。
_LIVE_RES_LABELS = (("FULL_HD1", "原画"), ("HD1", "超清"), ("SD2", "高清"), ("SD1", "标清"))
_LIVE_RES_ORDER = ("FULL_HD1", "HD1", "SD2", "SD1")


def _live_res_label(key, res_list=None):
    key = str(key or "")
    for it in (res_list or []):
        if isinstance(it, dict) and it.get("key") == key:
            return str(it.get("label") or key)
    for k, lab in _LIVE_RES_LABELS:
        if k == key:
            return lab
    return key


def _live_res_list(su):
    """录制面板清晰度下拉 = 直播间页面菜单（原画/超清/高清/标清，高→低固定四项）。

    抖音直播页菜单就固定是这四项（原画对应 FULL_HD1/origin、超清 HD1/hd、高清 SD2/sd、标清 SD1/ld），
    即使某档当前没有独立地址也照样在菜单里；所以这里不按 flv_pull_url 过滤（以前过滤掉 SD2 就少「高清」，
    又把 origin 叫「蓝光」，和直播间页面对不上）。选了没有地址的档由 _live_pick_url 回退并如实返回实际档。
    """
    return [{"key": k, "label": lab} for k, lab in _LIVE_RES_LABELS]


def _live_default_res(su, res_list=None):
    """这间直播间默认清晰度 key：options.default_quality.sdk_key → default_resolution → 列表首个"""
    su = su or {}
    dflt = str(su.get("default_resolution") or "")
    keys = set(k for k, _ in _LIVE_RES_LABELS)
    opts = (((su.get("live_core_sdk_data") or {}).get("pull_data") or {}).get("options") or {})
    if isinstance(opts, dict):
        dq = opts.get("default_quality") or {}
        if isinstance(dq, dict):
            k = _LIVE_SDK_TO_FLV.get(str(dq.get("sdk_key") or "").lower(), "")
            if k and k in keys:
                return k
    if dflt and dflt in keys:
        return dflt
    rl = res_list if res_list is not None else _live_res_list(su)
    if rl:
        return rl[0].get("key") or ""
    return dflt


def _live_pick_url(su, pref=""):
    """stream_url + 用户选的清晰度 → (flv, hls, 实际用的清晰度key, 可选清晰度列表, 默认清晰度)。
    选的档有地址就用；没有就**优先退到比它更低一档里可用的**（按 _LIVE_RES_ORDER 高→低），
    再不行退默认档。"""
    su = su or {}
    flv_map = su.get("flv_pull_url") or {}
    res_list = _live_res_list(su)
    dflt = _live_default_res(su, res_list)
    flv = ""
    used = ""
    if isinstance(flv_map, dict):
        pref = str(pref or "").strip()
        allowed = set(it.get("key") for it in res_list) if res_list else set()
        if pref and flv_map.get(pref) and (not allowed or pref in allowed):
            flv = flv_map.get(pref) or ""
            used = pref
        if not flv:
            order = []
            if pref in _LIVE_RES_ORDER:
                order += list(_LIVE_RES_ORDER[_LIVE_RES_ORDER.index(pref):])
            order += [dflt] + [it.get("key") for it in res_list] + list(_LIVE_RES_ORDER)
            seen_k = set()
            for k in order:
                if not k or k in seen_k:
                    continue
                seen_k.add(k)
                if flv_map.get(k):
                    flv = flv_map.get(k) or ""
                    used = k
                    break
        if not flv and flv_map:
            used, flv = next(iter(flv_map.items()))
            flv = flv or ""
    hls = su.get("hls_pull_url") or ""
    if not hls:
        hm = su.get("hls_pull_url_map") or {}
        if isinstance(hm, dict):
            for k in [dflt] + [it.get("key") for it in res_list] + list(_LIVE_RES_ORDER):
                if k and hm.get(k):
                    hls = hm[k]
                    break
            if not hls and hm:
                hls = next(iter(hm.values()))
    return (flv or ""), (hls or ""), used, res_list, dflt


def _live_tab_host(t):
    try:
        return (urllib.parse.urlparse(t.get("url") or "").hostname or "").lower()
    except Exception:                                        # noqa: BLE001
        return ""


def _live_tabs():
    """当前 Chrome 里开着的普通网页标签页（经 CDP /json/list，只读）。"""
    d = _dy()
    port = d._cdp_port()
    if not port:
        return []
    try:
        arr = d._http_json("http://127.0.0.1:%d/json/list" % port, timeout=4)
    except Exception:                                        # noqa: BLE001
        arr = []
    out = []
    for t in (arr or []):
        if t.get("type") != "page" or not t.get("id") or not t.get("webSocketDebuggerUrl"):
            continue
        u = str(t.get("url") or "")
        if not (u.startswith("https://") or u.startswith("http://")):
            continue
        out.append(t)
    return out


def _live_tab_candidates(web_rid="", exclude=()):
    """用户正开着的、**这个直播间**的直播页（live.douyin.com/<web_rid>）。弹幕只挂它：
    只读复用，绝不为查直播间数据/录弹幕而新开标签页，也绝不在用户页面里调 enter 接口。"""
    ex = set(x for x in (exclude or ()) if x)
    rid = str(web_rid or "")
    out = []
    for t in _live_tabs():
        if t.get("id") in ex:
            continue
        h = _live_tab_host(t)
        if (h == "live.douyin.com" or h.endswith(".live.douyin.com")) and rid \
                and (("/" + rid) in str(t.get("url") or "")):
            out.append(t)
    return out


def _live_parse_room(html):
    """从 live.douyin.com 直播间页面（SSR）里取 roomInfo.room（不登录、不碰浏览器）。

    🔴 不再用登录态请求 `/webcast/room/web/enter/`（2026-12-29 用户反馈：一点录制直播，
    当前页就弹「账号已在其他地方进入直播间」）—— 从页面上下文带 cookie 调 enter 会被
    抖音当成同一个账号在另一个地方进入了直播间，把用户正在看的直播顶掉。
    现在匿名 GET 页面 HTML，SSR（self.__pace_f 数据块）里自带完整 roomInfo。
    """
    if not html:
        return None
    chunks = re.findall(r'self\.__pace_f\.push\(\[1,"((?:[^"\\]|\\.)*)"\]\)', html)
    txt = ""
    for c in chunks:
        try:
            txt += json.loads('"' + c + '"')
        except Exception:                                    # noqa: BLE001
            pass
    if not txt:
        return None
    for key in ('"roomInfo":{"room":', '"roomInfo": {"room":'):
        i = txt.find(key)
        if i < 0:
            continue
        start = i + len(key)
        depth = 0
        in_str = False
        esc = False
        end = -1
        for k in range(start, min(len(txt), start + 400000)):
            ch = txt[k]
            if in_str:
                if esc:
                    esc = False
                elif ch == "\\":
                    esc = True
                elif ch == '"':
                    in_str = False
                continue
            if ch == '"':
                in_str = True
            elif ch == "{":
                depth += 1
            elif ch == "}":
                depth -= 1
                if depth == 0:
                    end = k + 1
                    break
        if end > 0:
            try:
                obj = json.loads(txt[start:end])
                if isinstance(obj, dict):
                    return obj
            except Exception:                                # noqa: BLE001
                pass
    return None


def _live_enter(web_rid, timeout=20, pref=""):
    """查直播间状态 + 直播流地址：匿名 GET `https://live.douyin.com/<web_rid>` 页面，
    从 SSR 数据里解析（不登录、不调 enter 接口、不碰用户 Chrome/账号/标签页）。

    pref=想要的清晰度 key（FULL_HD1/HD1/SD1/SD2；没有就退回默认）。
    返回 dict；ok=False 时 error 是给用户看的一句话。
    """
    web_rid = re.sub(r"\D", "", str(web_rid or ""))
    if not web_rid:
        return {"ok": False, "error": "缺少直播间号"}
    try:
        req = urllib.request.Request(
            "https://live.douyin.com/" + web_rid,
            headers={
                "User-Agent": _LIVE_UA,
                "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
                "Accept-Language": "zh-CN,zh;q=0.9",
                "Referer": "https://live.douyin.com/",
            })
        with urllib.request.urlopen(req, timeout=max(8, int(timeout))) as resp:
            html = resp.read().decode("utf-8", "replace")
    except Exception as e:                                   # noqa: BLE001
        return {"ok": False, "error": "打开直播间页面失败：%s" % (str(e)[:120])}
    try:
        rd = _live_parse_room(html)
        if not rd:
            return {"ok": False, "error": "没找到这个直播间（直播间号不对，或页面没返回数据）"}
        ow = rd.get("owner") or {}
        su = rd.get("stream_url") or {}
        flv, hls, used_res, res_list, dflt_res = _live_pick_url(su, pref)
        ava = ""
        try:
            ava = ((ow.get("avatar_thumb") or {}).get("url_list") or [""])[0]
        except Exception:                                    # noqa: BLE001
            ava = ""
        try:
            status = int(rd.get("status") or 0)
        except Exception:                                    # noqa: BLE001
            status = 0
        return {
            "ok": True, "web_rid": web_rid, "status": status,
            "live": bool(flv or hls) and status == 2,
            "room_id": str(rd.get("id_str") or rd.get("id") or ""),
            "title": str(rd.get("title") or "").strip(),
            "nick": str(ow.get("nickname") or "").strip(),
            "sec_uid": str(ow.get("sec_uid") or "").strip(),
            "uid": str(ow.get("id_str") or ow.get("id") or "").strip(),
            "avatar": ava, "flv": flv, "hls": hls,
            "res": used_res, "res_list": res_list, "default_res": dflt_res,
            "status_str": str(rd.get("status_str") or rd.get("status") or ""),
            "user_count": str(rd.get("user_count_str") or ""),
        }
    except Exception as e:                                   # noqa: BLE001
        return {"ok": False, "error": "解析直播流失败：%s" % (str(e)[:120])}


def _live_fill_info(j, info):
    if info.get("room_id"):
        j["room_id"] = info["room_id"]
    if info.get("title"):
        j["title"] = info["title"]
        j["anchor"] = info.get("nick") or j.get("anchor") or ""
    else:
        if info.get("nick"):
            j["anchor"] = info["nick"]
    if info.get("sec_uid"):
        j["sec_uid"] = info["sec_uid"]
    if info.get("uid"):
        j["uid"] = info["uid"]
    if info.get("avatar"):
        j["avatar"] = info["avatar"]
    if info.get("res_list"):
        j["res_list"] = info["res_list"]
    if info.get("default_res"):
        j["default_res"] = info["default_res"]
    if info.get("res"):
        j["res"] = info["res"]


def _live_set(j, **kw):
    with _LIVE_LOCK:
        j.update(kw)


def _live_dir_bytes(d):
    try:
        return sum(os.path.getsize(os.path.join(d, n)) for n in os.listdir(d)
                   if n.startswith("part-") and n.endswith(".ts"))
    except Exception:                                        # noqa: BLE001
        return 0


def _live_public(j):
    st = j.get("state") or ""
    elapsed = float(j.get("dur") or 0)
    if st == "recording" and j.get("rec_started"):
        elapsed = max(0.0, time.time() - j["rec_started"])
    elif j.get("rec_started") and j.get("rec_stopped"):
        elapsed = max(0.0, j["rec_stopped"] - j["rec_started"])
    return {
        "ok": True, "id": j.get("id") or "", "state": st, "active": st in LIVE_STATES,
        "msg": j.get("msg") or "", "web_rid": j.get("web_rid") or "",
        "room_id": j.get("room_id") or "", "anchor": j.get("anchor") or "",
        "title": j.get("title") or "", "elapsed": round(elapsed, 1),
        "bytes": int(j.get("bytes") or 0), "dur": round(float(j.get("dur") or 0), 2),
        "files": list(j.get("files") or []), "dir": j.get("dir_out") or "",
        "error": j.get("error") or "", "reason": j.get("reason") or "",
        "target": j.get("target") or "", "to_author": j.get("to_author") or "",
        "sec_uid": j.get("sec_uid") or "", "uid": j.get("uid") or "",
        "res": j.get("res") or "", "res_label": _live_res_label(j.get("res") or "", j.get("res_list")),
        "default_res": j.get("default_res") or "",
        "default_res_label": _live_res_label(j.get("default_res") or "", j.get("res_list")),
        "resolutions": list(j.get("res_list") or []),
        "danmaku": bool(j.get("danmaku")), "dm_count": len(j.get("dm") or []),
        "dm_file": j.get("dm_file") or "", "dm_error": j.get("dm_error") or "",
    }


def _live_spawn(j, url, idx):
    """起一段 ffmpeg 录制（copy → mpegts 分段，能安全拼接）。返回 (Popen, part, logfile)"""
    ff, _fp = _live_ff()
    part = os.path.join(j["dir"], "part-%03d.ts" % idx)
    cmd = [ff, "-hide_banner", "-loglevel", "warning", "-y",
           "-rw_timeout", "15000000",
           "-user_agent", _LIVE_UA,
           "-headers", "Referer: https://live.douyin.com/\r\n",
           "-i", url,
           "-map", "0:v:0?", "-map", "0:a:0?",
           "-c", "copy", "-f", "mpegts", part]
    log = open(os.path.join(j["dir"], "ff.log"), "ab")
    kw = {}
    if os.name == "nt":
        kw["creationflags"] = 0x08000000                 # CREATE_NO_WINDOW
    pr = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL,
                          stderr=log, **kw)
    return pr, part, log


def _live_monitor(j, proc, part):
    """盯着 ffmpeg：每 0.35s 更新已录大小；stop 时发 'q' 优雅收尾（Windows 实测可用），
    超时再 terminate/kill。返回退出码。"""
    while True:
        rc = proc.poll()
        if rc is not None:
            return rc
        if j.get("stop"):
            try:
                proc.stdin.write(b"q")
                proc.stdin.flush()
            except Exception:                                # noqa: BLE001
                pass
            try:
                return proc.wait(timeout=8)
            except Exception:                                # noqa: BLE001
                pass
            try:
                proc.terminate()
            except Exception:                                # noqa: BLE001
                pass
            try:
                return proc.wait(timeout=5)
            except Exception:                                # noqa: BLE001
                try:
                    proc.kill()
                except Exception:                            # noqa: BLE001
                    pass
                return -9
        j["bytes"] = _live_dir_bytes(j["dir"])
        time.sleep(0.35)


def _live_probe_media(path):
    """ffprobe 第一段：返回 {'vcodec','acodec','dur'}（拿不到就是空/0）"""
    _ff, fp = _live_ff()
    out = {"vcodec": "", "acodec": "", "dur": 0.0}
    try:
        p = subprocess.run(
            [fp, "-v", "error", "-show_entries",
             "stream=codec_type,codec_name:format=duration", "-of", "json", path],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=60,
            creationflags=(0x08000000 if os.name == "nt" else 0))
        j = json.loads((p.stdout or b"{}").decode("utf-8", "replace") or "{}")
        for s in (j.get("streams") or []):
            if s.get("codec_type") == "video" and not out["vcodec"]:
                out["vcodec"] = (s.get("codec_name") or "").lower()
            if s.get("codec_type") == "audio" and not out["acodec"]:
                out["acodec"] = (s.get("codec_name") or "").lower()
        out["dur"] = float(((j.get("format") or {}).get("duration") or 0) or 0)
    except Exception:                                        # noqa: BLE001
        pass
    return out


def _live_finalize(j):
    """分段 mpegts 拼接 → 单个 mp4（copy，不转码）。返回 mp4 路径与时长（秒）"""
    ff, fp = _live_ff()
    parts = []
    for p in sorted(os.listdir(j["dir"])):
        if p.startswith("part-") and p.endswith(".ts"):
            fpth = os.path.join(j["dir"], p)
            try:
                if os.path.getsize(fpth) > 0:
                    parts.append(fpth)
            except OSError:
                pass
    if not parts:
        raise RuntimeError("没录到内容（直播可能没开播或已结束）")
    lst = os.path.join(j["dir"], "parts.txt")
    with open(lst, "w", encoding="utf-8") as f:
        for p in parts:
            f.write("file '%s'\n" % p.replace("\\", "/"))
    med = _live_probe_media(parts[0])
    out = os.path.join(j["dir"], "record.mp4")
    cmd = [ff, "-hide_banner", "-loglevel", "warning", "-y",
           "-f", "concat", "-safe", "0", "-i", lst,
           "-c", "copy", "-movflags", "+faststart"]
    if med.get("vcodec") == "hevc":
        cmd += ["-tag:v", "hvc1"]                    # 不然 Chrome 不认 hev1
    if med.get("acodec") == "aac":
        cmd += ["-bsf:a", "aac_adtstoasc"]
    cmd += [out]
    try:
        p = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                           timeout=1800,
                           creationflags=(0x08000000 if os.name == "nt" else 0))
    except subprocess.TimeoutExpired:
        raise RuntimeError("转封装超时（录得太长？）")
    if p.returncode != 0 or not os.path.exists(out) or os.path.getsize(out) <= 0:
        err = (p.stderr or b"").decode("utf-8", "replace").strip()[-300:]
        raise RuntimeError("转封装失败：%s" % (err or ("ffmpeg 退出码 %d" % p.returncode)))
    dur = FT.duration(fp, ff, out)
    if dur <= 0:
        dur = float(med.get("dur") or 0)
    return out, dur


def _live_archive(j, mp4, dur):
    """把录好的 mp4 按本地库命名规则归档到 download_root/<作者号目录>/，返回
    (outdir, filename, size, folder)。identity 口径同 _dl_dy：有 to_author 就归目标号，
    否则用直播 enter 接口给的主播资料自动建档（库里已有同 sec_uid 就沿用原 key）。"""
    cfg = load_cfg()
    root = (cfg.get("download_root") or "").strip()
    if not root:
        raise RuntimeError("没有配置归档目录（配置面板 → 归档目录）")
    room_id = str(j.get("room_id") or "")
    if not re.fullmatch(r"\d{19}", room_id):
        raise RuntimeError("拿不到直播间 id（room_id），无法归档")
    nick = (j.get("anchor") or "").strip()
    sec = (j.get("sec_uid") or "").strip()
    uid = (j.get("uid") or "").strip()
    to_author = (j.get("to_author") or "").strip()
    if to_author:
        tk = _move_key_of(to_author)
        tprof = get_profile(tk) if tk else None
        if not tprof:
            raise RuntimeError("目标账号不在本地库里：%s" % to_author)
        key = (tprof.get("author") or tk or "").strip()
        prof = dict(tprof)
        nm_nick = prof.get("nickname") or key
    else:
        au = {"nickname": nick, "sec_uid": sec, "uid": uid}
        pin = {"sec_uid": sec, "uid": uid, "nickname": nick,
               "avatar": j.get("avatar") or ""}
        key = _dl_upsert_author(au, pin) or _dl_key(uid, 60) or _dl_key(nick, 60)
        if not key:
            raise RuntimeError("拿不到主播信息（昵称 / sec_uid），无法归档")
        prof = get_profile(key) or {}
        nm_nick = prof.get("nickname") or nick
    folder = (prof.get("dy_id") or "").strip() or key
    outdir = os.path.join(root, _dl_safe(_dy_wrap(folder), 60))
    os.makedirs(outdir, exist_ok=True)
    at = int(j.get("rec_started") or j.get("created") or time.time())
    title = (j.get("title") or "").strip()
    det = {"author": {"nickname": nm_nick}, "tags": [],
           "desc": ("直播录屏 " + title).strip(), "at": at}
    base = _dl_name_ym(room_id, det, prof, folder)
    name = base + ".mp4"
    out = os.path.join(outdir, name)
    if os.path.exists(out):
        name = base + "_dup_" + os.urandom(3).hex() + ".mp4"
        out = os.path.join(outdir, name)
    shutil.move(mp4, out)
    dm_name = _live_write_dm(j, out) if j.get("danmaku") else ""
    return outdir, name, os.path.getsize(out), folder, dm_name


# ---------------- 直播弹幕（可选）：后台开一个静音直播页，MutationObserver 收聊天区新增条目 ----------------
_LIVE_DM_INSTALL_JS = r"""
(function(){
  try {
    // 复用的是用户已经开着的直播页：同一间房第二次录时这里可能已经有旧监听/旧消息，
    // 先摘掉旧的、清空列表重新以「当前聊天区为基线」挂 —— 上次录的弹幕不会混进这次。
    if (window.__dyDmHook) { try { window.__dyDmHook.disconnect(); } catch (e) {} window.__dyDmHook = null; }
    var root = document.querySelector('.webcast-chatroom') || document.querySelector('.webcast-chatroom___list');
    if (!root) return 'noroot';
    var seen = window.__dyDmSeen = {};
    var list = window.__dyDm = [];
    function txtOf(el) { return ((el && el.innerText) || '').replace(/\s+/g, ' ').trim(); }
    function keyOf(el) {
      var t = txtOf(el); if (!t) return '';
      var id = el.getAttribute && el.getAttribute('data-id');
      return id ? ('id:' + id) : ('tx:' + t.slice(0, 80));
    }
    // 基线：打开页面时已经挂在聊天区的旧消息不算（录制开始前的）
    var init = root.querySelectorAll('.webcast-chatroom___item');
    for (var i = 0; i < init.length; i++) {
      var t0 = txtOf(init[i]); if (!t0) continue;
      var k0 = keyOf(init[i]); if (k0) seen[k0] = {t: 0, text: t0, base: 1};
    }
    function scan() {
      var els = root.querySelectorAll('.webcast-chatroom___item');
      for (var i = 0; i < els.length; i++) {
        var el = els[i];
        var t = txtOf(el); if (!t) continue;
        var k = keyOf(el); if (!k) continue;
        var rec = seen[k];
        if (!rec) {
          rec = seen[k] = {t: Date.now(), text: t, base: 0};
          list.push(rec);
        } else if (!rec.base && t.length > rec.text.length) {
          rec.text = t;                       // React 分块补全文字
        }
      }
    }
    var mo = new MutationObserver(scan);
    mo.observe(root, {childList: true, subtree: true, characterData: true});
    window.__dyDmHook = mo;
    return 'ok';
  } catch (e) { return 'err:' + e; }
})()
"""


_LIVE_DM_UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
               "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")


def _live_dm_own_chrome(web_rid, prof):
    """起一个**自己的匿名 headless Chrome**（临时用户目录、不带登录态）打开直播间页面录弹幕。
    返回 (Popen, wsurl)；失败返回 (None, "")。

    为什么要自己起：在推荐页录直播时用户并没有打开直播页（live.douyin.com/<rid>）；
    用用户已登录的 Chrome 开直播页，抖音会当成「账号在另一个地方进入直播间」把用户
    正在看的直播顶掉（2026-12-29 事故，v3.17 因此改成没开直播页就不录弹幕 → 弹幕失效）。
    实测：匿名 headless Chrome（UA 用普通桌面 Chrome，不能用默认的 HeadlessChrome UA）打开直播间，
    聊天区能正常收到消息；用自己的进程/用户目录也不碰用户的浏览器会话。"""
    try:
        d = _dy()
        exe = d.find_chrome() if hasattr(d, "find_chrome") else ""
    except Exception:                                        # noqa: BLE001
        exe = ""
    if not exe or not os.path.isfile(exe):
        return None, ""
    port = 0
    for _ in range(30):
        cand = random.randint(9700, 9899)
        s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        try:
            s.bind(("127.0.0.1", cand))
            port = cand
        except OSError:
            port = 0
        finally:
            try:
                s.close()
            except Exception:                                # noqa: BLE001
                pass
        if port:
            break
    if not port:
        return None, ""
    url = "https://live.douyin.com/" + str(web_rid or "")
    args = [
        exe, "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
        "--no-proxy-server", "--proxy-bypass-list=*", "--mute-audio",
        "--autoplay-policy=no-user-gesture-required", "--window-size=1280,860",
        "--hide-scrollbars", "--user-agent=" + _LIVE_DM_UA,
        "--remote-debugging-port=%d" % port, "--user-data-dir=" + prof, url,
    ]
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    proc = None
    for e in (exe, os.path.join(os.path.dirname(exe), "new_chrome.exe")):
        if not os.path.isfile(e):
            continue
        try:
            a = list(args)
            a[0] = e
            proc = subprocess.Popen(a, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                    creationflags=flags)
            break
        except OSError:
            proc = None
    if proc is None:
        return None, ""
    wsurl = ""
    t0 = time.time()
    while time.time() - t0 < 18:
        if proc.poll() is not None:
            break
        try:
            arr = d._http_json("http://127.0.0.1:%d/json/list" % port, timeout=1.5)
        except Exception:                                    # noqa: BLE001
            arr = None
        if isinstance(arr, list):
            for t in arr:
                if t.get("type") == "page" and t.get("webSocketDebuggerUrl"):
                    u = str(t.get("url") or "")
                    if u.startswith("http") and "live.douyin.com" in u:
                        wsurl = t["webSocketDebuggerUrl"]
                        break
                    if not wsurl:
                        wsurl = t["webSocketDebuggerUrl"]
            if wsurl:
                break
        time.sleep(0.4)
    if not wsurl:
        try:
            proc.kill()
        except Exception:                                    # noqa: BLE001
            pass
        return None, ""
    return proc, wsurl


def _live_dm_start(j):
    """开始录弹幕（后台线程；失败只在 dm_error 里记一句，不影响录视频）。

    优先复用用户正开着的**这个直播间**的直播页（live.douyin.com/<web_rid>）聊天区——只读挂
    MutationObserver，不关/不静音/不切页；没开直播页就自己起一个匿名 headless Chrome
    打开直播间页面录（见 _live_dm_own_chrome，不碰用户的浏览器和登录态，不会顶掉用户直播）。"""
    try:
        web_rid = j.get("web_rid") or ""
        busy = set()
        with _LIVE_LOCK:
            for k, x in LIVE_JOBS.items():
                if k != j.get("id") and x.get("dm_tab"):
                    busy.add(str(x.get("dm_tab")))
        cands = _live_tab_candidates(web_rid, exclude=busy)
        owned = None
        if cands:
            tab = cands[0]
            j["dm_tab"] = tab.get("id") or ""
            j["dm_own_tab"] = False
            j["dm_src"] = "tab"
            wsurl = tab.get("webSocketDebuggerUrl") or ""
            print("[live-dm] %s 复用用户已开直播页 tab=%s" % (web_rid, j["dm_tab"]), flush=True)
        else:
            prof = tempfile.mkdtemp(prefix="dylib-dm-")
            proc, wsurl = _live_dm_own_chrome(web_rid, prof)
            if not proc or not wsurl:
                try:
                    shutil.rmtree(prof, ignore_errors=True)
                except Exception:                            # noqa: BLE001
                    pass
                j["dm_error"] = "弹幕窗口没起来（没找到 Chrome 或直播页没加载出来）"
                print("[live-dm] %s 自起匿名窗口失败：%s" % (web_rid, j["dm_error"]), flush=True)
                return
            j["dm_tab"] = ""
            j["dm_own_tab"] = True
            j["dm_src"] = "own"
            owned = {"proc": proc, "prof": prof}
            print("[live-dm] %s 没开同房间直播页，自起匿名 headless 录弹幕" % web_rid, flush=True)
        th = threading.Thread(target=_live_dm_thread,
                              args=(j, j.get("dm_tab") or "", wsurl, owned),
                              daemon=True, name="live-dm-" + str(j.get("id") or ""))
        j["dm_thread"] = th
        th.start()
    except Exception as e:                                   # noqa: BLE001
        j["dm_error"] = str(e)[:120]


def _live_dm_thread(j, tab_id, wsurl, owned=None):
    d = _dy()
    ws = None
    try:
        ws = d._WS(wsurl, timeout=20)
        t0 = time.time()
        installed = False
        while time.time() - t0 < 28:
            if j.get("dm_stop") or j.get("stop") or j.get("discard"):
                return
            try:
                r = ws.call("Runtime.evaluate", {
                    "expression": "location.hostname + '|' + document.readyState",
                    "returnByValue": True})
                v = str((r.get("result") or {}).get("value") or "")
            except Exception:                                # noqa: BLE001
                v = ""
            if v.startswith("live.douyin.com"):
                try:
                    r2 = ws.call("Runtime.evaluate", {
                        "expression": _LIVE_DM_INSTALL_JS, "returnByValue": True})
                    res = str((r2.get("result") or {}).get("value") or "")
                except Exception:                            # noqa: BLE001
                    res = ""
                if res in ("ok", "already"):
                    installed = True
                    break
            time.sleep(0.5)
        if not installed:
            j["dm_error"] = "直播页聊天区没加载出来"
            print("[live-dm] %s 钩子没装上：%s" % (j.get("web_rid"), j["dm_error"]), flush=True)
            return
        print("[live-dm] %s 聊天区钩子已装上（%s）" % (j.get("web_rid"), j.get("dm_src") or "tab"), flush=True)
        n = 0
        while not j.get("dm_stop"):
            try:
                r = ws.call("Runtime.evaluate", {
                    "expression": "JSON.stringify((window.__dyDm||[]).slice(%d))" % n,
                    "returnByValue": True})
                txt = (r.get("result") or {}).get("value") or "[]"
                arr = json.loads(txt) if isinstance(txt, str) else (txt or [])
                if arr:
                    n += len(arr)
                    base = float(j.get("rec_started") or time.time())
                    with _LIVE_LOCK:
                        for x in arr:
                            try:
                                at = float(x.get("t") or 0) / 1000.0 - base
                            except Exception:                # noqa: BLE001
                                at = 0.0
                            j.setdefault("dm", []).append(
                                {"t": round(max(0.0, at), 1),
                                 "text": str(x.get("text") or "")[:400]})
            except Exception:                                # noqa: BLE001
                pass
            time.sleep(0.7)
    except Exception as e:                                   # noqa: BLE001
        if not j.get("dm_error"):
            j["dm_error"] = str(e)[:120]
    finally:
        try:
            print("[live-dm] %s 收尾：已收到 %d 条%s" % (
                j.get("web_rid"), len(j.get("dm") or []),
                ("（" + j["dm_error"] + "）") if j.get("dm_error") else ""), flush=True)
        except Exception:                                    # noqa: BLE001
            pass
        try:
            if ws:
                ws.close()
        except Exception:                                    # noqa: BLE001
            pass
        if owned:
            # 自己起的匿名 headless Chrome：用完关掉进程 + 删临时用户目录
            try:
                proc = owned.get("proc")
                if proc is not None and proc.poll() is None:
                    proc.terminate()
                    try:
                        proc.wait(timeout=3)
                    except Exception:                        # noqa: BLE001
                        try:
                            proc.kill()
                        except Exception:                    # noqa: BLE001
                            pass
            except Exception:                                # noqa: BLE001
                pass
            try:
                shutil.rmtree(owned.get("prof") or "", ignore_errors=True)
            except Exception:                                # noqa: BLE001
                pass
        # 用户自己的直播页：不关、不静音


def _live_dm_stop(j, wait=2.5):
    """停弹幕线程（幂等）。消息已验证在 j['dm'] 里，线程退出/关标签在后台完成。"""
    j["dm_stop"] = True
    th = j.get("dm_thread")
    try:
        if th and th.is_alive():
            th.join(timeout=wait)
    except Exception:                                        # noqa: BLE001
        pass


def _live_dm_clock(t):
    t = max(0.0, float(t or 0))
    sec = int(t)
    h, m, s = sec // 3600, (sec % 3600) // 60, sec % 60
    return ("%d:%02d:%02d" % (h, m, s)) if h else ("%02d:%02d" % (m, s))


def _live_write_dm(j, video_path):
    """把录到的弹幕写到视频同目录：<视频同名>_弹幕.txt（utf-8-sig，记事本直接看）。

    勾了录制弹幕就**一定**写出文件：录制时间很短 / 聊天区没人发新消息时收到 0 条，
    也写一个 0 条的空弹幕文件（里面注明原因），避免用户以为"又没抓到"（2026-12-29 反馈）。"""
    dm = j.get("dm") or []
    base = os.path.splitext(video_path)[0]
    path = base + "_弹幕.txt"
    if os.path.exists(path):
        path = base + "_dup_" + os.urandom(3).hex() + "_弹幕.txt"
    try:
        with open(path, "w", encoding="utf-8-sig") as f:
            if dm:
                f.write("# 直播录屏 %s · 弹幕 %d 条\n" % ((j.get("title") or "").strip(), len(dm)))
                for m in dm:
                    f.write("[%s] %s\n" % (_live_dm_clock(m.get("t")), m.get("text") or ""))
            else:
                f.write("# 直播录屏 %s · 弹幕 0 条\n" % (j.get("title") or "").strip())
                f.write("# 录制期间没有收到新弹幕：录得太短，或这间直播间的聊天区这段时间没人发新消息。\n")
        print("[live-dm] 弹幕文件已写：%s（%d 条）" % (os.path.basename(path), len(dm)), flush=True)
        return os.path.basename(path)
    except Exception as e:                                   # noqa: BLE001
        j["dm_error"] = "弹幕写入失败：%s" % str(e)[:100]
        print("[live-dm] 弹幕文件写入失败：%s" % str(e)[:120], flush=True)
        return ""


def _live_worker(jid):
    j = LIVE_JOBS.get(jid)
    if not j:
        return
    rec_ok = False
    try:
        _live_set(j, state="resolving", msg="正在获取直播流地址…")
        info = _live_enter(j.get("web_rid") or "", pref=j.get("res") or "")
        if not info.get("ok"):
            raise RuntimeError(info.get("error") or "直播解析失败")
        _live_fill_info(j, info)
        _live_set(j, res=info.get("res") or j.get("res") or "")
        if not info.get("flv"):
            if info.get("live") and info.get("hls"):
                raise RuntimeError("这个直播只有 HLS 流，暂时录不了")
            if info.get("status") and int(info["status"]) != 2:
                raise RuntimeError("主播现在没在直播（或直播已结束）")
            raise RuntimeError("拿不到直播流地址（主播可能刚开播/关播，过一会儿再试）")
        j["stream_url"] = info["flv"]
        _live_set(j, state="recording", msg="录制中…", rec_started=time.time())
        if j.get("danmaku"):
            _live_dm_start(j)
        if j.get("stop"):
            raise RuntimeError("还没开始录制")
        empty = 0
        idx = 0
        while True:
            idx += 1
            proc = part = logf = None
            try:
                proc, part, logf = _live_spawn(j, j.get("stream_url") or "", idx)
                _live_set(j, proc=proc)
                _live_monitor(j, proc, part)
            finally:
                try:
                    if logf:
                        logf.close()
                except Exception:                            # noqa: BLE001
                    pass
                _live_set(j, proc=None)
            try:
                cur_sz = os.path.getsize(part) if part else 0
            except OSError:
                cur_sz = 0
            if cur_sz > 0:
                j.setdefault("parts", []).append(part)
                rec_ok = True
                empty = 0
            else:
                try:
                    if part:
                        os.remove(part)
                except OSError:
                    pass
            j["bytes"] = _live_dir_bytes(j["dir"])
            if j.get("stop"):
                j["rec_stopped"] = time.time()
                _live_set(j, state=("stopping" if j.get("state") == "stopping" else "archiving"),
                          msg="正在停止录制…")
                break
            # ffmpeg 自己退了：先看是不是直播结束了；还在播就重新拿地址续录
            info2 = _live_enter(j.get("web_rid") or "", pref=j.get("res") or "")
            if info2.get("ok") and info2.get("live") and info2.get("flv"):
                _live_fill_info(j, info2)
                _live_set(j, res=info2.get("res") or j.get("res") or "")
                j["stream_url"] = info2["flv"]
                if cur_sz <= 0:
                    empty += 1
                    if empty >= 3:
                        raise RuntimeError("录制失败：直播流拉不到数据（网络或 CDN 问题）")
                    time.sleep(1.0)
                else:
                    time.sleep(0.5)
                if j.get("stop"):
                    j["rec_stopped"] = time.time()
                    _live_set(j, state="archiving", msg="正在停止录制…")
                    break
                continue
            j["reason"] = "stream_end"
            j["rec_stopped"] = time.time()
            break
        if j.get("discard"):
            raise _LiveDiscard()
        _live_dm_stop(j)                                 # 弹幕先收尾（线程关标签），再转封装
        if not j.get("rec_stopped"):
            j["rec_stopped"] = time.time()
        _live_set(j, state="archiving", msg="正在保存到本地库…")
        mp4, dur = _live_finalize(j)
        j["dur"] = dur
        j["recorded"] = mp4
        outdir, name, size, folder, dm_name = _live_archive(j, mp4, dur)
        j["recorded"] = ""
        j["files"] = [name]
        j["dm_file"] = dm_name or ""
        j["dir_out"] = outdir
        j["target"] = folder
        j["bytes"] = size
        rec_ok = True
        _live_set(j, state="done", msg=("直播已结束，已自动存入本地库"
                                       if j.get("reason") == "stream_end" else "已存入本地库"),
                  ended=time.time())
        print("[live] 录制完成：%s -> %s (%.1fs, %d bytes)" % (name, outdir, dur, size), flush=True)
        try:
            _dl_ensure_root((load_cfg().get("download_root") or "").strip())
            threading.Thread(target=do_scan, daemon=True).start()
        except Exception:                                    # noqa: BLE001
            pass
    except _LiveDiscard:
        _live_set(j, state="discarded", msg="已丢弃", ended=time.time(), files=[],
                  error="")
        try:
            _soft_rmtree(j.get("dir") or "")
        except Exception:                                    # noqa: BLE001
            pass
    except Exception as e:                                   # noqa: BLE001
        msg = str(e) or e.__class__.__name__
        print("[live] 录制失败：%s" % msg[:200], flush=True)
        _live_set(j, state="error", error=msg[:300], msg=msg[:300], ended=time.time())
    finally:
        # 弹幕线程 / 标签页收尾（已停过就是空操作；异常/丢弃路径也走这里）
        try:
            _live_dm_stop(j, wait=1.0)
        except Exception:                                    # noqa: BLE001
            pass
        with _LIVE_LOCK:
            if j.get("state") in LIVE_STATES:                # 兜底：不许停在中间态
                j["state"] = "error"
                j["error"] = j.get("error") or "录制线程异常结束"
                j["msg"] = j["error"]
                j["ended"] = time.time()
        try:
            pr = j.get("proc")
            if pr is not None and pr.poll() is None:
                try:
                    pr.terminate()
                except Exception:                            # noqa: BLE001
                    pass
            j["proc"] = None
        except Exception:                                    # noqa: BLE001
            pass
        # 归档成功 / 已丢弃 / 没录出东西 → 清临时目录；**录好了但归档失败要留着 record.mp4**
        if j.get("state") in ("done", "discarded") or not j.get("recorded"):
            try:
                _soft_rmtree(j.get("dir") or "")
            except Exception:                                # noqa: BLE001
                pass
        elif j.get("recorded"):
            j["error"] = ((j.get("error") or "") +
                          "（录好的文件留在 %s，修好问题后可以手动移进归档目录）"
                          % j.get("recorded")).strip()


class _LiveDiscard(Exception):
    pass


def live_start(body):
    """开始录制一个直播间：{web_rid, room_id?, to_author?} → {ok, id}"""
    body = body or {}
    web_rid = re.sub(r"\D", "", str(body.get("web_rid") or body.get("webRid") or ""))
    if not web_rid:
        raise RuntimeError("缺少直播间号（web_rid）")
    room_id = re.sub(r"\D", "", str(body.get("room_id") or body.get("roomId") or ""))
    to_author = str(body.get("to_author") or "").strip()
    res = str(body.get("res") or "").strip().upper()
    if res and not re.fullmatch(r"[A-Z0-9_]{2,16}", res):
        res = ""
    danmaku = bool(body.get("danmaku"))
    with _LIVE_LOCK:
        # 同一个直播间已经在录（或正在解析）→ 直接返回那一条，不重复起任务
        for jid, x in LIVE_JOBS.items():
            if x.get("state") in ("resolving", "recording") and x.get("web_rid") == web_rid:
                return {"ok": True, "id": jid, "reused": True}
        _LIVE_SEQ[0] += 1
        jid = "live%d_%d" % (int(time.time()), _LIVE_SEQ[0])
        jdir = os.path.join(str(merger.TMP_ROOT), "live-" + jid)
        os.makedirs(jdir, exist_ok=True)
        LIVE_JOBS[jid] = {
            "id": jid, "state": "resolving", "msg": "正在获取直播流地址…",
            "web_rid": web_rid, "room_id": room_id,
            "anchor": str(body.get("anchor") or body.get("nick") or "").strip(),
            "title": str(body.get("title") or "").strip(),
            "sec_uid": "", "uid": "", "avatar": "",
            "res": res, "res_list": [], "default_res": "",
            "danmaku": danmaku, "dm": [], "dm_file": "", "dm_error": "",
            "dm_thread": None, "dm_tab": "", "dm_own_tab": False, "dm_stop": False,
            "to_author": to_author, "dir": jdir, "parts": [], "files": [],
            "dir_out": "", "target": "", "error": "", "reason": "",
            "bytes": 0, "total": 0, "dur": 0, "recorded": "",
            "created": time.time(), "rec_started": 0, "rec_stopped": 0,
            "stop": False, "discard": False, "proc": None, "ended": 0,
        }
        # 清掉 1 小时前结束的任务记录（不删正在录的）
        for k in [k for k, v in LIVE_JOBS.items()
                  if v.get("state") not in LIVE_STATES
                  and time.time() - (v.get("ended") or v.get("created") or 0) > LIVE_KEEP_SECS]:
            LIVE_JOBS.pop(k, None)
    threading.Thread(target=_live_worker, args=(jid,), daemon=True).start()
    return {"ok": True, "id": jid}


def live_stop(jid, discard=False):
    """停止录制（discard=True 丢弃不留档）。停止/转封装/归档由录制线程完成，
    这里只打标记并立刻回包，进度继续用 /api/live/status 轮询。"""
    jid = str(jid or "").strip()
    with _LIVE_LOCK:
        j = LIVE_JOBS.get(jid)
        if not j:
            return {"ok": False, "error": "任务丢了（服务可能重启过）"}
        st = j.get("state") or ""
        if st in ("done", "error", "discarded"):
            if discard:
                return {"ok": False, "error": "已经结束了，丢弃不了"}
            return {"ok": True, "state": st}
        if discard and st in ("stopping", "archiving"):
            return {"ok": False, "error": "正在保存，已经来不及丢弃了"}
        j["stop"] = True
        if discard:
            j["discard"] = True
        if st == "recording":
            j["state"] = "stopping"
            j["msg"] = "正在停止录制…"
        j["rec_stopped"] = time.time() if st == "recording" else j.get("rec_stopped") or time.time()
        return {"ok": True, "state": j.get("state")}


def live_status(jid):
    jid = str(jid or "").strip()
    with _LIVE_LOCK:
        j = LIVE_JOBS.get(jid)
        if not j:
            return {"ok": False, "state": "none", "error": "任务丢了（服务可能重启过）"}
        d = _live_public(j)
        if j.get("state") == "recording":
            d["bytes"] = _live_dir_bytes(j.get("dir") or "")
        return d


def live_probe(web_rid, pref=""):
    """录制面板打开时先探一下：主播/标题/这间直播间有哪些清晰度可挑。只查不录。

    pref=面板想按哪一档探（用户选的档，或用户在直播间页面上看到的当前档 / 默认）；
    传了就把该档实际可用的结果（没有地址时回退后的实际档）放进 res_used/res_used_label。"""
    web_rid = re.sub(r"\D", "", str(web_rid or ""))
    if not web_rid:
        return {"ok": False, "error": "缺少直播间号（web_rid）"}
    pref = str(pref or "").strip().upper()
    if pref and not re.fullmatch(r"[A-Z0-9_]{2,16}", pref):
        pref = ""
    info = _live_enter(web_rid, pref=pref)
    if not info.get("ok"):
        return {"ok": False, "error": info.get("error") or "直播解析失败"}
    return {
        "ok": True, "live": bool(info.get("live")), "status": info.get("status") or 0,
        "status_str": info.get("status_str") or "", "web_rid": info.get("web_rid") or web_rid,
        "room_id": info.get("room_id") or "", "title": info.get("title") or "",
        "anchor": info.get("nick") or "", "sec_uid": info.get("sec_uid") or "",
        "uid": info.get("uid") or "", "avatar": info.get("avatar") or "",
        "res_used": info.get("res") or "", "default_res": info.get("default_res") or "",
        "res_used_label": _live_res_label(info.get("res") or "", info.get("res_list")),
        "default_res_label": _live_res_label(info.get("default_res") or "", info.get("res_list")),
        "resolutions": info.get("res_list") or [],
    }


# ---------------------------------------------------------------- 本地弹幕（直播录屏 _弹幕.txt）
# 直播录制勾了「录制弹幕」会在视频同目录写 <视频同名>_弹幕.txt（见 _live_write_dm）。
# 本地播放页据此叠加弹幕；并可在播放页把弹幕烧进画面导出新 mp4（原视频保留）。
_DM_LINE_RE = re.compile(r"^\s*\[(\d+(?::\d+){1,2})\]\s*(.*)$")
# 弹幕版版本 key：orig-dm（原画弹幕版）/ 480p-dm（转码 480p 的弹幕版）…
_DM_KEY_RE = re.compile(r"^(?:orig|\d{3,4}p)-dm$")
_DM_EXPORT = {}
_DM_EXPORT_LOCK = threading.Lock()


def _dm_clock_sec(s):
    try:
        nums = [int(x) for x in str(s).split(":")]
    except Exception:                                        # noqa: BLE001
        return None
    if not nums:
        return None
    sec = 0
    for n in nums:
        sec = sec * 60 + n
    return sec


def danmaku_file_of(video_path, dm_name=""):
    """视频对应的弹幕文件：同目录同主名 `_弹幕.txt`（撞名时 `_dup_xxxxxx_弹幕.txt`）。"""
    if not video_path:
        return ""
    d = os.path.dirname(video_path)
    if dm_name:
        p = os.path.join(d, os.path.basename(str(dm_name)))
        if os.path.isfile(p):
            return p
    base = os.path.splitext(os.path.basename(video_path))[0]
    p = os.path.join(d, base + "_弹幕.txt")
    if os.path.isfile(p):
        return p
    try:
        cand = sorted(fn for fn in os.listdir(d)
                      if fn.startswith(base + "_dup_") and fn.endswith("_弹幕.txt"))
        if cand:
            return os.path.join(d, cand[0])
    except OSError:
        pass
    return ""


def danmaku_read(path):
    """解析 `_弹幕.txt` → [{t, text}]（升序；# 开头是文件头，坏行跳过）。"""
    items = []
    if not path:
        return items
    try:
        with open(path, "r", encoding="utf-8-sig", errors="replace") as f:
            for line in f:
                s = line.rstrip("\r\n")
                if not s or s.lstrip().startswith("#"):
                    continue
                m = _DM_LINE_RE.match(s)
                if not m:
                    continue
                t = _dm_clock_sec(m.group(1))
                text = (m.group(2) or "").strip()
                if t is None or not text:
                    continue
                items.append({"t": round(float(t), 2), "text": text})
    except OSError:
        return []
    items.sort(key=lambda x: x["t"])
    return items


def danmaku_video_row(vid):
    vid = str(vid or "").strip()
    if not vid:
        return None
    conn = connect()
    try:
        return conn.execute(
            "SELECT id, path, name, dur, w, h, size, album FROM videos WHERE id=?", (vid,)).fetchone()
    finally:
        conn.close()


def danmaku_get(vid):
    """播放页读弹幕：GET /api/danmaku?id=<视频id> → {ok,has,count,file,items:[{t,text}]}"""
    row = danmaku_video_row(vid)
    if not row or not row["path"]:
        return {"ok": False, "error": "找不到这个视频", "has": False, "count": 0, "file": "", "items": []}
    fp = danmaku_file_of(row["path"])
    items = danmaku_read(fp)
    return {"ok": True, "has": bool(items), "count": len(items),
            "file": os.path.basename(fp) if fp else "", "items": items}


def _dm_ass_escape(s):
    s = str(s or "").replace("\\", "").replace("{", "｛").replace("}", "｝")
    return re.sub(r"\r?\n", " ", s).strip()


# 弹幕样式设置（播放页「弹幕设置」面板与合成弹幕版共用；老版本不传时按默认=全屏/不透明/微软雅黑/标准字号/标准速度）
# 🔴 2026-12-29 用户要求：透明度 / 区域 / 字体 / 字号 / 速度 都要能在面板里配，合成弹幕版按这套属性烧；
#    且合成要按目标分辨率（原画 或 某个转码档）分别烧，字号/泳道随该分辨率画面高度缩放。
_DM_FONTS = {"yahei": "Microsoft YaHei", "hei": "SimHei", "kai": "KaiTi", "song": "SimSun"}
_DM_AREAS = {"full": (0.04, 0.92), "top": (0.04, 0.45), "mid": (0.28, 0.44), "bottom": (0.52, 0.44)}
_DM_SETTING_DEFAULT = {"opacity": 100, "area": "full", "font": "yahei", "scale": 1.0, "speed": 1.0}


def _dm_settings_norm(s):
    """归一化弹幕样式设置：opacity 10–100（不透明度%）、area full/top/mid/bottom、
    font yahei/hei/kai/song、scale 0.6–2.0（字号倍率）、speed 0.4–3.0（速度倍率，>1 更快）。"""
    s = s if isinstance(s, dict) else {}
    out = dict(_DM_SETTING_DEFAULT)
    try:
        out["opacity"] = max(10, min(100, int(round(float(s.get("opacity", out["opacity"]))))))
    except Exception:                                        # noqa: BLE001
        pass
    area = str(s.get("area") or "full").strip().lower()
    if area in _DM_AREAS:
        out["area"] = area
    font = str(s.get("font") or "yahei").strip().lower()
    if font in _DM_FONTS:
        out["font"] = font
    try:
        out["scale"] = max(0.6, min(2.0, round(float(s.get("scale", 1.0)), 3)))
    except Exception:                                        # noqa: BLE001
        pass
    try:
        out["speed"] = max(0.4, min(3.0, round(float(s.get("speed", 1.0)), 3)))
    except Exception:                                        # noqa: BLE001
        pass
    return out


def _dm_ass_build(items, w, h, settings=None):
    """生成 ASS：弹幕从右往左滚过画面（按时间自动选空闲泳道）。
    样式随 settings（透明度/区域/字体/字号/速度）与**目标分辨率**（w×h）自适应：
    字号按画面高度算、区域/泳道按画面高度算 —— 480p 弹幕版就按 480p 的画面烧。"""
    st = _dm_settings_norm(settings)
    w = max(200, int(w or 720))
    h = max(200, int(h or 1280))
    base_fs = max(14, min(64, int(round(h / 28.0))))
    fs = max(10, int(round(base_fs * st["scale"])))
    lh = int(round(fs * 1.45))
    topf, bandf = _DM_AREAS[st["area"]]
    top = int(round(h * topf))
    band = int(round(h * bandf))
    lanes = max(1, min(10, band // max(1, lh)))
    free = [0.0] * lanes
    colors = ["FFFFFF", "00E6FF", "78FF78", "FFD478", "C896FF", "FF9ECF"]
    font = _DM_FONTS[st["font"]]
    ahex = "%02X" % int(round((1.0 - st["opacity"] / 100.0) * 255))
    speed = st["speed"]

    def ts(t):
        t = max(0.0, float(t))
        cs = int(round(t * 100))
        hh, cs = divmod(cs, 360000)
        mm, cs = divmod(cs, 6000)
        ss, cs = divmod(cs, 100)
        return "%d:%02d:%02d.%02d" % (hh, mm, ss, cs)

    lines = [
        "[Script Info]", "ScriptType: v4.00+", "PlayResX: %d" % w, "PlayResY: %d" % h,
        "WrapStyle: 2", "ScaledBorderAndShadow: yes", "",
        "[V4+ Styles]",
        "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, "
        "Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, "
        "Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
        "Style: DM,%s,%d,&H%sFFFFFF,&H000000FF,&H%s000000,&H80000000,1,0,0,0,100,100,0,0,"
        "1,%d,1,7,10,10,10,1" % (font, fs, ahex, ahex, max(2, int(round(fs / 18.0)))),
        "", "[Events]",
        "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    ]
    for it in items:
        t = float(it.get("t") or 0)
        txt = _dm_ass_escape(it.get("text"))
        if not txt:
            continue
        # 选泳道：空闲的最好；都占着就挑最早空出来的（比硬轮询少撞车）
        lane = 0
        if free[0] > t:
            lane = min(range(lanes), key=lambda i: free[i])
        dur = min(9.5, max(5.0, 4.2 + len(txt) * 0.11)) / speed
        dur = max(1.2, min(14.0, dur))
        free[lane] = t + dur
        y = top + lane * lh
        tw = int(round(len(txt) * fs * 1.0))
        col = colors[sum(ord(ch) for ch in txt[:8]) % len(colors)]
        lines.append(
            "Dialogue: 0,%s,%s,DM,,0,0,0,,{\\an7\\move(%d,%d,%d,%d)\\c&H%s&\\1a&H%s&}%s"
            % (ts(t), ts(t + dur), w, y, -tw, y, col, ahex, txt))
    return "\n".join(lines) + "\n"


def _dm_probe_wh(fp, src):
    if not fp:
        return 0, 0
    try:
        flags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
        r = subprocess.run(
            [fp, "-v", "error", "-select_streams", "v:0",
             "-show_entries", "stream=width,height", "-of", "csv=p=0:s=x", src],
            capture_output=True, text=True, timeout=60, creationflags=flags)
        m = re.match(r"\s*(\d+)x(\d+)", r.stdout or "")
        if m:
            return int(m.group(1)), int(m.group(2))
    except Exception:                                        # noqa: BLE001
        pass
    return 0, 0


def _dm_export_key(vid, res_key):
    return str(vid or "") + "|" + str(res_key or "")


def _dm_source_for(vid, row, res_key):
    """弹幕版合成源文件：orig-dm → 原视频；`<res>-dm` → 对应转码版本（没有返回 ""）。"""
    base = res_key[:-3]
    if base == "orig":
        return row["path"]
    fp = variant_path(vid, base)
    if fp and os.path.isfile(fp):
        return fp
    conn = connect()
    try:
        r = conn.execute("SELECT path FROM variants WHERE vid=? AND res=?", (vid, base)).fetchone()
    finally:
        conn.close()
    fp = (r["path"] if r and r["path"] else "") or ""
    return fp if fp and os.path.isfile(fp) else ""


def danmaku_export_start(vid, res="orig-dm", settings=None):
    """转码压缩面板「合成弹幕版」：按所选样式把弹幕烧进指定版本（原画 orig-dm / 各转码档如 480p-dm），
    输出到原视频同目录并登记进 variants（播放页「清晰度」菜单可切换，扫描跳过不当新作品）。
    后台跑、轮询状态。"""
    vid = str(vid or "").strip()
    if not vid:
        return {"ok": False, "error": "缺视频 id"}
    key = str(res or "orig-dm").strip().lower()
    if not _DM_KEY_RE.match(key):
        return {"ok": False, "error": "分辨率参数不对（应为 orig-dm 或 480p-dm 这类）"}
    st = _dm_settings_norm(settings)
    row = danmaku_video_row(vid)
    if not row or not row["path"]:
        return {"ok": False, "error": "找不到这个视频"}
    src0 = row["path"]
    src = _dm_source_for(vid, row, key)
    if not src:
        b = key[:-3]
        lbl = "原画" if b == "orig" else b.upper()
        return {"ok": False, "error": "还没有 " + lbl + " 版本文件，先在「转码压缩」里生成这一档，再合成弹幕版"}
    items = danmaku_read(danmaku_file_of(src0))
    if not items:
        return {"ok": False, "error": "这个视频没有弹幕文件（同目录 _弹幕.txt）"}
    jk = _dm_export_key(vid, key)
    with _DM_EXPORT_LOCK:
        cur = _DM_EXPORT.get(jk)
        if cur and cur.get("state") == "running":
            return {"ok": True, "state": "running", "id": vid, "res": key}
        for k in [k for k, v in _DM_EXPORT.items()
                  if v.get("state") != "running"
                  and time.time() - (v.get("ended") or v.get("t0") or 0) > 3600]:
            _DM_EXPORT.pop(k, None)
        job = {"state": "running", "t0": time.time(), "ended": 0, "pct": 0.0,
               "out": "", "name": "", "error": "", "items": len(items), "res": key,
               "w": 0, "h": 0}
        _DM_EXPORT[jk] = job
    threading.Thread(target=_dm_export_worker, args=(vid, key, src, items, st, job),
                     daemon=True, name="dm-exp-" + vid[:12]).start()
    return {"ok": True, "state": "running", "id": vid, "res": key}


def _dm_export_worker(vid, key, src, items, settings, job):
    tmpdir = ""
    tmp_out = ""
    try:
        ff, fp = _live_ff()
        w, h = _dm_probe_wh(fp, src)
        if not w or not h:
            try:
                row = danmaku_video_row(vid)
                w, h = (row["w"] or 0) if row else 0, (row["h"] or 0) if row else 0
            except Exception:                                # noqa: BLE001
                w, h = 0, 0
        if not w or not h:
            w, h = 720, 1280
        total = 0.0
        try:
            if fp:
                total = float(FT.duration(fp, ff, src) or 0)
        except Exception:                                    # noqa: BLE001
            total = 0.0
        if total <= 0:
            try:
                row = danmaku_video_row(vid)
                total = float((row["dur"] or 0) if row else 0)
            except Exception:                                # noqa: BLE001
                total = 0.0
        out = variant_path(vid, key)
        if not out:
            raise RuntimeError("解析不到输出文件路径")
        os.makedirs(os.path.dirname(out), exist_ok=True)
        tmp_out = out + ".part.mp4"
        base_tmp = str(merger.TMP_ROOT) if os.path.isdir(str(merger.TMP_ROOT)) else None
        tmpdir = tempfile.mkdtemp(prefix="dy_dm_", dir=base_tmp)
        ass = "dm.ass"
        with open(os.path.join(tmpdir, ass), "w", encoding="utf-8", newline="\n") as f:
            f.write(_dm_ass_build(items, w, h, settings))
        cmd = [ff, "-hide_banner", "-loglevel", "error", "-nostats", "-y",
               "-i", src,
               "-vf", "ass=" + ass,
               "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p",
               "-c:a", "aac", "-b:a", "160k",
               "-movflags", "+faststart", "-progress", "pipe:1", tmp_out]
        flags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
        proc = subprocess.Popen(cmd, cwd=tmpdir, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                text=True, encoding="utf-8", errors="replace", creationflags=flags)
        err_tail = []

        def _drain():
            try:
                for ln in proc.stderr:
                    err_tail.append(ln.rstrip())
                    if len(err_tail) > 40:
                        del err_tail[0]
            except Exception:                                # noqa: BLE001
                pass

        threading.Thread(target=_drain, daemon=True).start()
        try:
            for ln in proc.stdout:
                s = ln.strip()
                if s.startswith("out_time_us=") or s.startswith("out_time_ms="):
                    try:
                        us = int(s.split("=", 1)[1] or 0)
                        if total > 0:
                            job["pct"] = max(0.0, min(99.0, (us / 1e6) / total * 100.0))
                    except Exception:                        # noqa: BLE001
                        pass
        finally:
            try:
                rc = proc.wait(timeout=30)
            except Exception:                                # noqa: BLE001
                try:
                    proc.kill()
                except Exception:                            # noqa: BLE001
                    pass
                rc = -1
        if rc != 0 or not os.path.isfile(tmp_out) or os.path.getsize(tmp_out) <= 0:
            raise RuntimeError("ffmpeg 合成失败：%s" % ("；".join(err_tail[-3:]) or ("exit %s" % rc))[:300])
        try:
            os.replace(tmp_out, out)
        except Exception:                                    # noqa: BLE001
            shutil.move(tmp_out, out)
        tmp_out = ""
        ow, oh, odur = _media_wh_dur(fp, out)
        size = os.path.getsize(out)
        conn = connect()
        try:
            conn.execute(
                "INSERT OR REPLACE INTO variants(vid,res,path,w,h,size,dur,added) VALUES(?,?,?,?,?,?,?,?)",
                (vid, key, out, ow or w, oh or h, size, odur or total or 0, time.time()))
            conn.commit()
        finally:
            conn.close()
        job.update(out=out, name=os.path.basename(out), state="done", pct=100.0, ended=time.time(),
                   w=ow or w, h=oh or h, size=size)
        try:
            print("[danmaku] 弹幕版已导出：%s（%dx%d，%d bytes）" % (out, ow or w, oh or h, size), flush=True)
        except Exception:                                    # noqa: BLE001
            pass
    except Exception as e:                                   # noqa: BLE001
        job["state"] = "error"
        job["error"] = str(e)[:300]
        job["ended"] = time.time()
        try:
            print("[danmaku] 导出失败:", job["error"], flush=True)
        except Exception:                                    # noqa: BLE001
            pass
        try:
            if tmp_out and os.path.exists(tmp_out):
                os.remove(tmp_out)
        except Exception:                                    # noqa: BLE001
            pass
    finally:
        try:
            if tmpdir:
                _soft_rmtree(tmpdir)
        except Exception:                                    # noqa: BLE001
            pass


def danmaku_export_state(vid, res="orig-dm"):
    vid = str(vid or "").strip()
    key = str(res or "orig-dm").strip().lower() or "orig-dm"
    with _DM_EXPORT_LOCK:
        j = _DM_EXPORT.get(_dm_export_key(vid, key))
        if not j:
            return {"ok": True, "state": "idle", "id": vid, "res": key}
        return {
            "ok": True, "state": j.get("state") or "idle", "id": vid, "res": key,
            "pct": round(float(j.get("pct") or 0), 1),
            "out": j.get("out") or "", "name": j.get("name") or "",
            "error": j.get("error") or "",
            "elapsed": round(max(0.0, time.time() - float(j.get("t0") or time.time())), 1),
        }


# ---------------------------------------------------------------- 视频转码压缩（多分辨率版本）
# 本地视频（含普通视频/直播录屏，单文件视频）可转码成更低分辨率/压缩版（libx264 CRF 23）。
# 🔴 2026-12-29 用户要求：转码文件放到**原视频同目录**，文件名加 `_转码<分辨率>` 字段区分
#    （如 `xxx_[202612292058]_转码480p.mp4`）；扫描（do_scan）按 _VARIANT_FILE_RE 跳过这类文件，
#    主页不会把转码版本当新作品/重复读取；它们只在播放页切换分辨率时经 /variant/<vid>/<res>.mp4 使用。
VARIANT_TARGETS = (("2160p", 2160), ("1440p", 1440), ("1080p", 1080), ("720p", 720),
                   ("480p", 480), ("360p", 360))
TRANSCODING = {}
_TRANS_LOCK = threading.Lock()
_RES_RE = re.compile(r"^\d{3,4}p$")
_VARIANT_TAG = "_转码"
_DM_TAG = "_弹幕版"
# 版本文件全部放原视频同目录、文件名加字段区分：
#   `xxx_转码480p.mp4`（转码档）、`xxx_弹幕版.mp4`（原画弹幕版）、`xxx_转码480p_弹幕版.mp4`（480p 弹幕版）
#   variants 表的 res 列同时当版本 key：`480p` / `orig-dm` / `480p-dm`
# 🔴 扫描（do_scan）按 _VARIANT_FILE_RE 跳过这些文件，主页/列表/搜索不会当新作品重复收录；
#    只在播放页「清晰度」菜单与转码面板里切换播放（/variant/<vid>/<key>.mp4）。
_VAR_KEY_RE = re.compile(r"^(?:\d{3,4}p|orig-dm|\d{3,4}p-dm)$")
_VARIANT_FILE_RE = re.compile(r"(?:_转码\d{3,4}p(?:_弹幕版(?:_\d+)?)?|_弹幕版(?:_\d+)?)$", re.I)


def _is_variant_file(name):
    """文件名（不含扩展名或带扩展名都行）是不是版本文件（`_转码480p` / `_弹幕版` / `_转码480p_弹幕版`）。"""
    stem = os.path.splitext(str(name or ""))[0]
    return bool(_VARIANT_FILE_RE.search(stem))


def _variant_filename(stem, key):
    """版本 key → 文件名：`480p`→`<stem>_转码480p.mp4`；`480p-dm`→`<stem>_转码480p_弹幕版.mp4`；
    `orig-dm`→`<stem>_弹幕版.mp4`。不认识的 key 返回 ""。"""
    key = str(key or "").strip().lower()
    if key == "orig-dm":
        return stem + _DM_TAG + ".mp4"
    m = re.match(r"^(\d{3,4})p(-dm)?$", key)
    if not m:
        return ""
    return stem + _VARIANT_TAG + m.group(1) + "p" + (_DM_TAG if m.group(2) else "") + ".mp4"


def _variant_label(key):
    """版本 key → 给用户看的名字：`480p`→`480P`；`orig-dm`→`原画·弹幕版`；`480p-dm`→`480P·弹幕版`。"""
    key = str(key or "").strip().lower()
    if key == "orig-dm":
        return "原画·弹幕版"
    m = re.match(r"^(\d{3,4})p-dm$", key)
    if m:
        return m.group(1) + "P·弹幕版"
    return key.upper()


_RE_DM_TRANS = re.compile(r"^(.*?)_转码(\d{3,4})p_弹幕版(?:_\d+)?$", re.I)
_RE_TRANS = re.compile(r"^(.*?)_转码(\d{3,4})p$", re.I)
_RE_DM_ORIG = re.compile(r"^(.*?)_弹幕版(?:_\d+)?$", re.I)


def _variant_key_of_stem(stem):
    """版本文件名（不含扩展名）→ (key, 原视频主名)：`x_转码480p_弹幕版`→('480p-dm','x')；
    `x_转码480p`→('480p','x')；`x_弹幕版`→('orig-dm','x')；不是版本文件返回 ('','')。"""
    m = _RE_DM_TRANS.match(stem)
    if m:
        return m.group(2) + "p-dm", m.group(1)
    m = _RE_TRANS.match(stem)
    if m:
        return m.group(2) + "p", m.group(1)
    m = _RE_DM_ORIG.match(stem)
    if m:
        return "orig-dm", m.group(1)
    return "", ""


def migrate_variant_rows(conn=None):
    """把历史上被当成新作品扫进 videos 的版本文件（`_转码480p.mp4` / `_弹幕版.mp4` / `_转码480p_弹幕版.mp4`）
    归并到原视频的 variants 表并删掉那条 videos 行（主页不再重复显示）；只处理同目录能找到原视频记录的，
    找不到原视频的不动。返回归并条数。"""
    own = conn is None
    if own:
        conn = connect()
    try:
        rows = conn.execute("SELECT id, path, w, h, size, dur, added FROM videos").fetchall()
        by_path = {os.path.normcase(r["path"] or ""): r["id"] for r in rows if r["path"]}
        n = 0
        vids = []
        for r in rows:
            p = r["path"] or ""
            bn = os.path.basename(p)
            stem, ext = os.path.splitext(bn)
            if ext.lower() not in (".mp4", ".mov", ".mkv", ".flv", ".ts", ".webm", ".m4v"):
                continue
            if not _is_variant_file(bn):
                continue
            key, base_stem = _variant_key_of_stem(stem)
            if not key:
                continue
            base_path = os.path.join(os.path.dirname(p), base_stem + ext)
            vid = by_path.get(os.path.normcase(base_path))
            if not vid:
                continue
            size = int(r["size"] or 0) or (os.path.getsize(p) if os.path.isfile(p) else 0)
            conn.execute(
                "INSERT OR REPLACE INTO variants(vid,res,path,w,h,size,dur,added) VALUES(?,?,?,?,?,?,?,?)",
                (vid, key, p, int(r["w"] or 0), int(r["h"] or 0), size,
                 float(r["dur"] or 0), float(r["added"] or 0) or time.time()))
            conn.execute("DELETE FROM videos WHERE id=?", (r["id"],))
            vids.append(r["id"])
            n += 1
        if n:
            conn.commit()
            print("[scan] 版本文件归并进 variants：%d 条（不再当新作品显示）：%s"
                  % (n, ",".join(vids[:5])), flush=True)
        return n
    finally:
        if own:
            conn.close()


def variant_path(vid, res):
    """版本文件路径 = 原视频同目录 + 对应文件名（key 认 480p 转码 / 480p-dm 转码分辨率弹幕版 / orig-dm 原画弹幕版）。
    原视频行不存在或 key 不认识返回 ""。"""
    vid = str(vid or "").strip()
    res = str(res or "").strip().lower()
    if not vid or not _VAR_KEY_RE.match(res):
        return ""
    if not re.match(r"^[A-Za-z0-9_\-~.]+$", vid):
        return ""
    conn = connect()
    try:
        row = conn.execute("SELECT path FROM videos WHERE id=?", (vid,)).fetchone()
    finally:
        conn.close()
    src = (row["path"] if row and row["path"] else "") or ""
    if not src:
        return ""
    stem = os.path.splitext(os.path.basename(src))[0]
    fn = _variant_filename(stem, res)
    return os.path.join(os.path.dirname(src), fn) if fn else ""


def _variant_rows(vid):
    conn = connect()
    try:
        rows = conn.execute(
            "SELECT vid,res,path,w,h,size,dur,added FROM variants WHERE vid=?", (vid,)).fetchall()
    finally:
        conn.close()
    return [dict(r) for r in rows]


def _media_wh_dur(fp, src):
    """ffprobe 取视频宽、高、时长"""
    w = h = 0
    dur = 0.0
    if not fp:
        return w, h, dur
    try:
        flags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
        r = subprocess.run(
            [fp, "-v", "error", "-select_streams", "v:0",
             "-show_entries", "stream=width,height:format=duration",
             "-of", "json", src],
            capture_output=True, text=True, timeout=60, creationflags=flags)
        j = json.loads(r.stdout or "{}")
        st = (j.get("streams") or [{}])[0]
        w = int(st.get("width") or 0)
        h = int(st.get("height") or 0)
        dur = float((j.get("format") or {}).get("duration") or 0)
    except Exception:                                        # noqa: BLE001
        pass
    return w, h, dur


def variants_info(vid):
    """播放页转码面板数据：原视频信息 + 可选目标档位 + 已生成的版本列表。"""
    vid = str(vid or "").strip()
    row = danmaku_video_row(vid)
    if not row or not row["path"]:
        return {"ok": False, "error": "找不到这个视频", "items": [], "targets": []}
    src = row["path"]
    if not os.path.isfile(src):
        return {"ok": False, "error": "本地视频文件不存在（可能已移走或删除）", "items": [], "targets": []}
    if "album" in row.keys() and row["album"]:
        return {"ok": False, "error": "图文作品不支持按视频转码压缩", "items": [], "targets": []}
    w = int(row["w"] or 0)
    h = int(row["h"] or 0)
    dur = float(row["dur"] or 0)
    if not w or not h or not dur:
        _ff, fp = _live_ff()
        pw, ph, pdur = _media_wh_dur(fp, src)
        w = w or pw
        h = h or ph
        dur = dur or pdur
    short = min(w, h) if (w and h) else 0
    targets = []
    if short:
        for res, px in VARIANT_TARGETS:
            if px <= short:
                targets.append({"res": res, "label": res.upper()})
    items = []
    stale = []
    moved = []
    for v in _variant_rows(vid):
        res = v["res"]
        op = v.get("path") or ""
        np = variant_path(vid, res) or op
        if op and np and os.path.normcase(op) != os.path.normcase(np):
            # 旧版存 data/variants/<vid>/<res>.mp4 → 老数据自动挪到原视频同目录 `_转码<res>.mp4`
            # （D: → F: 跨盘 os.replace 会失败，用 shutil.move）
            try:
                if os.path.isfile(op) and not os.path.isfile(np):
                    shutil.move(op, np)
            except Exception:                                # noqa: BLE001
                pass
            if os.path.isfile(np):
                v["path"] = np
                v["size"] = os.path.getsize(np)
                moved.append((np, res))
        fp = v.get("path") or ""
        if fp and os.path.isfile(fp):
            is_dm = str(res).lower().endswith("-dm")
            base = str(res)[:-3].lower() if is_dm else str(res).lower()
            items.append({
                "res": res, "label": _variant_label(res),
                "kind": "dm" if is_dm else "trans", "base": base,
                "name": os.path.basename(fp), "path": fp,
                "w": int(v.get("w") or 0), "h": int(v.get("h") or 0),
                "size": int(v.get("size") or os.path.getsize(fp)),
                "added": float(v.get("added") or 0),
            })
        else:
            stale.append(res)
    if stale or moved:
        conn = connect()
        try:
            if stale:
                conn.executemany("DELETE FROM variants WHERE vid=? AND res=?", [(vid, r) for r in stale])
            if moved:
                conn.executemany("UPDATE variants SET path=?, size=? WHERE vid=? AND res=?",
                                 [(p, os.path.getsize(p), vid, r) for p, r in moved if os.path.isfile(p)])
            conn.commit()
        finally:
            conn.close()
    # 旧 data/variants 空目录顺手清掉（只有根目录本身还在才动，避免误删）
    for r in (stale or []):
        try:
            od = str(VARDIR / vid / (r + ".mp4"))
            d = os.path.dirname(od)
            if os.path.isdir(d) and not os.listdir(d) and os.path.dirname(os.path.abspath(d)) == os.path.abspath(str(VARDIR)):
                os.rmdir(d)
        except OSError:
            pass
    # 排序：清晰度从高到低（原画最前），同一清晰度里转码版在前、弹幕版紧随其后
    def _v_ord(x):
        b = str(x.get("base") or x.get("res") or "").lower()
        if b == "orig":
            px = 100000
        else:
            try:
                px = int(b.rstrip("p"))
            except Exception:                                # noqa: BLE001
                px = 0
        return (-px, 1 if x.get("kind") == "dm" else 0)
    items.sort(key=_v_ord)
    return {
        "ok": True, "id": vid,
        "src": {"w": w, "h": h, "short": short, "dur": round(dur, 2),
                "size": int(row["size"] or 0) if "size" in row.keys() else os.path.getsize(src)},
        "targets": targets, "items": items,
    }


def transcode_start(vid, res):
    """开始把一个视频转码成指定分辨率（后台线程；同一视频同一档位不重复起）。"""
    vid = str(vid or "").strip()
    res = str(res or "").strip().lower()
    if not vid or not _RES_RE.match(res):
        return {"ok": False, "error": "缺少视频 id 或分辨率参数不对"}
    row = danmaku_video_row(vid)
    if not row or not row["path"]:
        return {"ok": False, "error": "找不到这个视频"}
    if "album" in row.keys() and row["album"]:
        return {"ok": False, "error": "图文作品不支持按视频转码压缩"}
    src = row["path"]
    if not os.path.isfile(src):
        return {"ok": False, "error": "本地视频文件不存在（可能已移走或删除）"}
    out = variant_path(vid, res)
    if not out:
        return {"ok": False, "error": "分辨率参数不对"}
    key = vid + "|" + res
    with _TRANS_LOCK:
        cur = TRANSCODING.get(key)
        if cur and cur.get("state") == "running":
            return {"ok": True, "state": "running", "id": vid, "res": res}
        job = {"state": "running", "pct": 0.0, "t0": time.time(), "ended": 0,
               "error": "", "vid": vid, "res": res, "out": out}
        TRANSCODING[key] = job
    threading.Thread(target=_transcode_worker, args=(vid, res, src, out, job),
                     daemon=True, name="trans-" + res).start()
    return {"ok": True, "state": "running", "id": vid, "res": res}


def transcode_state(vid, res):
    vid = str(vid or "").strip()
    res = str(res or "").strip().lower()
    with _TRANS_LOCK:
        j = TRANSCODING.get(vid + "|" + res)
        if not j:
            return {"ok": True, "state": "idle", "id": vid, "res": res}
        return {"ok": True, "state": j.get("state"), "id": vid, "res": res,
                "pct": round(float(j.get("pct") or 0), 1),
                "error": j.get("error") or "",
                "elapsed": round(max(0.0, time.time() - float(j.get("t0") or time.time())), 1)}


def _transcode_worker(vid, res, src, out, job):
    # 临时文件放在输出同目录、扩展名用 .part（扫描不认识这个后缀，转码中不会被当成新视频入库）
    tmp = out + ".part"
    try:
        ff, fp = _live_ff()
        w, h, dur = _media_wh_dur(fp, src)
        if not (w and h):
            row = danmaku_video_row(vid)
            w, h = (int(row["w"] or 0), int(row["h"] or 0)) if row else (0, 0)
            dur = float((row["dur"] or 0) if row else 0)
        if not (w and h):
            raise RuntimeError("读不到视频分辨率，转不了")
        px = int(res.rstrip("p"))
        if w >= h:
            vf = "scale=-2:%d" % px           # 横屏：按高度
        else:
            vf = "scale=%d:-2" % px           # 竖屏：按宽度（短边，720P=720x1280）
        os.makedirs(os.path.dirname(out), exist_ok=True)
        cmd = [ff, "-hide_banner", "-loglevel", "error", "-nostats", "-y", "-i", src,
               "-vf", vf,
               "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p",
               "-c:a", "aac", "-b:a", "128k",
               "-movflags", "+faststart", "-progress", "pipe:1", "-f", "mp4", tmp]
        flags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                text=True, encoding="utf-8", errors="replace", creationflags=flags)
        err_tail = []

        def _drain():
            try:
                for ln in proc.stderr:
                    err_tail.append(ln.rstrip())
                    if len(err_tail) > 40:
                        del err_tail[0]
            except Exception:                                # noqa: BLE001
                pass

        threading.Thread(target=_drain, daemon=True).start()
        try:
            for ln in proc.stdout:
                s = ln.strip()
                if s.startswith("out_time_us=") or s.startswith("out_time_ms="):
                    try:
                        us = int(s.split("=", 1)[1] or 0)
                        if dur > 0:
                            job["pct"] = max(0.0, min(99.0, (us / 1e6) / dur * 100.0))
                    except Exception:                        # noqa: BLE001
                        pass
        finally:
            try:
                rc = proc.wait(timeout=30)
            except Exception:                                # noqa: BLE001
                try:
                    proc.kill()
                except Exception:                            # noqa: BLE001
                    pass
                rc = -1
        if rc != 0 or not os.path.isfile(tmp) or os.path.getsize(tmp) <= 0:
            raise RuntimeError("ffmpeg 转码失败：%s" % ("；".join(err_tail[-3:]) or ("exit %s" % rc))[:300])
        os.replace(tmp, out)
        ow, oh, odur = _media_wh_dur(fp, out)
        size = os.path.getsize(out)
        conn = connect()
        try:
            conn.execute(
                "INSERT OR REPLACE INTO variants(vid,res,path,w,h,size,dur,added) VALUES(?,?,?,?,?,?,?,?)",
                (vid, res, out, ow or 0, oh or 0, size, odur or dur or 0, time.time()))
            conn.commit()
        finally:
            conn.close()
        job.update(state="done", pct=100.0, ended=time.time(), size=size, w=ow, h=oh)
        print("[transcode] %s %s 完成：%d bytes -> %s" % (vid[:14], res, size, out), flush=True)
    except Exception as e:                                   # noqa: BLE001
        try:
            if os.path.exists(tmp):
                os.remove(tmp)
        except Exception:                                    # noqa: BLE001
            pass
        job.update(state="error", error=str(e)[:300], ended=time.time())
        try:
            print("[transcode] 失败：", job["error"], flush=True)
        except Exception:                                    # noqa: BLE001
            pass


def variant_delete(vid, res):
    """删除某个视频的某个版本（转码档 `480p` / 转码弹幕版 `480p-dm` / 原画弹幕版 `orig-dm`）：
    文件进回收站 + 删表行；原视频不动。"""
    vid = str(vid or "").strip()
    res = str(res or "").strip().lower()
    if not vid or not _VAR_KEY_RE.match(res):
        return {"ok": False, "error": "参数不对"}
    with _TRANS_LOCK:
        j = TRANSCODING.get(vid + "|" + res)
        if j and j.get("state") == "running":
            return {"ok": False, "error": "这一档正在转码，等转完再删"}
    with _DM_EXPORT_LOCK:
        jm = _DM_EXPORT.get(_dm_export_key(vid, res))
        if jm and jm.get("state") == "running":
            return {"ok": False, "error": "这一档弹幕版正在合成，等合成完再删"}
    conn = connect()
    try:
        row = conn.execute("SELECT path FROM variants WHERE vid=? AND res=?", (vid, res)).fetchone()
    finally:
        conn.close()
    fp = (row["path"] if row and row["path"] else "") or variant_path(vid, res)
    if fp and os.path.exists(fp):
        n, fails = _send_to_recycle([fp])
        if not n:
            return {"ok": False, "error": "删除失败（文件可能被占用）：" + ("；".join(fails) or "")[:120]}
    conn = connect()
    try:
        conn.execute("DELETE FROM variants WHERE vid=? AND res=?", (vid, res))
        conn.commit()
    finally:
        conn.close()
    try:
        d = os.path.dirname(fp) if fp else ""
        if d and os.path.isdir(d) and os.path.dirname(os.path.abspath(d)) == os.path.abspath(str(VARDIR)) \
                and not os.listdir(d):
            os.rmdir(d)
    except OSError:
        pass
    return {"ok": True, "removed": 1, "res": res}


def variant_purge(vid):
    """视频被删（单条 / 批量 / 整号）时清掉它所有转码版本（文件进回收站）。"""
    vid = str(vid or "").strip()
    if not vid:
        return
    paths = [v["path"] for v in _variant_rows(vid) if v.get("path") and os.path.exists(v["path"])]
    if paths:
        try:
            _send_to_recycle(paths)
        except Exception:                                    # noqa: BLE001
            pass
    conn = connect()
    try:
        conn.execute("DELETE FROM variants WHERE vid=?", (vid,))
        conn.commit()
    finally:
        conn.close()
    try:
        d = os.path.abspath(str(VARDIR / vid))
        if os.path.isdir(d) and os.path.dirname(d) == os.path.abspath(str(VARDIR)) and not os.listdir(d):
            os.rmdir(d)
    except OSError:
        pass


# ---------------------------------------------------------------- http

class Handler(BaseHTTPRequestHandler):
    server_version = "LocalDouyin/1.0"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        pass

    # -- helpers
    def merge_userscript(self, job):
        """油猴脚本的合成入口：兼容老 dymerge 服务的 `POST /merge`。

        job 和 merger.synthesize 同构（segments / music / totalMs / slotMs…），
        合成完把 mp4 直接回传，脚本那边存成文件。挑素材是在脚本面板里做的，
        传到这里的 segments 已经是用户勾过的那几段。
        """
        cfg = load_cfg()
        ff = (cfg.get("ffmpeg") or "ffmpeg").strip() or "ffmpeg"
        fp = (cfg.get("ffprobe") or "").strip()
        try:
            if not isinstance(job, dict) or not job.get("segments") or not job.get("music"):
                raise RuntimeError("缺少 segments / music（页面数据不完整）")
            with _MERGE_LOCK:
                out = merger.synthesize(job, ff, fp, "",
                                        lambda *a: print("[merge]", *a, flush=True))
        except Exception as e:                                 # noqa: BLE001
            print("[merge] 脚本合成失败:", str(e)[:200], flush=True)
            return self.send_json({"ok": False, "error": str(e)[:300]}, code=500)
        try:
            size = os.path.getsize(out)
            self.send_response(200)
            self.send_header("Content-Type", "video/mp4")
            self.send_header("Content-Length", str(size))
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            with open(out, "rb") as f:
                shutil.copyfileobj(f, self.wfile, 1 << 20)
        except ConnectionError:
            pass
        finally:
            _soft_rmtree(os.path.dirname(out))

    def send_json(self, obj, code=200):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        try:
            self.wfile.write(body)
        except ConnectionError:
            pass

    def send_bytes(self, data, ctype, code=200, cache="no-store"):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", cache)
        self.end_headers()
        try:
            self.wfile.write(data)
        except ConnectionError:
            pass

    def _cors_json(self, code, obj):
        """给油猴脚本用的 JSON 响应：douyin.com 页面跨域调本服务，必须带 CORS 头"""
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "*")
        self.send_header("Access-Control-Allow-Methods", "GET,POST,OPTIONS")
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        try:
            self.wfile.write(body)
        except ConnectionError:
            pass

    def do_OPTIONS(self):
        # 油猴脚本的跨域预检（POST /api/dy/import 前浏览器会先发 OPTIONS）
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "*")
        self.send_header("Access-Control-Allow-Methods", "GET,POST,OPTIONS")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def proxy_dy_media(self, url, head_only=False):
        """把抖音 CDN 的视频/图片透传出去（带 Referer，支持 Range 拖动）。

        <video> 要能拖进度条就必须原样回 206 + Content-Range，所以这里只做
        流式转发、不落盘——视频文件动辄几十兆，缓存没意义还占地方。
        """
        req = urllib.request.Request(url, headers={
            "User-Agent": _dy().UA,
            "Referer": "https://www.douyin.com/",
            "Accept": "*/*",
        })
        rng = self.headers.get("Range")
        if rng:
            req.add_header("Range", rng)
        try:
            r = urllib.request.urlopen(req, timeout=30)
        except Exception:
            self.send_error(502, "upstream failed")
            return
        try:
            code = r.getcode() or 200
            self.send_response(206 if code == 206 else 200)
            self.send_header("Content-Type", r.headers.get("Content-Type") or "video/mp4")
            for k in ("Content-Length", "Content-Range"):
                v = r.headers.get(k)
                if v:
                    self.send_header(k, v)
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("Cache-Control", "public, max-age=3600")
            self.end_headers()
            if head_only:
                return
            while True:
                b = r.read(65536)
                if not b:
                    break
                self.wfile.write(b)
        except Exception:
            pass
        finally:
            try:
                r.close()
            except Exception:
                pass

    def serve_file(self, path, ctype=None, no_cache=False):
        try:
            size = os.path.getsize(path)
        except OSError:
            self.send_error(404, "not found")
            return
        ctype = ctype or mimetypes.guess_type(path)[0] or "application/octet-stream"
        start, end = 0, size - 1
        rng = self.headers.get("Range")
        partial = False
        if rng and rng.startswith("bytes="):
            try:
                s, e = rng[6:].split("-", 1)
                if s:
                    start = int(s)
                    end = int(e) if e else size - 1
                else:
                    start = max(size - int(e), 0)
                if start <= end < size:
                    partial = True
            except Exception:
                partial = False
        if not partial:
            start, end = 0, size - 1
        length = max(end - start + 1, 0)
        self.send_response(206 if partial else 200)
        self.send_header("Content-Type", ctype)
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Length", str(length))
        if partial:
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        # 前端入口不进缓存，改完代码刷新即生效；带 hash 的 js/css 才长缓存
        low = str(path).lower()
        if no_cache:
            # 图文素材（`?n=` 下标寻址）：顺序重排后同一个地址会指向另一份文件，
            # 不能进浏览器缓存，否则保存完新顺序播放页还显示旧图
            self.send_header("Cache-Control", "no-store")
        elif low.endswith((".html", ".htm")) or "web-pc" in low:
            self.send_header("Cache-Control", "no-cache, must-revalidate")
        else:
            self.send_header("Cache-Control", "public, max-age=86400")
        self.end_headers()
        try:
            with open(path, "rb") as f:
                f.seek(start)
                left = length
                while left > 0:
                    chunk = f.read(min(262144, left))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    left -= len(chunk)
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass

    # -- routing
    def do_HEAD(self):
        try:
            self._do_GET(head_only=True)
        except Exception as e:                                 # noqa: BLE001
            self._fail(e)

    def do_GET(self):
        try:
            self._do_GET()
        except Exception as e:                                 # noqa: BLE001
            self._fail(e)

    def _fail(self, e):
        """兜底：接口里任何未预料的异常都**回一个 JSON**，别让连接直接断掉。

        以前异常一路抛到 socketserver，浏览器只看到 `net::ERR_EMPTY_RESPONSE`
        （像"点了没反应"，还没有任何提示）；数据库写失败（比如磁盘满）尤其如此。
        现在统一转成 {"ok": false, "error": "..."} 500，前端能直接把原因弹出来。

        同时把完整 traceback **落到 logs/error.log**：服务端的 stdout 经常被别的方式
        拉起来（前台工具 / 别的终端），日志文件里看不到，事后无从查起
        （2026-11-19 「删号 ValueError: embedded null character」就是查不到栈）。
        """
        if isinstance(e, ConnectionError):
            # 客户端自己断了（刷新页面 / 切标签 / 浏览器等不及放弃）：不是服务端故障，
            # 别打栈、别往 error.log 里堆假 500，也别再试着回包（连接已经没了）
            return
        try:
            traceback.print_exc()
        except Exception:                                      # noqa: BLE001
            pass
        try:
            with open(str(DATA.parent / "logs" / "error.log"), "a", encoding="utf-8") as f:
                f.write("\n===== %s  %s  %s\n"
                        % (time.strftime("%Y-%m-%d %H:%M:%S"),
                           getattr(self, "command", ""), getattr(self, "path", "")))
                traceback.print_exc(file=f)
                f.flush()
        except Exception:                                      # noqa: BLE001
            pass
        msg = "%s: %s" % (type(e).__name__, e)
        low = str(e).lower()
        if isinstance(e, sqlite3.OperationalError) and "disk" in low:
            msg = "磁盘空间不足，数据库写不进去（%s）。先清理目标盘的剩余空间" % e
        try:
            self.send_json({"ok": False, "error": "服务端异常：" + msg}, 500)
        except Exception:                                      # noqa: BLE001
            pass

    def _do_GET(self, head_only=False):
        u = urlparse(self.path)
        p = u.path
        params = parse_qs(u.query)

        # ---- 前端：PC 网页版（web-pc）----
        site = WEBPC if WEBPC.is_dir() else None
        if site and not p.startswith(("/api", "/media", "/thumb", "/avatar", "/bg", "/dyimg",
                                      "/dyvid", "/fixed", "/static", "/frameq", "/variant/")):
            rel = p.lstrip("/")
            if rel:
                fp = (site / rel).resolve()
                try:
                    inside = str(fp).startswith(str(site.resolve()))
                except Exception:
                    inside = False
                if inside and fp.is_file():
                    ctype = mimetypes.guess_type(str(fp))[0] or "application/octet-stream"
                    if ctype.startswith("text/") or ctype in ("application/javascript", "application/json"):
                        ctype += "; charset=utf-8"
                    return self.serve_file(str(fp), ctype)
            return self.serve_file(str(site / "index.html"), "text/html; charset=utf-8")

        # ---- 老版自建界面（保留，方便对照）
        if p in ("/", "/index.html"):
            return self.static("index.html", "text/html; charset=utf-8", head_only)
        if p.startswith("/static/"):
            name = p[len("/static/"):]
            ctype = mimetypes.guess_type(name)[0] or "application/octet-stream"
            if ctype.startswith("text/") or ctype in ("application/javascript",):
                ctype += "; charset=utf-8"
            return self.static(name, ctype, head_only)

        if p == "/api/stats":
            return self.send_json(q_stats())
        if p == "/api/reparse":
            return self.send_json(REPARSE)
        if p == "/api/items":
            return self.send_json(q_items(params))
        if p == "/api/album/mix":
            # 重排后的后台合成进度：?id=作品id → {state, ok, done, file, removed, error}
            return self.send_json(album_mix_status((params.get("id") or [""])[0]))
        if p == "/api/wall":
            return self.send_json(wall_list())
        if p == "/api/frame/res":
            # 油猴在 douyin.com 上搜完，跳过来的本地页面按 token 回来取结果
            d = frame_get(params.get("token", [""])[0])
            if not d:
                return self.send_json({"ok": False,
                                       "error": "这次画面识别的结果已经过期，重新点一次就好了"})
            return self.send_json(d)
        if p == "/api/history":
            return self.send_json(q_history(params))
        if p == "/api/authors":
            t = time.time()
            res = q_authors(params)
            cost = time.time() - t
            if cost >= 1.0:
                # 作者列表偶发慢要能看见是哪次、什么条件（启动首访那次尤其）
                print("[slow] /api/authors %.2fs ?%s" % (cost, u.query[:160]), flush=True)
            return self.send_json(res)
        if p == "/api/search":
            return self.send_json(q_search(params))
        if p == "/api/sem/search":
            # 纯文字「语义搜画面」：CLIP 按画面内容找，和上面那条按字面找的分开走
            # （两条路都保留：关键词快而准，语义能按描述找画面但慢且会带长尾）
            return self.send_json(sem_search(params))
        if p == "/api/following":
            return self.send_json(q_following(params))
        if p == "/api/watch":
            # 首页「待更新」胶囊 + 待更新页共用：列表很短，一次全给
            return self.send_json(q_watch())
        if p == "/api/me":
            d = q_stats()
            d["name"] = "我的抖音库"
            return self.send_json(d)
        if p == "/api/collections":
            return self.send_json(q_collections())
        if p == "/api/coll/of":
            vid = params.get("vid", [""])[0]
            conn = connect()
            r = conn.execute("SELECT coll_id FROM coll_items WHERE vid=?", (vid,)).fetchone()
            conn.close()
            return self.send_json({"ok": True, "coll_id": (r[0] if r else 0)})
        if p == "/api/dy/review":
            # 待细查：游客接口没查到的作者（等用户用登录接口单独复核）
            lim = int(params.get("limit", ["0"])[0] or 0)
            items = q_review()
            return self.send_json({"total": len(items),
                                   "count": len(items[:lim] if lim else items),
                                   "items": items[:lim] if lim else items})
        if p == "/api/dy/targets":
            only_failed = params.get("failed", [""])[0] in ("1", "true")
            mode = params.get("mode", [""])[0]
            lim = int(params.get("limit", ["0"])[0] or 0)
            if mode == "incomplete":
                retry = params.get("retry", [""])[0] in ("1", "true")
                wait = q_incomplete(include_fail=retry)
            else:
                wait = q_fill_targets(only_failed=only_failed)
            return self.send_json({"authors": wait[:lim] if lim else wait, "total": len(wait)})
        if p == "/api/dy/has":
            # 油猴：这条作品在不在本地库？→ 在就把按钮换成灰的「✓ 已存本地库」，
            # 不用点下去才知道「重复下载会被拦」。纯本地查询（秒回，不占线上配额）。
            aid = (params.get("aweme_id", [""])[0] or params.get("id", [""])[0]).strip()
            return self._cors_json(200, dy_has(aid))
        if p == "/api/dy/preview":
            # 油猴：点「存入本地库」前先问一句这是什么作品 ——
            # 图文（抖音的「图文」作品就是多张图/夹视频段）就把素材列表给出去，
            # 让用户在抖音页面上先挑要哪几张，再带着 pick 去 import。
            aid = (params.get("aweme_id", [""])[0] or params.get("id", [""])[0]).strip()
            if not aid.isdigit():
                return self._cors_json(400, {"ok": False, "error": "缺少 aweme_id"})
            try:
                det = _dy().api_detail(aid)
            except Exception as e:                             # noqa: BLE001
                return self._cors_json(200, {"ok": False, "error": "读取作品失败：%s" % str(e)[:120]})
            if det.get("err"):
                return self._cors_json(200, {"ok": False, "error": det["err"]})
            imgs = det.get("imgs") or []
            return self._cors_json(200, {
                "ok": True,
                "id": aid,
                "desc": (det.get("desc") or "")[:200],
                "album": bool(imgs),
                "n": len(imgs),
                "music": ((det.get("music") or {}).get("title") or "")[:80],
                "imgs": [{"i": i,
                          "cover": x.get("cover") or x.get("src") or "",
                          "kind": x.get("kind") or "image",
                          # 视频素材：可播放地址（原始直链 + 本地代理兜底），图文挑素材时能直接预览视频
                          "src": (x.get("src") or "") if (x.get("kind") == "video") else "",
                          "proxy": _dy_proxy(x.get("src"), "vid") if (x.get("kind") == "video") else "",
                          "dur": x.get("dur") or 0} for i, x in enumerate(imgs)],
            })
        if p == "/api/author/sec":
            # 油猴兜底：播放页 DOM 里捞不到作者主页链接时（如 /user/self?modal_id=、
            # 满屏推荐卡里的作品），拿作品 id 走**一次**详情接口要作者的 sec_uid。
            # 底层就是早就有的 dyfetch.api_detail（短码反推号那套用的同一个），
            # 这里只把它暴露给油猴，不下载、不写库、不碰搜索端点（不受搜索冻结影响）。
            aid = (params.get("aid", [""])[0] or params.get("aweme_id", [""])[0] or "").strip()
            if not aid.isdigit() or len(aid) < 12:
                return self._cors_json(400, {"ok": False, "error": "作品 id 不对"})
            try:
                det = _dy().api_detail(aid)
            except Exception as e:                             # noqa: BLE001
                return self._cors_json(200, {"ok": False,
                                             "error": "读取作品失败：%s" % str(e)[:120]})
            if det.get("err"):
                return self._cors_json(200, {"ok": False, "error": det["err"]})
            au = det.get("author") or {}
            sec = (au.get("sec_uid") or "").strip()
            if len(sec) < 18:                                  # self 之类占位符不算
                return self._cors_json(200, {"ok": False, "error": "详情里没有可用的 sec_uid"})
            return self._cors_json(200, {
                "ok": True, "sec_uid": sec, "aid": aid,
                "dy_id": (au.get("dy_id") or "").strip(),
                "nickname": (au.get("nickname") or "").strip(),
            })
        if p == "/api/dy/state":
            tab = params.get("tab", [""])[0]
            if tab:
                presence_touch(tab, params.get("author", [""])[0], params.get("nick", [""])[0])
            return self.send_json(dy_state())
        if p == "/api/dy/schedule":
            # 定时开跑的状态（还有多久 / 到点没）
            return self.send_json(sched_info())
        if p == "/api/dy/task":
            tid = params.get("id", [""])[0]
            if not tid:
                # 不带 id：问「现在有没有在跑的批量」。刷新页面后前端就是靠这个
                # 找回任务句柄的 —— 后端任务不随页面刷新停止，进度条不该丢
                run = [t for t in DY_TASK.values() if t.get("state") == "running"]
                if run:
                    return self.send_json(run[0])
                si = sched_info()
                return self.send_json({"state": "none",
                                       "scheduled": si if si.get("pending") else None})
            return self.send_json(DY_TASK.get(tid) or {"state": "none"})
        if p == "/api/dy/freeze":
            return self.send_json(dy_freeze({}))
        if p == "/api/dy/posts":
            a = params.get("author", [""])[0]
            cur = int(params.get("cursor", ["0"])[0] or 0)
            return self.send_json(dy_posts(a, cur))
        if p == "/api/dlcfg":
            cfg = load_cfg()
            root = (cfg.get("download_root") or "").strip()
            scan = any(_same_path(r.get("path"), root) for r in cfg.get("roots", []))
            return self.send_json({"root": root, "exists": bool(root and os.path.isdir(root)),
                                   "quality": cfg.get("download_quality") or "max",
                                   "merge": bool(cfg.get("download_merge", True)),
                                   # 播放页删除要不要弹确认框（配置页开关，默认要确认）
                                   "del_no_confirm": bool(cfg.get("del_no_confirm", False)),
                                   # 鼠标悬浮即播（列表卡片预览）；默认开
                                   "hover_play": bool(cfg.get("hover_play", True)),
                                   # 列表悬浮预览默认出声（记住用户在预览里的开声选择）；默认静音
                                   "hover_sound": bool(cfg.get("hover_sound", False)),
                                   # 大屏鼠标悬浮格子自动开声；默认开
                                   "wall_hover_sound": bool(cfg.get("wall_hover_sound", True)),
                                   # 归档目录要不要作为数据源参与扫描（本地库能不能看到归档文件）
                                   "scan": bool(root and scan)})
        if p == "/api/dy/download":
            # 带 id 查任务进度；不带 id 不会启动任何东西（启动走 POST）
            tid = params.get("id", [""])[0]
            with _dl_lock:
                t = DL_TASKS.get(tid)
                d = dict(t) if t else {"state": "none"}
                if t and t.get("state") == "queued" and tid in _DL_PENDING:
                    d["queue_pos"] = _DL_PENDING.index(tid) + 1
            return self.send_json(d)
        if p == "/api/live/status":
            # 油猴「录制直播」面板轮询：{id} → 录制任务状态（带 CORS，页面跨域来查）
            return self._cors_json(200, live_status(params.get("id", [""])[0]))
        if p == "/api/live/probe":
            # 录制面板打开时探查直播间：主播/标题/可选清晰度（只查不录，带 CORS）
            return self._cors_json(200, live_probe(params.get("web_rid", [""])[0],
                                                   params.get("res", [""])[0]))
        if p == "/api/danmaku":
            # 播放页弹幕：按视频 id 读同目录的 _弹幕.txt → {ok,has,count,file,items:[{t,text}]}
            return self.send_json(danmaku_get(params.get("id", [""])[0]))
        if p == "/api/danmaku/export":
            # 转码面板「合成弹幕版」进度：?id=<视频id>&res=orig-dm|480p-dm → {state:idle|running|done|error, pct, out, name, error}
            return self.send_json(danmaku_export_state(params.get("id", [""])[0],
                                                       params.get("res", [""])[0]))
        if p == "/api/variants":
            # 播放页转码面板：?id=<视频id> → 原视频宽高/时长/大小 + 可选档位 + 已转码版本列表
            return self.send_json(variants_info(params.get("id", [""])[0]))
        if p == "/api/transcode":
            # 转码进度轮询：?id=<视频id>&res=720p → {state:idle|running|done|error, pct, error}
            return self.send_json(transcode_state(params.get("id", [""])[0],
                                                  params.get("res", [""])[0]))
        if p == "/api/dy/rates":
            return self.send_json(dy_rates(params.get("id", [""])[0],
                                           fresh=bool(params.get("fresh"))))
        if p == "/api/dy/resync":
            # 直链过期：重签 + 写回快照（GET 方便排查，正常由播放器报错时自动调）
            return self.send_json(dy_resync(params.get("id", [""])[0]))
        if p == "/api/dy/refill":
            # 地址栏也能直接用：/api/dy/refill?author=<作者键>
            # 不带 author 时返回用法说明（不是 404 空白页）
            bg = params.get("bg", ["1"])[0] not in ("0", "false", "no")
            return self.send_json(dy_refill_api({"author": params.get("author", [""])[0],
                                                 "bg": bg}))
        if p == "/api/profile":
            a = params.get("author", [""])[0]
            d = dict(get_profile(a) or {})
            d["enrich"] = ENRICH.get(a, "")
            return self.send_json(d)
        if p == "/api/author/links":
            # 同人异号：作者页头部切换用
            return self.send_json(
                q_author_links(params.get("author", [""])[0]))
        if p == "/api/author/info":
            # 作者页头部资料：独立于作品列表（仅本号 0 条 / 空账号时也能显示）
            return self.send_json(
                q_author_info(params.get("author", [""])[0]))
        if p == "/api/author/same":
            # 找同源作者：这个号的磁盘目录 → Drecall 文件夹比对 → 命中的目录翻回号。
            # 只读接口，油猴在抖音线上主页也能直接 GET（带 sec_uid）。
            return self.send_json(author_same(params))
        if p == "/api/presence/open":
            # 油猴长按「投给」的主列表：本地库另外开着的作者主页（纯内存，零磁盘/线上）
            return self._cors_json(200, presence_open())
        if p == "/api/pureimg":
            # 作者页「纯图」标签：该号目录下不入库的孤立图片
            return self.send_json(pure_imgs(params.get("author", [""])[0],
                                             params.get("scope", ["all"])[0]))
        if p == "/api/raw":
            # 纯图原图输出（只放行数据源目录内的图片文件）
            fp = raw_image_ok(params.get("p", [""])[0])
            if not fp:
                self.send_error(404)
                return
            return self.serve_file(fp, media_ctype(fp))
        if p == "/api/scan":
            return self.send_json(SCAN)
        if p == "/api/roots/used":
            # 作者页根目录下拉：实际有作品的根（videos.root）分布，不读配置写死的 roots
            return self.send_json(q_used_roots(params.get("author", [""])[0],
                                               params.get("scope", ["all"])[0]))
        if p == "/api/roots":
            cfg = load_cfg()
            arch = (cfg.get("download_root") or "").strip()
            out = []
            for r in cfg.get("roots", []):
                pth = r.get("path", "")
                out.append({"path": pth, "name": r.get("name") or os.path.basename(pth),
                            "exists": bool(pth and os.path.isdir(pth)),
                            # 归档目录在配置里单独一项，这里只标个牌子，不让在这删
                            "archive": _same_path(pth, arch),
                            "folder_author": r.get("folder_author") or "auto",
                            # 排除目录：扫描时不进这些子树（相对根目录或绝对路径都行）
                            "exclude": [x for x in (r.get("exclude") or []) if str(x).strip()]})
            return self.send_json({"roots": out, "archive": arch})

        if p.startswith("/api/fix/"):
            return self.send_json({"state": fix_state(p[len("/api/fix/"):].split(".")[0])})

        if p.startswith("/fixed/"):
            vid = p[len("/fixed/"):].split(".")[0]
            fp = FIXDIR / f"{vid}.mp4"
            if not fp.exists():
                self.send_error(404)
                return
            return self.serve_file(str(fp), "video/mp4")

        if p.startswith("/frameq/"):
            # 「识别画面」抓下来的那一帧（只读自己写进去的目录，不接受外部路径）
            name = os.path.basename(p[len("/frameq/"):])
            fp = FRAMEQ / name
            if not name or not fp.is_file():
                self.send_error(404)
                return
            return self.serve_file(str(fp), mimetypes.guess_type(name)[0] or "image/jpeg")

        if p.startswith("/variant/"):
            # 转码压缩后的分辨率版本：/variant/<视频id>/<720p>.mp4（只认 variants 表 / 自己目录，不认外部路径）
            rest = p[len("/variant/"):]
            parts = rest.split("/")
            if len(parts) == 2:
                vid = unquote(parts[0])
                res = parts[1].split(".")[0].lower()
                fp = ""
                if _VAR_KEY_RE.match(res):
                    conn = connect()
                    try:
                        r = conn.execute("SELECT path FROM variants WHERE vid=? AND res=?",
                                         (vid, res)).fetchone()
                        fp = r["path"] if r else ""
                    finally:
                        conn.close()
                    if not fp:
                        fp = variant_path(vid, res)
                if fp and os.path.isfile(fp):
                    return self.serve_file(fp, "video/mp4")
            self.send_error(404)
            return

        if p.startswith("/media/"):
            vid = p[len("/media/"):].split(".")[0]
            base = wall_clip_base(vid)     # 同一视频的多份片段副本共用源文件（id 带 ~cN 后缀）
            # 图文里「单独加入大屏」的视频段：合成 id `<作品id>~s<素材下标>`（可再带 ~cN 副本后缀），直接回这段视频文件
            seg = wall_seg_parse(base)
            if seg:
                fp = album_file(seg[0], seg[1])
                if not fp:
                    self.send_error(404, "album item missing")
                    return
                return self.serve_file(fp, media_ctype(fp), no_cache=True)
            # 图文作品：一个 id + `?n=<第几个素材>` 取原始图片 / 视频段，
            # `?n=bgm` 取背景音乐。素材文件名只从 album 清单里取，不接受外部路径
            n = (params.get("n", [""])[0] or "").strip()
            if n:
                fp = album_file(base, n)
                if not fp:
                    self.send_error(404, "album item missing")
                    return
                return self.serve_file(fp, media_ctype(fp), no_cache=True)
            fp = wall_ext_path(base) if str(base).startswith("wxt_") else media_path(base)
            if not fp or not os.path.exists(fp):
                self.send_error(404, "media missing")
                return
            return self.serve_file(fp, media_ctype(fp))

        if p.startswith("/thumb/"):
            vid = p[len("/thumb/"):].split(".")[0]
            base = wall_clip_base(vid)
            seg = wall_seg_parse(base)
            fp = album_file(seg[0], seg[1]) if seg else (wall_ext_path(base) if str(base).startswith("wxt_") else media_path(base))
            if not fp or not os.path.exists(fp):
                self.send_error(404)
                return
            out = make_thumb(base, fp)
            if not out:
                # 缩略图生成失败（视频损坏 / 编码不支持）时给个占位图，别让卡片裂开
                svg = (b'<svg xmlns="http://www.w3.org/2000/svg" width="320" height="426">'
                       b'<rect width="320" height="426" fill="#1e1e1e"/>'
                       b'<circle cx="160" cy="200" r="26" fill="#3a3a3a"/>'
                       b'<path d="M152 188l22 12-22 12z" fill="#6a6a6a"/></svg>')
                self.send_response(200)
                self.send_header("Content-Type", "image/svg+xml")
                self.send_header("Content-Length", str(len(svg)))
                self.send_header("Cache-Control", "public, max-age=86400")
                self.end_headers()
                if not head_only:
                    self.wfile.write(svg)
                return
            return self.serve_file(out, "image/jpeg")

        if p.startswith("/avatar/"):
            raw = unquote(p[len("/avatar/"):])
            name = raw.rsplit(".", 1)[0] if "." in raw else raw
            return self.send_avatar(name, head_only)

        if p.startswith("/dyvid"):
            u = (params.get("u", [""])[0] or "").strip()
            if not u.startswith("http"):
                self.send_error(404)
                return
            self.proxy_dy_media(u, head_only)
            return

        if p.startswith("/dyimg"):
            u = (params.get("u", [""])[0] or "").strip()
            if not u.startswith("http"):
                self.send_error(404)
                return
            name, err = _dy().download_cover(u)
            if not name:
                self.send_error(404)
                return
            fp = IMG_DIR / name
            data = fp.read_bytes()
            self.send_response(200)
            self.send_header("Content-Type", media_ctype(str(fp)))
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "public, max-age=604800")
            self.end_headers()
            if not head_only:
                self.wfile.write(data)
            return

        if p.startswith("/bg/"):
            raw = unquote(p[len("/bg/"):])
            name = raw.rsplit(".", 1)[0] if "." in raw else raw
            name = re.sub(r"[^A-Za-z0-9_-]", "", name)[:48]
            fp = BG_DIR / (name + ".jpg")
            if not fp.is_file():
                self.send_error(404)
                return
            data = fp.read_bytes()
            self.send_response(200)
            self.send_header("Content-Type", "image/jpeg")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "public, max-age=604800")
            self.end_headers()
            if not head_only:
                self.wfile.write(data)
            return

        self.send_error(404)

    AVATAR_COLORS = ["#FE2C55", "#25F4EE", "#7C5CFF", "#FF9F0A", "#34C759",
                     "#FF375F", "#5E5CE6", "#00C7BE", "#FF6B00", "#8E8E93"]

    def send_avatar(self, name, head_only=False):
        """有抖音头像就返回真图，没有就按名字生成首字头像"""
        name = (name or "").strip() or "?"
        try:
            prof = get_profile(name)
        except Exception:
            prof = None
        if prof and prof.get("avatar_file"):
            fp = AVA_DIR / prof["avatar_file"]
            if fp.is_file():
                try:
                    data = fp.read_bytes()
                    self.send_response(200)
                    self.send_header("Content-Type", "image/jpeg")
                    self.send_header("Content-Length", str(len(data)))
                    self.send_header("Cache-Control", "public, max-age=604800")
                    self.end_headers()
                    if not head_only:
                        self.wfile.write(data)
                    return
                except Exception:
                    pass
        ch = name[0]
        color = self.AVATAR_COLORS[int(hashlib.md5(name.encode("utf-8")).hexdigest()[:2], 16)
                                   % len(self.AVATAR_COLORS)]
        esc = ch.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
        svg = (
            '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="120" viewBox="0 0 120 120">'
            f'<rect width="120" height="120" fill="{color}"/>'
            f'<text x="60" y="63" font-size="54" fill="#fff" text-anchor="middle" '
            'dominant-baseline="middle" font-family="-apple-system,BlinkMacSystemFont,'
            f'&quot;PingFang SC&quot;,&quot;Microsoft YaHei&quot;,sans-serif">{esc}</text></svg>'
        )
        data = svg.encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "image/svg+xml; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "public, max-age=604800")
        self.end_headers()
        if not head_only:
            try:
                self.wfile.write(data)
            except ConnectionError:
                pass

    def do_POST(self):
        try:
            self._do_POST()
        except Exception as e:                                 # noqa: BLE001
            self._fail(e)

    def wall_ext_upload(self, u):
        """接收从系统直接拖进大屏的视频文件（原始二进制 body，不解析 multipart）：
        存到 data/wall_ext/<id><ext>，返回 {ok, id, title}；之后用面板 place 动作放进大屏。"""
        qs = parse_qs(u.query or "")
        name = os.path.basename((qs.get("name") or [""])[0] or "").strip()
        if len(name) > 120:
            name = name[-120:]
        ext = os.path.splitext(name)[1].lower()
        if ext not in VIDEO_EXT:
            ctype = (self.headers.get("Content-Type") or "").split(";")[0].strip().lower()
            ext = {".mp4": ".mp4", "video/mp4": ".mp4", "video/webm": ".webm", "video/quicktime": ".mov",
                   "video/x-matroska": ".mkv", "video/x-msvideo": ".avi", "video/x-flv": ".flv",
                   "video/mp2t": ".ts", "video/mpeg": ".mpg"}.get(ctype, ".mp4")
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except (TypeError, ValueError):
            length = 0
        if length <= 0:
            return self.send_json({"ok": False, "error": "文件是空的"}, 400)
        if length > 8 * 1024 * 1024 * 1024:
            return self.send_json({"ok": False, "error": "文件太大（上限 8GB）"}, 413)
        try:
            WALL_EXT.mkdir(parents=True, exist_ok=True)
            vid = "wxt_%d_%s" % (int(time.time() * 1000), os.urandom(3).hex())
            tmp = WALL_EXT / (vid + ".part")
            dst = WALL_EXT / (vid + ext)
            left = length
            with open(tmp, "wb") as f:
                while left > 0:
                    chunk = self.rfile.read(min(1024 * 1024, left))
                    if not chunk:
                        break
                    f.write(chunk)
                    left -= len(chunk)
            if left > 0:
                raise IOError("上传中断，还差 %d 字节" % left)
            os.replace(str(tmp), str(dst))
            title = name or ("外部视频" + ext)
            try:
                (WALL_EXT / (vid + ".json")).write_text(
                    json.dumps({"title": title, "ext": ext, "size": length, "at": time.time()},
                               ensure_ascii=False), encoding="utf-8")
            except OSError:
                pass
            return self.send_json({"ok": True, "id": vid, "title": title, "size": length})
        except Exception as e:                                 # noqa: BLE001
            try:
                tmp = WALL_EXT / (vid + ".part")
                if tmp.exists():
                    tmp.unlink()
            except Exception:                                  # noqa: BLE001
                pass
            return self.send_json({"ok": False, "error": "保存失败：" + str(e)}, 500)

    def _do_POST(self):
        u = urlparse(self.path)
        if u.path == "/api/wall/ext":
            return self.wall_ext_upload(u)
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b"{}"
        try:
            body = json.loads(raw.decode("utf-8") or "{}")
        except Exception:
            body = {}

        if u.path == "/api/wall":
            return self.send_json(wall_op(body))

        if u.path in ("/merge", "/api/merge"):
            return self.merge_userscript(body)

        if u.path == "/api/fix":
            vid = body.get("id")
            if not vid:
                return self.send_json({"state": "error"})
            return self.send_json({"state": start_fix(vid)})

        if u.path == "/api/frame/search":
            # 播放页「识别画面」：当前这一帧 → Drecall 以图搜库 → 命中路径映射回作品。
            # body: {vid, t?, n?, data?}（data = 前端 canvas 截图，线上作品用它）
            return self.send_json(frame_search(body))

        if u.path == "/api/collections":
            # 收藏夹（归档夹）增删改：create / rename / delete / order
            op = (body.get("op") or "").strip()
            name = (body.get("name") or "").strip()
            cid = body.get("id")
            conn = connect()
            try:
                if op == "create":
                    if not name:
                        return self.send_json({"ok": False, "error": "名字不能为空"})
                    old = conn.execute("SELECT id FROM collections WHERE name=?",
                                       (name,)).fetchone()
                    if old:
                        return self.send_json({"ok": True, "id": old["id"],
                                               "name": name, "existed": True})
                    n = conn.execute(
                        "SELECT COALESCE(MAX(ord),0)+1 FROM collections").fetchone()[0]
                    cur = conn.execute(
                        "INSERT INTO collections(name,ord,ts) VALUES(?,?,?)",
                        (name, n, time.time()))
                    conn.commit()
                    return self.send_json({"ok": True, "id": cur.lastrowid, "name": name})
                if op == "rename":
                    if not cid or not name:
                        return self.send_json({"ok": False, "error": "缺 id 或名字"})
                    conn.execute("UPDATE collections SET name=? WHERE id=?", (name, int(cid)))
                    conn.commit()
                    return self.send_json({"ok": True})
                if op == "delete":
                    if not cid:
                        return self.send_json({"ok": False, "error": "缺 id"})
                    conn.execute("DELETE FROM coll_items WHERE coll_id=?", (int(cid),))
                    conn.execute("DELETE FROM collections WHERE id=?", (int(cid),))
                    conn.commit()
                    return self.send_json({"ok": True})
                if op == "order":
                    for i, x in enumerate(body.get("ids") or []):
                        conn.execute("UPDATE collections SET ord=? WHERE id=?", (i, int(x)))
                    conn.commit()
                    return self.send_json({"ok": True})
                return self.send_json({"ok": False, "error": "未知操作"})
            finally:
                conn.close()

        if u.path == "/api/coll/set":
            # 归档：把一条收藏放进某个夹（coll_id=0 → 退回未分类）
            vid = (body.get("vid") or "").strip()
            if vid:
                set_coll(vid, int(body.get("coll_id") or 0))
            return self.send_json({"ok": True})

        if u.path == "/api/fav":
            vid = body.get("id")
            if vid:
                set_fav(vid, bool(body.get("on")), body.get("info"))
            return self.send_json({"ok": True})

        if u.path == "/api/del":
            # 播放页「删除」：本地文件进回收站 + 库记录清掉（播放页按钮有确认弹窗）
            return self.send_json(del_video_record(body.get("id")))

        if u.path == "/api/open-folder":
            # 播放页「资源管理器里打开」：按 id 从库里查路径，explorer 定位并选中文件
            return self.send_json(open_in_explorer(body.get("id")))

        if u.path == "/api/del/batch":
            # 作者页「批量删除」：同上口径逐条处理，一条失败不影响其它条
            return self.send_json(del_videos(body.get("ids")))

        if u.path == "/api/author/delete":
            # 作者页右上角「删除」：dry 只回清单给确认弹窗，confirm 才真删。
            # 文件一律进回收站（可还原），库记录整号清空。
            raw = body.get("author")
            a = (raw if isinstance(raw, str) else ("" if raw is None else str(raw))).strip()
            # 操作对象打一行日志：删号是不可逆操作，出了事要能一眼看出删的是谁
            print("[del] 请求 a=%r dry=%s confirm=%s"
                  % (a, bool(body.get("dry")), bool(body.get("confirm"))), flush=True)
            if "\x00" in a:
                return self.send_json({"ok": False, "error": "作者名里有空字符，拒绝执行"}, 400)
            if body.get("dry"):
                return self.send_json(author_delete_plan(a))
            if not body.get("confirm"):
                return self.send_json({"ok": False, "error": "缺少 confirm，未执行删除"})
            return self.send_json(author_delete(a))

        if u.path == "/api/like":
            vid = body.get("id")
            if vid:
                set_liked(vid, bool(body.get("on")), body.get("info"))
            return self.send_json({"ok": True})

        if u.path == "/api/follow":
            au = (body.get("author") or "").strip()
            if au:
                set_followed(au, bool(body.get("on")))
                # 关注了顺手把它加进补全队列的优先位置：没资料就补一次
                if body.get("on") and not (get_profile(au) or {}).get("nickname"):
                    threading.Thread(target=dy_fill_one, args=(au,), daemon=True).start()
            return self.send_json({"ok": True})

        if u.path == "/api/dy/author/clear":
            # 「误判清除」：自动补全抓错了人（比如被同名/同词的别的账号顶掉），
            # 把资料整行删掉回到「未知 · 归档」，作品和文件都不动，人工再补。
            au = (body.get("author") or "").strip()
            if not au:
                return self.send_json({"ok": False, "error": "缺少作者"})
            n = clear_author_profile(au)
            return self.send_json({"ok": True, "removed": n, "author": au})

        if u.path == "/api/dy/author/link":
            # 「＋ 加关联账号」：手动挂一个同人异号；没资料就顺手用游客通道抓
            return self.send_json(dy_author_link(body))

        if u.path == "/api/dy/author/unlink":
            # 作者页「断开关联」：把当前作者自己从同人异号组里分出去
            return self.send_json(dy_author_unlink(body))

        if u.path == "/api/watch/add":
            # 油猴悬浮球右胶囊「加入追更」/ 别处塞号进来
            return self.send_json(watch_add(body.get("author")))

        if u.path == "/api/watch/remove":
            # 首页「待更新」里点开看过 → 从队列里去掉
            return self.send_json(watch_remove(body.get("author")))

        if u.path == "/api/dy/link/fill":
            # 按「主页链接」抓资料（人工已定位到号时用）：不搜抖音号、不吃搜索配额。
            au = (body.get("author") or "").strip()
            url = (body.get("url") or body.get("home_url") or "").strip()
            if not au:
                return self.send_json({"ok": False, "error": "缺少作者"})
            if not url:
                return self.send_json({"ok": False, "error": "缺少主页链接"})
            try:
                r = dy_fill_link(au, url, adopt=bool(body.get("adopt")),
                                 steal=bool(body.get("steal")))
            except Exception as e:
                if type(e).__name__ == "RateLimited":
                    return self.send_json({"ok": False, "error": "主页接口被限流了，稍后再试"})
                return self.send_json({"ok": False, "error": str(e)[:160]})
            return self.send_json(r)

        if u.path == "/api/dy/mark":
            # 外部脚本（虚拟机批量器）回写「非抓取类」结论：私密号等。
            au = (body.get("author") or "").strip()
            kind = (body.get("kind") or "").strip()
            if not au:
                return self.send_json({"ok": False, "error": "缺少作者"})
            if kind == "private":
                mark_private(au, body.get("reason") or "私密账号（没有分享名片，拿不到主页链接）")
                return self.send_json({"ok": True, "author": au, "kind": "private"})
            return self.send_json({"ok": False, "error": "未知的 kind: %s" % kind})

        if u.path == "/api/profile/edit":
            au = (body.get("author") or "").strip()
            if not au:
                return self.send_json({"ok": False, "error": "缺少作者"})
            # 轻保存（2026-12-20 用户定档）：**一样写数据库**，只是不联动请求线上抖音接口
            # （不 dy_fill_one 搜索、不 dy_fill_link 抓主页）。改名/改号的身份迁移是本地库操作，照走。
            light = bool(body.get("light"))
            fields = {}
            for k in ("nickname", "signature", "dy_id", "ip_loc", "gender", "city",
                      "avatar_file", "sec_uid", "new_id", "home_url"):
                if k in body:
                    fields[k] = (body.get(k) or "").strip()
            # 主页链接不是资料列，别往 profiles 里塞（它只是取数的入口）
            home = (fields.pop("home_url", "") or "").strip()
            home_sec = ""
            if home:
                # 先确认链接能用，别等保存完才发现粘错了
                _hs, _he = _sec_from_home(home)
                if not _hs:
                    return self.send_json({"ok": False, "error": _he or "主页链接里没找到 id"})
                home_sec = _hs
                # 跟库里已经挂的那个主页是同一个 → 这次保存不用再拉一遍，
                # 否则人工刚改的昵称/签名会被接口值盖回去（想重拉就点「按链接抓取」）
                _cursec = (get_profile(au) or {}).get("sec_uid") or ""
                if _hs == _cursec.strip() and not body.get("force_link"):
                    home = ""
                else:
                    home = "https://www.douyin.com/user/" + _hs
            for k in ("age", "follower", "following", "likes", "works"):
                if k in body:
                    try:
                        v = int(body.get(k) or 0)
                    except Exception:
                        v = 0
                    # 年龄不接受负数（抖音未公开时是 -1，人工手填也不该落进去）
                    fields[k] = max(0, v) if k == "age" else v
            try:
                old = get_profile(au) or {}
                prof = save_profile(au, fields)
                # 复选框：顺手把作者 key 改成昵称，把散落的同一个人作品合到一起
                renamed = None
                final = au
                if body.get("rename"):
                    tgt = (fields.get("nickname") or fields.get("dy_id") or "").strip()
                    if tgt and tgt != au:
                        renamed = rename_author(au, tgt, merge=True)
                        if renamed.get("ok"):
                            final = renamed["author"]
                            prof = get_profile(final) or prof
                # 手填/改过抖音号 → **先改身份**：key 立刻跟着这串号走（人工干预即生效），
                # 再按这串号抓一次资料。不这么做，重新抓取永远按旧 key 搜到同号的别人
                # （lbs333 → 3cho 事故：改了抖音号，下一次抓取又被冲回错误信息）。
                newdy = (fields.get("dy_id") or "").strip()
                olddy = (old.get("dy_id") or "").strip()
                enriched = False
                # 人工确认的抖音号 = 身份：key 立刻跟着它走。不依赖用户这一栏有没有改动 ——
                # 老库里 key 落后于抖音号（lbs333 vs lbs333_），保存一次就该归位。
                # 精确串比较（lbs333 vs lbs333_ 差一个尾下划线也必须迁，_norm_key 会抹平）。
                if newdy and _key_ok(newdy) and newdy.lower() != (final or "").lower():
                    rr = rekey_to_dy(final, newdy)
                    if rr.get("ok"):
                        final = rr["author"]
                        if not (renamed and renamed.get("ok")):
                            renamed = rr              # 前端据此跳到新身份的作者页
                        prof = get_profile(final) or prof
                if newdy and newdy != olddy:
                    try:
                        conn = connect()
                        conn.execute("UPDATE videos SET douyin=? WHERE author=?", (newdy, final))
                        conn.commit()
                        conn.close()
                    except Exception:
                        pass
                    # 给了主页链接就不搜号了：链接给了唯一身份，按号搜反而可能搜到别人
                    # 轻保存也不搜（不碰线上抖音接口）
                    if not home and not light:
                        try:
                            ok, how, msg = dy_fill_one(final, kw=newdy, want=newdy)
                            enriched = bool(ok)
                        except Exception as e:
                            print("[edit] 按新号抓取失败", final, e, flush=True)
                        prof = get_profile(final) or prof
                # 新抖音号（账号改过号）：旧号留在 key/dy_id 不变，资料按新号抓一份绑上来。
                # 主页抖音号显示新号，后面挂淡色徽章备注旧号（old_id → new_id）。
                if "new_id" in body:
                    nid = (fields.get("new_id") or "").strip()
                    try:
                        conn = connect()
                        conn.execute("UPDATE profiles SET new_id=? WHERE author=?",
                                     (nid, final))
                        conn.commit()
                        conn.close()
                    except Exception:
                        pass
                    oldnid = (old.get("new_id") or "").strip()
                    if nid and nid != oldnid and not home and not light:
                        try:
                            ok, how, msg = dy_fill_one(final, kw=nid, want=nid)
                            enriched = enriched or bool(ok)
                        except Exception as e:
                            print("[edit] 按新抖音号抓取失败", final, e, flush=True)
                    prof = get_profile(final) or prof
                # 人工填了主页链接 → 按链接直接抓（主页接口 0.5 秒，不碰搜索）。
                # 链接里那个人的抖音号跟当前作者不一样时，这里会返回 dy_mismatch，
                # 前端弹确认，用户点头后带 adopt_link=1 再来一次才迁身份。
                if home and light:
                    # 轻保存：只把链接里的 sec_uid 记进库（本地解析，不发任何线上请求）
                    if home_sec:
                        try:
                            conn = connect()
                            conn.execute("UPDATE profiles SET sec_uid=? WHERE author=?",
                                         (home_sec, final))
                            conn.commit()
                            conn.close()
                            prof = get_profile(final) or prof
                        except Exception:
                            pass
                elif home:
                    try:
                        lr = dy_fill_link(final, home, adopt=bool(body.get("adopt_link")),
                                          force_bg=True)
                    except Exception as e:
                        if type(e).__name__ == "RateLimited":
                            return self.send_json({"ok": False, "renamed": renamed,
                                                   "error": "主页接口被限流了，稍后再试"})
                        lr = {"ok": False, "error": str(e)[:160]}
                    if not lr.get("ok"):
                        return self.send_json({"ok": False, "renamed": renamed,
                                               "code": lr.get("code"),
                                               "link_dy": lr.get("dy_id"),
                                               "link_nick": lr.get("nickname"),
                                               "error": lr.get("error") or "按主页链接抓取失败"})
                    enriched = True
                    if lr.get("moved") and not (renamed and renamed.get("ok")):
                        renamed = {"ok": True, "author": lr["moved"], "moved": 0,
                                   "by": "link"}
                    final = lr.get("author") or final
                    prof = get_profile(final) or prof
                # 自定义备注：只人工写，自动补全永远不碰（save_profile 不含 note 列，
                # 重新抓资料/批量补全都不会冲掉它）。放在身份迁移之后，跟最终 key 走。
                if "note" in body:
                    try:
                        conn = connect()
                        conn.execute("UPDATE profiles SET note=? WHERE author=?",
                                     ((body.get("note") or "").strip(), final))
                        conn.commit()
                        conn.close()
                        prof = get_profile(final) or prof
                    except Exception:
                        pass
                # 人工查无开关（body.nf=1 打标记 / 0 取消）。打标记时顺手把
                # 待人工/待细查清掉 —— 人工已经下过结论，自动补全不再掺和。
                # 放在身份迁移之后：改名/改号/链接采纳落到哪个 key，标记就跟着谁。
                if "nf" in body:
                    try:
                        conn = connect()
                        if body.get("nf"):
                            conn.execute("UPDATE profiles SET nf=1, fail=0, fail_reason='',"
                                         " review=0, review_reason='' WHERE author=?", (final,))
                        else:
                            conn.execute("UPDATE profiles SET nf=0 WHERE author=?", (final,))
                        conn.commit()
                        conn.close()
                        prof = get_profile(final) or prof
                    except Exception:
                        pass
                return self.send_json({"ok": True, "profile": prof, "renamed": renamed,
                                       "enriched": enriched, "light": light})
            except Exception as e:
                return self.send_json({"ok": False, "error": str(e)[:160]})

        if u.path == "/api/history/clear":
            # 清空观看历史（只清 history 表：播放进度/「看到哪」一起没了，视频文件与库不受影响）
            conn = connect()
            try:
                n = conn.execute("SELECT COUNT(*) FROM history").fetchone()[0]
                conn.execute("DELETE FROM history")
                conn.commit()
            finally:
                conn.close()
            return self.send_json({"ok": True, "n": n})

        if u.path == "/api/progress":
            vid = body.get("id")
            if not vid:
                return self.send_json({"ok": False})
            if body.get("del"):
                del_progress(vid)
            else:
                save_progress(vid, body.get("pos") or 0, body.get("dur") or 0)
            return self.send_json({"ok": True})

        if u.path == "/api/dy/open":
            try:
                return self.send_json(_dy().launch())
            except Exception as e:
                return self.send_json({"ok": False, "error": str(e)[:200]})

        if u.path == "/api/dy/search":
            author = (body.get("author") or "").strip()
            kw = (body.get("kw") or "").strip()
            if not author and not kw:
                return self.send_json({"ok": False, "error": "缺少作者名", "items": []})
            if not author:
                author = kw
            try:
                return self.send_json(dy_search_one(author, kw))
            except Exception as e:
                return self.send_json({"ok": False, "error": str(e)[:200], "items": []})

        if u.path == "/api/dy/apply":
            author = (body.get("author") or "").strip()
            cand = body.get("cand") or {}
            if not author or not cand:
                return self.send_json({"ok": False, "error": "参数不全"})
            try:
                prof = dy_apply(author, cand)
                return self.send_json({"ok": True, "profile": prof,
                                       # 键是昵称时会被归位成抖音号，前端据此跟到新身份
                                       "author": (prof or {}).get("author") or author,
                                       "enriching": bool(cand.get("sec_uid"))})
            except Exception as e:
                return self.send_json({"ok": False, "error": str(e)[:200]})

        if u.path == "/api/dy/refill":
            # 作者页「重新抓取资料」：不再弹搜索框让人重挑，直接按库里的 sec_uid 重抓一遍，
            # 头像/背景图/认证/学校全部刷新（跟批量补全同一条链路）
            return self.send_json(dy_refill_api(body))

        if u.path == "/api/dy/resync":
            # 抖音直链过期（本地代理 502）：重签一条并**写回**点赞/收藏快照
            return self.send_json(dy_resync(body.get("id") or body.get("aid") or ""))

        if u.path == "/api/dy/batch":
            # delay>0 = 不马上跑，排定 N 秒后自动开跑（用户睡觉前用：等风控冷却）
            try:
                delay = float(body.get("delay") or 0)
            except Exception:
                delay = 0
            if delay > 0:
                info = schedule_batch(delay, body)
                return self.send_json({"ok": True, "scheduled": True,
                                       "at": info.get("at"), "in": info.get("in"),
                                       "left_text": info.get("left_text"),
                                       "clock": info.get("clock")})
            return self.send_json(batch_start(body))

        if u.path == "/api/dy/review/run":
            # 单独处理「待细查」：默认登录接口复核（能退搜索，结论才作数）
            return self.send_json(review_start(body))

        if u.path == "/api/dy/review/clear":
            # 人工确认过了（确实没这个人 / 以后不管），从待细查里划掉
            authors = [str(a).strip() for a in (body.get("authors") or []) if str(a).strip()]
            if not authors:
                return self.send_json({"ok": False, "error": "缺少 authors"})
            for a in authors:
                clear_review(a)
            return self.send_json({"ok": True, "cleared": len(authors)})

        if u.path == "/api/dy/schedule":
            # 查看 / 取消定时开跑（POST {cancel:true}）
            if body.get("cancel"):
                _sched_clear()
                return self.send_json({"ok": True, "canceled": True})
            return self.send_json(sched_info())

        if u.path == "/api/dy/freeze":
            # 搜索端点的风控冻结：{op:"status"} 查 / {op:"probe"} 手动探一次 /
            # {op:"clear"} 直接解冻（不探）。**没有任何后台自动任务会调这个**——
            # 解封只认用户主动点。
            return self.send_json(dy_freeze(body))

        if u.path == "/api/dy/stop":
            tid = body.get("id") or ""
            t = DY_TASK.get(tid)
            if t:
                t["stop"] = True
                return self.send_json({"ok": True})
            # 2026-12-05：同一个接口也能撤单作品下载（排队中直接出队，运行中打取消标记）
            dt = DL_TASKS.get(tid)
            if dt:
                with _dl_lock:
                    if dt.get("state") == "queued":
                        dt["state"] = "error"
                        dt["code"] = "cancel"
                        dt["error"] = "已取消"
                        dt["finished"] = time.time()
                        if tid in _DL_PENDING:
                            _DL_PENDING.remove(tid)
                        _DL_BODIES.pop(tid, None)
                    elif dt.get("state") == "running":
                        dt["cancel"] = True
                        dt["msg"] = "正在取消…"
                return self.send_json({"ok": True})
            return self.send_json({"ok": False})

        if u.path == "/api/dlcfg":
            added_root = False
            with _cfg_lock:
                cfg = load_cfg()
                old = (cfg.get("download_root") or "").strip()
                if "root" in body:
                    root = (body.get("root") or "").strip().strip('"')
                    root = os.path.expandvars(os.path.expanduser(root)) or DL_ROOT_DEFAULT
                    cfg["download_root"] = root
                else:
                    root = old
                if "quality" in body:
                    q = body.get("quality") or "max"
                    cfg["download_quality"] = q if q in DL_QUALITIES else "max"
                if "merge" in body:
                    cfg["download_merge"] = bool(body.get("merge"))
                if "del_no_confirm" in body:
                    cfg["del_no_confirm"] = bool(body.get("del_no_confirm"))
                if "hover_play" in body:
                    cfg["hover_play"] = bool(body.get("hover_play"))
                if "hover_sound" in body:
                    cfg["hover_sound"] = bool(body.get("hover_sound"))
                if "wall_hover_sound" in body:
                    cfg["wall_hover_sound"] = bool(body.get("wall_hover_sound"))
                cfg.pop("download_fix_ctime", None)
                # 归档目录是数据源里的某一行：路径改了就跟着改；scan=0 就整行摘掉
                roots = cfg.setdefault("roots", [])
                if "root" in body and old and not _same_path(old, root):
                    for r in roots:
                        if _same_path(r.get("path"), old):
                            r["path"] = root
                            r["name"] = os.path.basename(root.rstrip("\\/")) or "dyn"
                            break
                if "scan" in body:
                    has = any(_same_path(r.get("path"), root) for r in roots)
                    if body.get("scan") and root and not has:
                        roots.append({"path": root,
                                      "name": os.path.basename(root.rstrip("\\/")) or "dyn",
                                      "folder_author": "auto"})
                        added_root = True
                    elif not body.get("scan"):
                        cfg["roots"] = [r for r in roots
                                        if not _same_path(r.get("path"), root)]
                save_cfg(cfg)
            arch_touch()
            if added_root:
                threading.Thread(target=do_scan, daemon=True).start()
            return self.send_json({"ok": True, "root": root,
                                   "exists": bool(root and os.path.isdir(root)),
                                   "scan": any(_same_path(r.get("path"), root)
                                               for r in cfg.get("roots", []))})

        if u.path == "/api/move/pure":
            # 纯图批量移档：{paths:[图片绝对路径], to: 目的用户, rename?: 1}
            # 同名冲突先返回 conflicts，前端确认后带 rename:1 再发一次（加 _dup_ 短后缀）
            try:
                return self.send_json(move_pure_imgs(body.get("paths") or [],
                                                     body.get("to") or "",
                                                     bool(body.get("rename"))))
            except Exception as e:                         # noqa: BLE001
                return self.send_json({"ok": False, "error": str(e)[:200]})

        if u.path == "/api/move":
            # 批量移档：{ids:[作品id], to: 目的用户（抖音号/昵称/作者key）, rename?: 1}
            # 文件搬到 归档根\目的用户\（没有就新建），默认文件名不改；同名冲突返回
            # conflicts，前端问过用户后带 rename:1 再发一次（文件名末尾加 _dup_<6hex>）
            try:
                return self.send_json(move_videos(body.get("ids") or [],
                                                  body.get("to") or "",
                                                  bool(body.get("rename"))))
            except Exception as e:                         # noqa: BLE001
                return self.send_json({"ok": False, "error": str(e)[:200]})

        if u.path == "/api/album/reorder":
            # 已归档图文作品调整素材顺序：{id: 作品id, order: 旧下标的新排列}
            # 真改磁盘文件名（重编号 1..N）并同步 videos.album/path/name/size/mtime；
            # 合成视频重做放后台线程（返回 mix.pending=True），进度查 GET /api/album/mix?id=
            try:
                return self.send_json(reorder_album(body.get("id") or "",
                                                    body.get("order") or []))
            except Exception as e:                         # noqa: BLE001
                return self.send_json({"ok": False, "error": str(e)[:200]})

        if u.path == "/api/dy/download":
            # 启动一个下载任务：body 里的 id 可以是抖音线上作品（走详情接口+CDN），
            # 也可以是 {local:true, id: 本地库id}（把已有文件复制进归档目录）
            try:
                return self.send_json({"ok": True, "id": dl_start(body)})
            except Exception as e:
                return self.send_json({"ok": False, "error": str(e)[:200]})

        if u.path == "/api/live/start":
            # 油猴「录制直播」面板：{web_rid, room_id?, anchor?, title?, to_author?}
            try:
                return self._cors_json(200, live_start(body))
            except Exception as e:                         # noqa: BLE001
                return self._cors_json(500, {"ok": False, "error": str(e)[:200]})

        if u.path == "/api/live/stop":
            # 停止录制并归档：{id, discard?}；进度继续轮询 GET /api/live/status
            try:
                return self._cors_json(200, live_stop(body.get("id"),
                                                      bool(body.get("discard"))))
            except Exception as e:                         # noqa: BLE001
                return self._cors_json(500, {"ok": False, "error": str(e)[:200]})

        if u.path == "/api/danmaku/export":
            # 转码面板「合成弹幕版」：{id, res: orig-dm|480p-dm, settings:{opacity,area,font,scale,speed}}
            # → 后台按所选样式与目标分辨率把弹幕烧进对应版本，轮询 GET /api/danmaku/export
            try:
                return self.send_json(danmaku_export_start(body.get("id"), body.get("res"),
                                                           body.get("settings")))
            except Exception as e:                         # noqa: BLE001
                return self.send_json({"ok": False, "error": str(e)[:200]})

        if u.path == "/api/transcode":
            # 播放页转码压缩：{id, res} → 后台转码成该分辨率版本，轮询 GET /api/transcode
            try:
                return self.send_json(transcode_start(body.get("id"), body.get("res")))
            except Exception as e:                         # noqa: BLE001
                return self.send_json({"ok": False, "error": str(e)[:200]})

        if u.path == "/api/variant/del":
            # 删除某个分辨率版本：{id, res} → 文件进回收站 + 删 variants 行（原视频不动）
            try:
                return self.send_json(variant_delete(body.get("id"), body.get("res")))
            except Exception as e:                         # noqa: BLE001
                return self.send_json({"ok": False, "error": str(e)[:200]})

        if u.path == "/api/dy/import":
            # 油猴脚本接入入口（原生 douyin.com 页面 → 本服务，跨域所以带 CORS）：            #   {aweme_id} 或 {url: "https://www.douyin.com/video/7345…"}
            #   主页弹窗链接也认：…/user/MS4wLjAB…?modal_id=7345…&showTab=post
            #   可选 {quality, author, merge:{segments,music,…}}
            # 返回 {ok, id}，用 GET /api/dy/download?id= 轮询进度。
            aid = str(body.get("aweme_id") or body.get("id") or "").strip()
            us = str(body.get("url") or "")
            m = re.search(r"/(?:video|note|slides)/(\d+)", us)
            if not m:
                m = re.search(r"[?&]modal_id=(\d+)", us)
            if not aid.isdigit() and m:
                aid = m.group(1)
            if not aid.isdigit():
                return self._cors_json(400, {"ok": False,
                                             "error": "缺少 aweme_id 或可解析的作品 url"})
            payload = {"id": aid,
                       "author": (body.get("author") or "").strip(),
                       # 长按选号归档：直接投给这个已有号（不按原作品作者建档）
                       "to_author": (body.get("to_author") or "").strip(),
                       "quality": body.get("quality") or "",
                       "merge": body.get("merge") or None,
                       # 图文挑选：油猴的选择层里勾的素材序号（0 基；不传/空 = 全要）
                       "pick": body.get("pick") if isinstance(body.get("pick"), list) else None}
            try:
                return self._cors_json(200, {"ok": True, "id": dl_start(payload)})
            except Exception as e:
                return self._cors_json(500, {"ok": False, "error": str(e)[:200]})

        if u.path == "/api/order":
            # 列表拖拽排序落库：{kind: liked|fav|follow|videos, ids: [按新顺序]}
            kind = (body.get("kind") or "").strip()
            ids = [str(x) for x in (body.get("ids") or []) if str(x)]
            if kind not in ("liked", "fav", "follow", "videos"):
                return self.send_json({"ok": False, "error": "kind 不对"})
            tb = {"liked": "liked", "fav": "fav", "follow": "followed",
                  "videos": "videos"}[kind]
            col = "author" if kind == "follow" else "id"
            conn = connect()
            for i, x in enumerate(ids):
                conn.execute("UPDATE %s SET ord=? WHERE %s=?" % (tb, col), (i, x))
            conn.commit()
            conn.close()
            return self.send_json({"ok": True, "n": len(ids)})

        if u.path == "/api/order/pin":
            # 单条（或一小批）改 ord：置顶 / 置尾 / 上移 / 下移 / 移到第 N 位 / 撤销。
            # 跟 /api/order 的区别：那条是「把提交上来的这批 id 重编号 0..n-1」，
            # 只覆盖**已加载的那一屏**（作者 500 条只加载了 60 条 → 剩下 440 条全跑后面去）。
            # 这里凭空把一条挪到前后端，不依赖别的行，也不碰任何文件字段。
            kind = (body.get("kind") or "").strip()
            op = (body.get("op") or "").strip()
            if kind not in ("liked", "fav", "follow", "videos"):
                return self.send_json({"ok": False, "error": "kind 不对"})
            if op not in ("top", "bottom", "up", "down", "pos", "set"):
                return self.send_json({"ok": False, "error": "op 不对"})
            tb = {"liked": "liked", "fav": "fav", "follow": "followed",
                  "videos": "videos"}[kind]
            kc = "author" if kind == "follow" else "id"
            EV = 1000000000                # 排序里 NULL 的等价位（与 q_items 的 COALESCE 一致）
            key = str(body.get("id") or body.get("author") or "").strip()
            keys = [str(x) for x in (body.get("ids") or []) if str(x)]
            if kind == "videos":
                # 作者页只排「这个号名下」那一屏：ord 虽然存在视频行上，但比较范围必须
                # 限死，否则拿全库 MIN/MAX 置顶会把别的号的作品一起顶下去
                author = str(body.get("author") or "").strip()
                # 撤销（set）是照 ords 那张表写回，本来就不需要 author 定位
                if not author and op != "set":
                    return self.send_json({"ok": False, "error": "videos 要带 author"})
                sc, sargs = " AND author=? AND COALESCE(missing,0)=0", [author]
                tie = "mtime DESC, id ASC"
            else:
                sc, sargs = "", []
                tie = "ts DESC, %s ASC" % kc
            if not keys and key:
                keys = [key]
            if not keys and op != "set":          # set（撤销）走 ords 那张表，本来就没有 id
                return self.send_json({"ok": False, "error": "缺少 id"})
            conn = connect()
            try:
                if op == "set":
                    # 撤销：前端把「改之前的 ord」原样送回来，直接照单写回。
                    # **不按 id / author 定位**（撤销是照 map 还原，可能一次好几条），
                    # 也不做存在性检查：值是 None 表示原本没排过 → 必须写回 NULL，
                    # 否则它就不再按时间兜底，而是钉在最前/最后。
                    ords = body.get("ords")
                    if not isinstance(ords, dict) or not ords:
                        return self.send_json({"ok": False, "error": "撤销要带 ords"})
                    n = 0
                    for k, v in ords.items():
                        conn.execute("UPDATE %s SET ord=? WHERE %s=?" % (tb, kc),
                                     (None if v is None else int(v), str(k)))
                        n += 1
                    conn.commit()
                    return self.send_json({"ok": True, "n": n})

                # 先记下原 ord（撤销要用）：NULL 也要能原样还原，所以只取，不 COALESCE 后写回
                old = {}
                for k in keys:
                    r = conn.execute("SELECT ord FROM %s WHERE %s=?" % (tb, kc),
                                     (k,)).fetchone()
                    if r is not None:
                        old[k] = r[0]
                if not old:
                    return self.send_json({"ok": False, "error": "没找到这一行"})

                if op in ("top", "bottom"):
                    fn = "MIN" if op == "top" else "MAX"
                    r = conn.execute("SELECT %s(COALESCE(ord,?)) FROM %s WHERE 1%s"
                                     % (fn, tb, sc), [EV] + sargs).fetchone()
                    edge = r[0] if r and r[0] is not None else EV
                    base = (edge - len(keys)) if op == "top" else (edge + 1)
                    conn.executemany(
                        "UPDATE %s SET ord=? WHERE %s=?" % (tb, kc),
                        [(base + i, k) for i, k in enumerate(keys)])
                    conn.commit()
                    return self.send_json({"ok": True, "n": len(keys), "old": old})

                # 上移 / 下移 / 移到第 N 位：把这一屏按**当前显示顺序**取出来
                seq = conn.execute(
                    "SELECT %s AS k, COALESCE(ord,?) AS o FROM %s WHERE 1%s "
                    "ORDER BY COALESCE(ord,?) ASC, %s" % (kc, tb, sc, tie),
                    (EV,) + tuple(sargs) + (EV,)).fetchall()
                order = [str(r["k"]) for r in seq]
                if key not in order:
                    return self.send_json({"ok": False, "error": "这一条不在当前排序里"})
                i = order.index(key)
                if op == "pos":
                    j = max(0, min(int(body.get("pos") or 1) - 1, len(order) - 1))
                else:
                    j = i - 1 if op == "up" else i + 1
                    if j < 0 or j >= len(order):
                        return self.send_json({"ok": True, "noop": True})
                if i == j:
                    return self.send_json({"ok": True, "noop": True})
                # ord 没排过时全是 NULL（COALESCE 后同值），「交换」换不出先后：
                # 先把这一屏按显示顺序实打实编号 0..n-1（一条事务，作者页通常几十~几百行）。
                # 顺序不变，所以用户看不到任何跳动。
                vals = [r["o"] for r in seq]
                if vals != list(range(len(vals))):
                    conn.executemany("UPDATE %s SET ord=? WHERE %s=?" % (tb, kc),
                                     [(n, k) for n, k in enumerate(order)])
                # 目标位置 j 空出来，中间整段顺移一格（比两两交换稳，也支持跳很远）
                if i > j:
                    conn.execute("UPDATE %s SET ord=ord+1 WHERE 1%s AND ord>=? AND ord<?"
                                 % (tb, sc), list(sargs) + [j, i])
                else:
                    conn.execute("UPDATE %s SET ord=ord-1 WHERE 1%s AND ord>? AND ord<=?"
                                 % (tb, sc), list(sargs) + [i, j])
                conn.execute("UPDATE %s SET ord=? WHERE %s=?" % (tb, kc), (j, key))
                conn.commit()
                conn.execute("PRAGMA optimize")
                return self.send_json({"ok": True, "from": i, "to": j})
            finally:
                conn.close()

        if u.path == "/api/roots":
            # 没带 roots 字段 = 客户端出问题，绝不能当「清空所有数据源」处理：
            # 一旦真清空，下一次扫描会把全库标成「文件没了」再整批删掉（2026-11-17 踩过）。
            if not isinstance(body.get("roots"), list):
                return self.send_json({"ok": False, "error": "缺少 roots 列表，已忽略（没有改动配置）",
                                       "roots": load_cfg().get("roots", [])})
            cfg = load_cfg()
            roots = []
            for item in body.get("roots", []):
                pth = (item.get("path") or "").strip().strip('"')
                if not pth:
                    continue
                pth = os.path.expandvars(os.path.expanduser(pth))
                # 排除目录：前端传数组（也兼容换行分隔的字符串），去空去重
                exc = item.get("exclude") or []
                if isinstance(exc, str):
                    exc = re.split(r"[\r\n;]+", exc)
                exc = [str(x).strip().strip('"') for x in exc]
                root = {"path": pth, "name": item.get("name") or os.path.basename(pth.rstrip("\\/")),
                        "folder_author": item.get("folder_author") or "auto"}
                exc = [x for i, x in enumerate(exc) if x and x not in exc[:i]]
                if exc:
                    root["exclude"] = exc
                roots.append(root)
            with _cfg_lock:
                cfg["roots"] = roots
                save_cfg(cfg)
            arch_touch()
            threading.Thread(target=do_scan, kwargs={"force": True}, daemon=True).start()
            return self.send_json({"ok": True, "roots": roots})

        if u.path == "/api/roots/excl_check":
            # 配置页「检查」：排除规则到底命中了哪些目录（只遍历目录，不动库）
            return self.send_json(excl_check(body.get("path"), body.get("exclude")))

        if u.path == "/api/scan":
            threading.Thread(target=do_scan, kwargs={"force": bool(body.get("force"))},
                             daemon=True).start()
            return self.send_json({"ok": True})

        if u.path == "/api/prune":
            cfg = load_cfg()
            # 传完整配置行：prune 要靠 exclude 认出「被排除但文件还在」的行
            st = prune_library(roots=cfg.get("roots", []))
            return self.send_json(dict(st, ok=True))

        if u.path == "/api/reparse":
            if REPARSE["running"]:
                return self.send_json({"ok": False, "error": "正在重解析，稍等", "state": REPARSE})
            do_reparse(only_empty=bool(body.get("only_empty", True)))
            return self.send_json({"ok": True, "state": REPARSE})

        self.send_error(404)

    def static(self, name, ctype, head_only=False):
        fp = (STATIC / name).resolve()
        if not str(fp).startswith(str(STATIC.resolve())) or not fp.exists():
            self.send_error(404)
            return
        data = fp.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        if not head_only:
            try:
                self.wfile.write(data)
            except ConnectionError:
                pass


class QuietServer(ThreadingHTTPServer):
    """浏览器主动断开连接是常态（暂停/切页），别把堆栈刷满控制台"""
    daemon_threads = True
    # Windows 上 SO_REUSEADDR 允许两个进程绑同一个端口（会互相打架还不报错），必须关掉
    allow_reuse_address = False

    def handle_error(self, request, client_address):
        et = sys.exc_info()[0]
        if et in (ConnectionResetError, ConnectionAbortedError, BrokenPipeError):
            return
        super().handle_error(request, client_address)


def lan_ip():
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("223.5.5.5", 80))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except Exception:
        return "127.0.0.1"


# ---------------------------------------------------------------- 启动接管端口
def _pids_listening(port):
    """谁在 LISTEN 这个端口 → PID 集合（拿不到就空集，不抛）。"""
    pids = set()
    try:
        if os.name == "nt":
            out = subprocess.run(["netstat", "-ano", "-p", "TCP"],
                                 capture_output=True, timeout=20).stdout
            text = out.decode("mbcs", "replace")
            tail = ":%d" % port
            for line in text.splitlines():
                f = line.split()
                if (len(f) >= 5 and f[0].upper() == "TCP" and f[3].upper() == "LISTENING"
                        and f[1].endswith(tail) and f[4].isdigit()):
                    pids.add(int(f[4]))
        else:
            out = subprocess.run(
                ["sh", "-c", "ss -lptn 2>/dev/null | grep ':%d ' || "
                             "lsof -ti tcp:%d -sTCP:LISTEN 2>/dev/null" % (port, port)],
                capture_output=True, timeout=20).stdout.decode("utf-8", "replace")
            for m in re.finditer(r"pid=(\d+)", out):
                pids.add(int(m.group(1)))
            for line in out.splitlines():
                line = line.strip()
                if line.isdigit():
                    pids.add(int(line))
    except Exception:
        pass
    pids.discard(0)
    return pids


def _is_our_instance(port):
    """端口上那个服务是不是本项目的服务：看 /api/stats 的字段形状。

    只认「本项目特有」的几个键，别的 HTTP 服务（哪怕也占着这个端口）不会被误判。
    """
    try:
        with urllib.request.urlopen("http://127.0.0.1:%d/api/stats" % port, timeout=3) as r:
            d = json.loads(r.read() or b"{}")
    except Exception:
        return False
    return isinstance(d, dict) and all(k in d for k in ("total", "authors", "noauthor", "need_fill"))


def _proc_name(pid):
    """进程名（小写）。Windows 用 tasklist，其它用 ps。"""
    try:
        if os.name == "nt":
            out = subprocess.run(["tasklist", "/FI", "PID eq %d" % pid, "/FO", "CSV", "/NH"],
                                 capture_output=True, timeout=15).stdout
            first = (out.decode("mbcs", "replace").splitlines() or [""])[0]
            return first.split(",")[0].strip('"').strip().lower()
        out = subprocess.run(["ps", "-p", str(pid), "-o", "comm="],
                             capture_output=True, timeout=15).stdout
        return out.decode("utf-8", "replace").strip().lower()
    except Exception:
        return ""


def take_over_port(port):
    """启动前把占着端口的「旧实例」关掉 —— 不用再手动杀进程。

    判据（两条都要满足，宁可起不来也不误杀）：
      ① 该端口回 /api/stats，字段是本项目形状（total/authors/need/missing）
      ② 占用进程是 python / pythonw
    只杀 python 本体，**不带 /T**：dyfetch 拉起来的 dy-chrome 是它的子进程，
    留着还能复用（登录态在用户数据目录里，重启也不用重新登）。
    设 DY_NO_KILL=1 可完全跳过这一步。
    """
    if os.environ.get("DY_NO_KILL") == "1":
        return []
    if not _is_our_instance(port):
        return []
    me = os.getpid()
    killed = []
    for pid in sorted(_pids_listening(port)):
        if pid == me or pid <= 4:
            continue
        name = _proc_name(pid)
        if not name.startswith("python"):
            print("  [提示] 端口 %d 被 %s（PID %d）占着，不是 Python 进程，不敢动它"
                  % (port, name or "未知程序", pid), flush=True)
            continue
        try:
            if os.name == "nt":
                subprocess.run(["taskkill", "/PID", str(pid), "/F"],
                               capture_output=True, timeout=20)
            else:
                os.kill(pid, 15)
            killed.append(pid)
            print("  已关闭旧实例 PID %d（%s）" % (pid, name), flush=True)
        except Exception as e:
            print("  [警告] 关闭旧实例 PID %d 失败：%s" % (pid, e), flush=True)
    # 等端口真正松开，最多 6 秒
    for _ in range(30):
        if port not in _pids_listening(port):
            break
        time.sleep(0.2)
    return killed


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=None)
    ap.add_argument("--host", default=None)
    ap.add_argument("--rescan", action="store_true")
    ap.add_argument("--no-scan", action="store_true")
    args = ap.parse_args()

    cfg = load_cfg()
    port = args.port or int(cfg.get("port", 8765))
    host = args.host or cfg.get("host", "127.0.0.1")

    # 一个端口只留一个实例：启动就把旧的那份关掉，不用再手动杀进程
    take_over_port(port)

    init_db()
    # ⚠️ 启动维护（快照 / alt_ids / 关联 / 统计 / 纯图索引 / 扫描）**一律放后台**：
    # 以前它们在监听之前同步跑，冷盘上要 7~10 秒 —— 用户开页面正好撞上这窗口，
    # 浏览器拿到的是「连接被拒绝」，看着就是「启动后第一次必超时」
    # （2026-11-19 用户报 /api/authors?st=fail 第一次超时）。
    # 监听一定要最先就绪；这些活都是可重入的维护，晚几秒做完不影响读。

    try:
        if sys.stdout.isatty():
            # 控制台里跟随当前代码页（bat 里是 936），仅放宽编码错误，避免 GBK 编不出来时崩
            sys.stdout.reconfigure(errors="replace")
            sys.stderr.reconfigure(errors="replace")
        else:
            # 输出被重定向到文件/管道时统一写 UTF-8，方便查看
            sys.stdout.reconfigure(encoding="utf-8", errors="replace")
            sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

    def _boot_jobs():
        """开机维护，串行跑在后台：谁慢打谁的时间，别让用户等。"""
        t0 = time.time()

        def _warm_pure():
            # 作者列表每次都要它（作者里「纯图」那一档）。索引有落盘，正常是毫秒级；
            # 只有头一回没落盘时才会走一遍盘（30 秒级），也绝不挡请求。
            _pure_dir_index()
            _pure_only_authors()

        steps = (("快照", snapshot_db), ("alt_ids", refresh_alt_ids),
                 ("同人关联", rebuild_person_links),
                 ("索引统计", lambda: analyze_db("启动")), ("纯图索引", _warm_pure))
        for name, fn in steps:
            t = time.time()
            try:
                fn()
            except Exception as e:                             # noqa: BLE001
                print("[boot] %s 跳过：%s" % (name, e), flush=True)
            cost = time.time() - t
            if cost >= 0.2:
                print("[boot] %s %.1fs" % (name, cost), flush=True)
        if not args.no_scan:
            do_scan(force=args.rescan)
        # 扫完之后目录可能有增删：后台重算一次纯图索引并落盘（给下次冷启动用）。
        # 等一会儿再走，别跟刚结束的扫描抢那点盘带宽。
        time.sleep(20)
        _pure_idx_refresh()
        _PURE_ONLY["ts"] = 0.0        # 让下一次请求按新索引重算纯图号清单（0.3 秒）
        _PURE_CACHE["ts"] = 0.0
        print("[boot] 启动维护完成，共 %.1fs" % (time.time() - t0), flush=True)

    # 上次排定的「定时开跑」要接回来（睡觉前挂的批量补全，服务重启也不该丢）
    _sched_resume()

    try:
        srv = QuietServer((host, port), Handler)
    except OSError:
        # 端口起不来：多半是本机已经开过一份服务
        ok = False
        try:
            import urllib.request as _uq
            _uq.urlopen(f"http://127.0.0.1:{port}/api/stats", timeout=2)
            ok = True
        except Exception:
            pass
        if ok:
            print(f"  端口 {port} 上已有本地抖音库在跑，直接打开页面…", flush=True)
            import webbrowser
            webbrowser.open(f"http://127.0.0.1:{port}/")
            sys.exit(0)
        print(f"  [错误] 端口 {port} 被其它程序占用，无法启动。", flush=True)
        print('  可打开 config.json 把 "port" 改成别的数字（比如 8766）再试。', flush=True)
        sys.exit(2)
    srv.daemon_threads = True
    print("=" * 56, flush=True)
    print("  本地抖音 · 视频库", flush=True)
    print(f"  本机   http://127.0.0.1:{port}", flush=True)
    print(f"  手机   http://{lan_ip()}:{port}", flush=True)
    print("  config.json 里可增减目录，支持软链接 / junction", flush=True)
    print("=" * 56, flush=True)
    # 端口已经就绪，再把开机维护丢到后台（顺序反了就等于让用户等维护）
    threading.Thread(target=_boot_jobs, daemon=True).start()
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\nbye", flush=True)


if __name__ == "__main__":
    main()