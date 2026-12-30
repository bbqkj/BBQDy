# -*- coding: utf-8 -*-
"""抖音接口层。

分工：
  - `app.py` 管调度、数据库、HTTP 服务（它是脑子）
  - 这个文件管「怎么跟抖音打交道」（它是手脚）

三条通道，各走各的：
  1. 联想 sug      —— 游客态纯 HTTP，不要 cookie、不要签名，用来把抖音号换 sec_uid
  2. 主页 profile  —— 纯 HTTP + 登录 cookie（cookie 从 Chrome 库里解密，不用开浏览器）
  3. 详情 / 作品列表 —— 必须签名，借浏览器页面里的 XHR 发（页面自带 a_bogus 钩子）

风控只有一条铁律：撞到限频 → 抛 RateLimited，调用方整批停 + 冻结端点 1 小时。
冻结期内这里一个请求都不会发。
"""
import base64
import ctypes
import ctypes.wintypes as wt
import hashlib
import json
import os
import random
import re
import shutil
import socket
import sqlite3
import struct
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

ROOT = os.path.dirname(os.path.abspath(__file__))
DATA = os.path.join(ROOT, "data")
AVA_DIR = os.path.join(DATA, "dyava")
IMG_DIR = os.path.join(DATA, "dyimg")
BG_DIR = os.path.join(DATA, "dybg")
CHROME_DIR = os.path.join(DATA, "dy-chrome")
_FREEZE_PATH = os.path.join(DATA, "search_freeze.json")

for _d in (AVA_DIR, IMG_DIR, BG_DIR):
    try:
        os.makedirs(_d, exist_ok=True)
    except OSError:
        pass

# 2026-11-15 实测：Chrome/126 的 UA 被抖音网关拉黑 —— 同一 URL、同一参数、
# 只换 UA 版本号，126 返回 HTTP 200 + **0 字节空包**，124/128/131 都返回 12.5KB 正常 JSON。
# 项目原来写死 126，导致所有 sug 请求被静默丢弃（表现为「联想接口空响应」），
# 批量补全因此几乎全失败。切到 131，并把 _SUG_Q 的 browser_version 同步。
UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")

# 撞限频后冻结多久。用户定档：1 小时。不许改。
FREEZE_HOURS = 1.0

CHROME_PORTS = (9222,)


class RateLimited(Exception):
    """撞到抖音限频。上层据此整批停手并冻结端点，绝不能当成「这个人补不到」。"""

    def __init__(self, msg="", wait=0):
        Exception.__init__(self, msg or "抖音限频")
        self.wait = wait


# ------------------------------------------------------------------ 冻结
_fz_lock = threading.Lock()


def freeze_load():
    try:
        with open(_FREEZE_PATH, "r", encoding="utf-8") as f:
            d = json.load(f)
        return d if isinstance(d, dict) else {}
    except Exception:
        return {}


def _freeze_save(d):
    try:
        tmp = _FREEZE_PATH + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(d, f, ensure_ascii=False)
        os.replace(tmp, _FREEZE_PATH)
    except Exception:
        pass


def freeze_set(hours=FREEZE_HOURS, reason=""):
    """冻结搜索端点。hours 是时长（小时）。"""
    with _fz_lock:
        d = freeze_load()
        now = time.time()
        d["since"] = now
        d["until"] = now + float(hours) * 3600.0
        d["reason"] = (reason or d.get("reason") or "触碰限频")[:160]
        d["hits"] = int(d.get("hits") or 0) + 1
        _freeze_save(d)
        return d


def freeze_clear():
    with _fz_lock:
        d = {"since": 0, "until": 0, "reason": "",
             "hits": int(freeze_load().get("hits") or 0)}
        _freeze_save(d)
        return d


def freeze_left():
    """→ (剩余秒数, 冻结信息)"""
    d = freeze_load()
    left = float(d.get("until") or 0) - time.time()
    return (max(0.0, left), d)


def _frozen():
    return freeze_left()[0] > 0


# ------------------------------------------------------------------ Chrome cookie
_crypt32 = ctypes.WinDLL("crypt32", use_last_error=True)
_kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
_bcrypt = ctypes.WinDLL("bcrypt", use_last_error=True)


class _BLOB(ctypes.Structure):
    _fields_ = [("cbData", wt.DWORD), ("pbData", ctypes.POINTER(ctypes.c_char))]


def _dpapi(data):
    buf = ctypes.create_string_buffer(data, len(data))
    din = _BLOB(len(data), ctypes.cast(buf, ctypes.POINTER(ctypes.c_char)))
    dout = _BLOB()
    if not _crypt32.CryptUnprotectData(ctypes.byref(din), None, None, None, None,
                                       0, ctypes.byref(dout)):
        raise OSError("CryptUnprotectData 失败")
    try:
        return ctypes.string_at(dout.pbData, dout.cbData)
    finally:
        _kernel32.LocalFree(dout.pbData)


class _AUTHINFO(ctypes.Structure):
    _fields_ = [
        ("cbSize", wt.ULONG), ("dwInfoVersion", wt.ULONG),
        ("pbNonce", ctypes.c_void_p), ("cbNonce", wt.ULONG),
        ("pbAuthData", ctypes.c_void_p), ("cbAuthData", wt.ULONG),
        ("pbTag", ctypes.c_void_p), ("cbTag", wt.ULONG),
        ("pbMacContext", ctypes.c_void_p), ("cbMacContext", wt.ULONG),
        ("cbAAD", wt.ULONG), ("cbData", ctypes.c_ulonglong), ("dwFlags", wt.ULONG),
    ]


def _nt(st, what):
    if st != 0:
        raise OSError("BCrypt %s status=0x%08x" % (what, st & 0xFFFFFFFF))


def _aes_gcm(key, blob):
    """blob = nonce(12) + 密文 + tag(16)，AES-256-GCM 解密（走系统 bcrypt）。"""
    nonce, ct, tag = blob[:12], blob[12:-16], blob[-16:]
    alg = ctypes.c_void_p()
    _nt(_bcrypt.BCryptOpenAlgorithmProvider(ctypes.byref(alg), "AES", None, 0), "Open")
    try:
        mode = ctypes.create_string_buffer("ChainingModeGCM".encode("utf-16-le"))
        _nt(_bcrypt.BCryptSetProperty(alg, "ChainingMode",
                                      ctypes.cast(mode, ctypes.c_void_p),
                                      len(mode), 0), "Mode")
        objlen, got = wt.ULONG(0), wt.ULONG(0)
        _nt(_bcrypt.BCryptGetProperty(alg, "ObjectLength", ctypes.byref(objlen), 4,
                                      ctypes.byref(got), 0), "ObjLen")
        kb = ctypes.create_string_buffer(key, len(key))
        hk = ctypes.c_void_p()
        _nt(_bcrypt.BCryptGenerateSymmetricKey(alg, ctypes.byref(hk), None, 0,
                                               kb, len(key), 0), "GenKey")
        try:
            pn = ctypes.create_string_buffer(nonce, len(nonce))
            pt = ctypes.create_string_buffer(tag, len(tag))
            mac = ctypes.create_string_buffer(objlen.value)
            info = _AUTHINFO()
            info.cbSize = ctypes.sizeof(_AUTHINFO)
            info.dwInfoVersion = 1
            info.pbNonce = ctypes.cast(pn, ctypes.c_void_p)
            info.cbNonce = len(nonce)
            info.pbTag = ctypes.cast(pt, ctypes.c_void_p)
            info.cbTag = len(tag)
            info.pbMacContext = ctypes.cast(mac, ctypes.c_void_p)
            info.cbMacContext = objlen.value
            info.cbData = len(ct)
            ib = ctypes.create_string_buffer(ct, len(ct)) if ct else None
            ob = ctypes.create_string_buffer(len(ct) + 16) if ct else None
            ol = wt.ULONG(0)
            _nt(_bcrypt.BCryptDecrypt(
                hk, ctypes.cast(ib, ctypes.c_void_p) if ib else None, len(ct),
                ctypes.byref(info), None, 0,
                ctypes.cast(ob, ctypes.c_void_p) if ob else None,
                len(ct), ctypes.byref(ol), 0), "Decrypt")
            return ctypes.string_at(ob, ol.value) if ob else b""
        finally:
            _bcrypt.BCryptDestroyKey(hk)
    finally:
        _bcrypt.BCryptCloseAlgorithmProvider(alg, 0)


_CK_CACHE = {"t": 0.0, "d": {}}
_CK_LOCK = threading.Lock()


def _cookies_via_cdp():
    """浏览器开着的时候，Cookies 库是被独占锁住的（连复制都不行），
    这时直接问调试端口要明文 cookie。"""
    try:
        ws = _WS(_page_ws(need_page=False), timeout=12)
        try:
            r = ws.call("Storage.getCookies", {})
        finally:
            ws.close()
    except Exception:
        return {}
    out = {}
    for c in (r.get("cookies") or []):
        if "douyin" in (c.get("domain") or ""):
            name, val = c.get("name") or "", c.get("value") or ""
            if name and val:
                out[name] = val
    return out


def _cookies_from_file():
    """浏览器没开时，直接从 Chrome 的 Cookies 库解（DPAPI + AES-GCM）。"""
    out = {}
    try:
        with open(os.path.join(CHROME_DIR, "Local State"), "r",
                  encoding="utf-8") as f:
            ek = (json.load(f).get("os_crypt") or {}).get("encrypted_key") or ""
        raw = base64.b64decode(ek)
        key = _dpapi(raw[5:]) if raw[:5] == b"DPAPI" else b""
        ck_path = ""
        for rel in ("Default/Network/Cookies", "Default/Cookies"):
            p = os.path.join(CHROME_DIR, *rel.split("/"))
            if os.path.exists(p):
                ck_path = p
                break
        if not key or not ck_path:
            return out
        tmp = os.path.join(tempfile.gettempdir(), "dyck_%d.db" % os.getpid())
        shutil.copy2(ck_path, tmp)
        try:
            conn = sqlite3.connect(tmp)
            try:
                rows = conn.execute(
                    "SELECT host_key,name,encrypted_value,value FROM cookies "
                    "WHERE host_key LIKE '%douyin%'").fetchall()
            finally:
                conn.close()
        finally:
            try:
                os.remove(tmp)
            except OSError:
                pass
        for host, name, enc, plain in rows:
            val = plain or ""
            if not val and enc:
                try:
                    if enc[:3] in (b"v10", b"v11"):
                        b = _aes_gcm(key, enc[3:])
                        # Chrome 130+ 在明文前塞了 32 字节 sha256(host_key)
                        if len(b) > 32 and b[:32] == hashlib.sha256(
                                host.encode("utf-8")).digest():
                            b = b[32:]
                        val = b.decode("utf-8", "ignore")
                    elif enc[:3] == b"v20":
                        continue
                    else:
                        val = _dpapi(enc).decode("utf-8", "ignore")
                except Exception:
                    continue
            if val:
                out[name] = val
    except Exception:
        return {}
    return out


def cookies(force=False):
    """抖音登录 cookie。60 秒缓存。

    先问浏览器（开着的时候文件是被锁的），再退回读库（没开的时候）。
    两条都拿不到就返回空 —— 剩下的走游客态，联想通道照样能用。
    """
    with _CK_LOCK:
        if not force and _CK_CACHE["d"] and time.time() - _CK_CACHE["t"] < 60:
            return dict(_CK_CACHE["d"])
        out = _cookies_via_cdp() or _cookies_from_file()
        _CK_CACHE["t"] = time.time()
        _CK_CACHE["d"] = out
        return dict(out)


def cookie_header(force=False):
    return "; ".join("%s=%s" % (k, v) for k, v in cookies(force).items())


def logged_in():
    ck = cookies()
    return bool(ck.get("sessionid") or ck.get("sessionid_ss") or ck.get("sid_tt"))


# ------------------------------------------------------------------ 极简 WebSocket（CDP 用）
class _WS(object):
    def __init__(self, url, timeout=30):
        rest = url[5:]
        hostport, _, path = rest.partition("/")
        host, _, port = hostport.partition(":")
        self.sock = socket.create_connection((host, int(port or 80)), timeout=timeout)
        self.sock.settimeout(timeout)
        k = base64.b64encode(os.urandom(16)).decode()
        self.sock.sendall(("GET /%s HTTP/1.1\r\nHost: %s\r\nUpgrade: websocket\r\n"
                           "Connection: Upgrade\r\nSec-WebSocket-Key: %s\r\n"
                           "Sec-WebSocket-Version: 13\r\n\r\n"
                           % (path, hostport, k)).encode())
        buf = b""
        while b"\r\n\r\n" not in buf:
            c = self.sock.recv(4096)
            if not c:
                raise IOError("CDP 握手被断开")
            buf += c
        head, _, self.buf = buf.partition(b"\r\n\r\n")
        if b"101" not in head.split(b"\r\n")[0]:
            raise IOError("CDP 握手失败（浏览器可能没开调试端口）")
        self._id = 0

    def _send(self, payload, opcode=0x1):
        b = bytearray([0x80 | opcode])
        n = len(payload)
        if n < 126:
            b.append(0x80 | n)
        elif n < 65536:
            b.append(0x80 | 126)
            b += struct.pack(">H", n)
        else:
            b.append(0x80 | 127)
            b += struct.pack(">Q", n)
        m = os.urandom(4)
        b += m
        b += bytes(x ^ m[i % 4] for i, x in enumerate(payload))
        self.sock.sendall(bytes(b))

    def _exact(self, n):
        while len(self.buf) < n:
            c = self.sock.recv(65536)
            if not c:
                raise IOError("CDP 连接已关闭")
            self.buf += c
        out, self.buf = self.buf[:n], self.buf[n:]
        return out

    def recv(self):
        while True:
            h = self._exact(2)
            op = h[0] & 0x0F
            n = h[1] & 0x7F
            if n == 126:
                n = struct.unpack(">H", self._exact(2))[0]
            elif n == 127:
                n = struct.unpack(">Q", self._exact(8))[0]
            mask = self._exact(4) if (h[1] & 0x80) else b""
            data = self._exact(n) if n else b""
            if mask:
                data = bytes(x ^ mask[i % 4] for i, x in enumerate(data))
            if op == 0x9:
                self._send(data, 0xA)
                continue
            if op == 0xA:
                continue
            if op == 0x8:
                raise IOError("CDP 对端关闭")
            return data

    def call(self, method, params=None):
        self._id += 1
        mid = self._id
        self._send(json.dumps({"id": mid, "method": method,
                               "params": params or {}}).encode())
        for _ in range(200):
            msg = json.loads(self.recv().decode("utf-8", "ignore"))
            if msg.get("id") == mid:
                if "error" in msg:
                    raise RuntimeError("%s: %s" % (method, msg["error"]))
                return msg.get("result") or {}
        raise IOError("CDP 没有响应 %s" % method)

    def close(self):
        try:
            self._send(b"", 0x8)
        except Exception:
            pass
        try:
            self.sock.close()
        except Exception:
            pass


def _http_json(url, timeout=8):
    with urllib.request.urlopen(url, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8", "ignore"))


def _cdp_port():
    for p in CHROME_PORTS:
        try:
            _http_json("http://127.0.0.1:%d/json/version" % p, timeout=2)
            return p
        except Exception:
            continue
    return 0


def port_alive(port=None):
    return bool(_cdp_port()) if port is None else _cdp_port() == port


def http_json(url, timeout=8):
    return _http_json(url, timeout)


def pages():
    p = _cdp_port()
    if not p:
        return []
    try:
        return [t for t in _http_json("http://127.0.0.1:%d/json/list" % p)
                if t.get("type") == "page"]
    except Exception:
        return []


def find_chrome():
    cands = [
        os.path.join(os.environ.get("ProgramFiles", r"C:\Program Files"),
                     r"Google\Chrome\Application\chrome.exe"),
        os.path.join(os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)"),
                     r"Google\Chrome\Application\chrome.exe"),
        os.path.join(os.environ.get("LOCALAPPDATA", ""),
                     r"Google\Chrome\Application\chrome.exe"),
        os.path.join(os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)"),
                     r"Microsoft\Edge\Application\msedge.exe"),
    ]
    for c in cands:
        if os.path.exists(c):
            return c
    return ""


def launch():
    """起一个带调试端口的独立 Chrome（项目自己的用户目录，登录态在里面）。"""
    if _cdp_port():
        return {"ok": True, "note": "浏览器已经在跑", "port": _cdp_port()}
    exe = find_chrome()
    if not exe:
        return {"ok": False, "error": "没找到 Chrome / Edge"}
    import subprocess
    cmd = [exe,
           "--remote-debugging-port=%d" % CHROME_PORTS[0],
           "--user-data-dir=" + CHROME_DIR,
           "--no-first-run", "--no-default-browser-check",
           "--no-proxy-server", "--proxy-bypass-list=*",
           "--disable-popup-blocking",
           # 窗口被挡住/最小化时别节流渲染：UI 审计（背景图层、播放器）靠 rAF 和 <video>
           "--disable-backgrounding-occluded-windows",
           "--disable-renderer-backgrounding",
           "https://www.douyin.com/"]
    try:
        subprocess.Popen(cmd, close_fds=True,
                         creationflags=getattr(subprocess, "DETACHED_PROCESS", 0))
    except Exception as e:
        return {"ok": False, "error": str(e)[:160]}
    for _ in range(30):
        time.sleep(0.5)
        if _cdp_port():
            return {"ok": True, "port": _cdp_port()}
    return {"ok": False, "error": "浏览器起来了但调试端口没响应"}


def _douyin_page():
    """找一个已加载抖音的标签页；优先用户主页。"""
    best = None
    for t in pages():
        u = t.get("url") or ""
        if "douyin.com" in u:
            if "/user/" in u:
                return t
            best = best or t
    return best


def _page_ws(need_page=True):
    """拿一个能跑签名的页面连接。

    浏览器完全没开时**自己开**（原版就是这样：点作品列表/清晰度不需要先去点
    「打开浏览器」）；开了但没有抖音标签页就导航一个过去。
    """
    t = _douyin_page()
    if not t:
        if not _cdp_port():
            r = launch()
            if not r.get("ok"):
                raise IOError("浏览器起不来：%s" % (r.get("error") or "未知原因"))
        if need_page:
            t = _ensure_douyin_page()
        else:
            ps = pages()
            t = ps[0] if ps else None
    if not t:
        raise IOError("浏览器没开或没有可用标签页（先点「打开浏览器」）")
    return t["webSocketDebuggerUrl"]


_page_lock = threading.Lock()
_page_ready = {"t": 0.0}


def _wait_page_ready(ws_url, timeout=25):
    """等页面真正加载完（readyState=complete）：签名脚本是随页面加载注入的，
    没注入时 XHR 出来就是空的。"""
    t0 = time.time()
    while time.time() - t0 < timeout:
        try:
            ws = _WS(ws_url, timeout=8)
            try:
                r = ws.call("Runtime.evaluate", {
                    "expression": "document.readyState",
                    "returnByValue": True})
            finally:
                ws.close()
            if (r.get("result") or {}).get("value") == "complete":
                return True
        except Exception:
            pass
        time.sleep(0.6)
    return False


def _new_tab(url="https://www.douyin.com/"):
    """新建一个标签页（CDP 的 /json/new 要 PUT）。

    这里必须是**新建**，不能拿现有标签页导航过去 —— 用户可能正开着本地库的页面，
    一导航就把人家的页面顶掉了（2026-11-14 点「抖音作品」页面整页跳到抖音首页）。
    """
    p = _cdp_port()
    if not p:
        return None
    try:
        req = urllib.request.Request(
            "http://127.0.0.1:%d/json/new?%s" % (p, urllib.parse.quote(url, safe="")),
            method="PUT")
        with urllib.request.urlopen(req, timeout=12) as r:
            return json.loads(r.read().decode("utf-8", "ignore"))
    except Exception:
        return None


def _ensure_douyin_page():
    """浏览器开着但没有抖音标签页 → 新开一个。

    签名脚本随页面加载才注入，所以新开完得等几秒；这里缓存 30 秒，
    免得每次请求都重新开。
    """
    with _page_lock:
        t = _douyin_page()
        if t:
            return t
        # 刚开过、页面还在加载：别急着重复开（8 秒内只开一次）
        if time.time() - _page_ready["t"] < 8:
            return None
        if not _new_tab():
            return None
        _page_ready["t"] = time.time()
        for _ in range(30):
            time.sleep(0.5)
            t = _douyin_page()
            if t and "douyin.com" in (t.get("url") or ""):
                _wait_page_ready(t["webSocketDebuggerUrl"])
                time.sleep(1.5)          # 再给签名脚本一点时间
                return _douyin_page() or t
        return _douyin_page()


def cdp_xhr(url, timeout=25):
    """在页面上下文里发 GET，借页面的签名钩子过 a_bogus 校验。"""
    js = ("(() => new Promise((res) => {"
          "  const x = new XMLHttpRequest();"
          "  x.open('GET', %s, true);"
          "  x.withCredentials = true;"
          "  x.onload = () => res(x.responseText);"
          "  x.onerror = () => res('');"
          "  x.ontimeout = () => res('');"
          "  x.timeout = %d;"
          "  x.send();"
          "}))()" % (json.dumps(url), int(timeout * 1000)))
    ws = _WS(_page_ws(), timeout=timeout + 15)
    try:
        r = ws.call("Runtime.evaluate", {
            "expression": js, "awaitPromise": True,
            "returnByValue": True, "timeout": (timeout + 10) * 1000})
    finally:
        ws.close()
    if r.get("exceptionDetails"):
        raise IOError("页面执行失败")
    return (r.get("result") or {}).get("value") or ""


# ------------------------------------------------------------------ 请求
def _params(extra=None):
    p = {
        "device_platform": "webapp", "aid": "6383", "channel": "channel_pc_web",
        "version_code": "170400", "version_name": "17.4.0",
        "cookie_enabled": "true", "screen_width": "1920", "screen_height": "1080",
        "browser_language": "zh-CN", "browser_platform": "Win32",
        "browser_name": "Chrome", "browser_version": "126.0.0.0",
        "os_name": "Windows", "os_version": "10", "platform": "PC",
    }
    if extra:
        p.update({k: v for k, v in extra.items() if v is not None})
    return p


def _build(path, extra):
    return ("https://www.douyin.com" + path + "?"
            + urllib.parse.urlencode(_params(extra)))


def http_get(path, extra=None, timeout=20, with_cookie=True):
    """纯 HTTP。成功返回 dict，空响应返回 {}，HTTP 错误往上抛。"""
    url = _build(path, extra)
    hdr = {"User-Agent": UA, "Referer": "https://www.douyin.com/",
           "Accept": "application/json, text/plain, */*"}
    if with_cookie:
        ck = cookie_header()
        if ck:
            hdr["Cookie"] = ck
    with urllib.request.urlopen(
            urllib.request.Request(url, headers=hdr), timeout=timeout) as r:
        raw = r.read()
    if not raw:
        return {}
    try:
        return json.loads(raw)
    except Exception:
        return {}


def api_get(path, extra=None, need_sign=False, timeout=25):
    """统一取数：需要签名、或纯 HTTP 拿不到时，改走浏览器页面里的 XHR。"""
    try:
        d = http_get(path, extra, timeout=timeout)
        if d and d.get("status_code") in (0, None):
            return d
        if d and not need_sign:
            return d
    except urllib.error.HTTPError as e:
        if e.code not in (403, 401, 405):
            raise
    raw = ""
    # 页面刚打开时签名脚本还没注入，XHR 会拿到空响应。这不是限流，
    # 空等几秒重试几次就好 —— 绝不能把它当 2484 去冻结端点。
    for _ in range(3):
        raw = cdp_xhr(_build(path, extra), timeout=timeout)
        if raw:
            break
        time.sleep(2.0)
    if not raw:
        raise IOError("接口空响应（浏览器页面还没准备好，等几秒再点一次）")
    try:
        d = json.loads(raw)
    except Exception:
        raise IOError("接口返回的不是 JSON")
    if d.get("status_code") == 2484:
        raise RateLimited("抖音限流 2484")
    return d


# ------------------------------------------------------------------ 整形
def _num(v, default=0):
    try:
        return int(v)
    except Exception:
        return default


def _first_url(obj):
    if not isinstance(obj, dict):
        return ""
    for u in (obj.get("url_list") or []):
        if isinstance(u, str) and u.startswith("http"):
            return u
    return ""


def _music_url(mus):
    """背景音乐的可下载地址。**play_url 空不代表没音乐**。

    抖音曲库里的版权曲目（很多图文作品用的就是这种，`author` 是歌手而不是作者本人）
    详情接口的 `play_url.url_list` 是**空数组**，直接拿就是哑巴；但同一份返回里
    `extra.original_song_url`（完整原曲）和 `strong_beat_url`（重拍版）是可下的。
    按 play_url → extra.original_song_url → strong_beat_url 兜底，都空才算真没有。
    """
    mus = mus if isinstance(mus, dict) else {}
    u = _first_url(mus.get("play_url"))
    if u:
        return u
    ex = mus.get("extra")
    if isinstance(ex, str) and ex.strip().startswith("{"):
        try:
            u = (json.loads(ex) or {}).get("original_song_url") or ""
        except Exception:                                  # noqa: BLE001
            u = ""
        if isinstance(u, str) and u.startswith("http"):
            return u
    return _first_url(mus.get("strong_beat_url"))


def _first_url_any(obj):
    """url_list 可能直接挂在 dict 上、也可能放在 list 里（cover_url 就是 list）。"""
    if isinstance(obj, dict):
        return _first_url(obj)
    if isinstance(obj, list):
        for x in obj:
            u = _first_url(x)
            if u:
                return u
    return ""


def _cover_of(u):
    """主页背景图：优先 profile_cover_list[0].cover_url（用户自己设的那张），
    其次 user.cover_url（list）。接口白给的图，不用再爬作者页 HTML。"""
    ch = u.get("cover_and_head_image_info") or {}
    for it in (ch.get("profile_cover_list") or []):
        if isinstance(it, dict):
            got = _first_url(it.get("cover_url"))
            if got:
                return got
    return _first_url_any(u.get("cover_url"))


def _clean_ip(v):
    s = (v or "").strip()
    for p in ("IP属地：", "IP属地:", "ip属地：", "ip属地:"):
        if s.startswith(p):
            s = s[len(p):].strip()
    return s


def _gender(v):
    """抖音接口 gender：1 男 / 2 女 / 0 未设置。

    🔴 库里的标准写法是 **male / female**（前端下拉框 option、`.ah-badge.female/.male`
    样式、作者列表 gd 筛选全按这个来）。这里以前返回中文「男/女」，导致新抓的资料
    在编辑弹窗里显示「未知」、作者页也不出 ♀/♂ 徽标（2026-11-19 Liiuuu_）。
    中文的旧数据已经用 `_tools/fix_gender_case.py` 迁到英文，别再改回中文。
    """
    s = str(v).strip().lower()
    if s in ("1", "male", "m", "男"):
        return "male"
    if s in ("2", "female", "f", "女"):
        return "female"
    return ""


def user_to_profile(u):
    """接口的 user 对象 → 库里的资料结构（_save_full 直接吃）。"""
    if not isinstance(u, dict):
        return {}
    city = (u.get("city") or "").strip()
    prov = (u.get("province") or "").strip()
    # 私密账号：user.secret=1，special_state_info.title="私密账号"/special_state=4，
    # 对外显示「作品 0」是**正常**的（关注后才可见），不能当成「资料抓成别人了」。
    # 2026-11-19 用户报 110577515.：接口 0 作品但库里有 9 个视频，一度被当成错号。
    ss = u.get("special_state_info") or {}
    secret = 1 if (u.get("secret")
                   or (isinstance(ss, dict) and ss.get("special_state") == 4)) else 0
    loc = (prov + "·" + city) if (prov and city and prov != city) else (city or prov)
    return {
        "sec_uid": (u.get("sec_uid") or "").strip(),
        "uid": str(u.get("uid") or "").strip(),
        "dy_id": (u.get("unique_id") or "").strip(),
        "short_id": str(u.get("short_id") or "").strip(),
        "nickname": (u.get("nickname") or "").strip(),
        "signature": (u.get("signature") or "").strip(),
        "avatar": (_first_url(u.get("avatar_larger")) or _first_url(u.get("avatar_thumb"))
                   or _first_url(u.get("avatar_medium"))),
        # 背景图：cover_url 是 list（不是 dict），必须用 _cover_of 取，否则永远空 → 不下载背景图
        "cover": _cover_of(u),
        "ip_loc": _clean_ip(u.get("ip_location")),
        "works": _num(u.get("aweme_count")),
        "follower": _num(u.get("follower_count")),
        "following": _num(u.get("following_count")),
        "likes": _num(u.get("total_favorited")),
        "gender": _gender(u.get("gender")),
        "city": loc,
        # user_age 未公开时抖音返回 -1（不是 0），原样入库会变成前端「-1 岁」。
        # 年龄只有「真填了」才展示，负数和 0 一律当没有。
        "age": max(0, _num(u.get("user_age"))),
        "live": (1 if (u.get("room_id") or u.get("live_status")) else 0),
        # 私密账号（0 作品属正常，前端要挂「私密账号」标签，补全/排查都要跳过）
        "secret": secret,
        "verify": (u.get("custom_verify") or u.get("enterprise_verify_reason") or "").strip(),
        "school": ((u.get("school_name") or "") or "").strip(),
        "follow_status": _num(u.get("follow_status")),
        "favoriting": _num(u.get("favoriting_count")),
        "mix_count": _num(u.get("mix_count")),
    }


# ------------------------------------------------------------------ 联想接口
# 「打字即出结果」的高频接口：不要 cookie、不要签名，也不跟搜索共用配额。
# 返回里 extra_info.rich_sug_sec_uid 就是我们要的 sec_uid。
_SUG_Q = ("device_platform=webapp&aid=6383&channel=channel_pc_web"
          "&pc_client_type=1&version_code=170400&version_name=17.4.0"
          "&cookie_enabled=true&screen_width=1920&screen_height=1080"
          "&browser_language=zh-CN&browser_platform=Win32&browser_name=Chrome"
          "&browser_version=131.0.0.0&os_name=Windows&os_version=10"
          "&platform=PC&source=network")


def api_sug(kw, mode="visitor", timeout=12):
    """传抖音号 → 拿 sec_uid。返回 (dict|None, err)。

    - 命中 → ({sec_uid, uid, nickname}, "")
    - 接口正常、有候选但**没有这个人** → (None, "")      ← 真·查无此号
    - 接口抽风（空响应 / 零候选 / 状态码异常） → (None, "原因")  ← 这种不许当「死号」

    为什么要区分：2026-11-14 实测同一条 `chanyeol1992` 有时返回 10 条候选、有时
    整个 sug_list 是空的。旧代码把「空」当「查无此号」，批量补全就会把一大批正常
    作者打成「待人工」。现在空响应/零候选重试 2 次，仍空才报错（且报错 ≠ 死号）。
    """
    kw = (kw or "").strip()
    if not kw:
        return None, "没有关键词"
    url = ("https://www.douyin.com/aweme/v1/web/search/sug/?" + _SUG_Q
           + "&keyword=" + urllib.parse.quote(kw))
    hdr = {"User-Agent": UA, "Referer": "https://www.douyin.com/",
           "Accept": "application/json, text/plain, */*"}
    if mode == "login":
        ck = cookie_header()
        if not ck:
            return None, "没有登录 cookie（先用「打开浏览器」登录一次）"
        hdr["Cookie"] = ck
    low = kw.lower()
    last = "联想接口没返回"
    for attempt in range(3):
        if attempt:
            time.sleep(0.35 * attempt)          # 0.35s / 0.7s
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=hdr),
                                        timeout=timeout) as r:
                raw = r.read()
        except Exception as ex:
            last = "联想接口 %s" % str(ex)[:80]
            continue
        if not raw:
            last = "联想接口空响应"
            continue
        try:
            d = json.loads(raw)
        except Exception:
            last = "联想接口返回的不是 JSON"
            continue
        sc = d.get("status_code")
        if sc not in (0, None):
            last = "联想接口 status_code=%s %s" % (sc, str(d.get("status_msg") or "")[:30])
            continue
        lst = d.get("sug_list") or []
        if not lst:
            last = "联想没有返回候选"
            continue
        hit_nocard = False
        for it in lst:
            ei = it.get("extra_info") or {}
            sec = (ei.get("rich_sug_sec_uid") or "").strip()
            # 只认「关键词完全等于输入」那一项：sug 后面还跟着一串猜测词
            # （「xxx详细资料」），而且号不存在时抖音会塞一个「用户xxxx」占位账号。
            if (it.get("content") or "").strip().lower() != low:
                continue
            if not sec:
                # 2026-11-15 实测：content 一字不差的候选有时不带用户卡
                # （rich_sug_sec_uid 空，如 Liuuu.6 / Blingblinglucky_）。
                # 这不是「查无此号」—— 隔一下再请求，卡经常就出来了。
                hit_nocard = True
                continue
            # short_id：这个候选账号**对外显示的抖音号**。主页接口对「从没
            # 自定义过抖音号的账号」不返回 unique_id，那时只能靠它验号
            # （2026-11-15 实测：4/4 纯数字号主页显示「抖音号：123810628」，
            # 与该字段一字不差）。
            return {"sec_uid": sec,
                    "uid": str(ei.get("rich_sug_user_id") or ""),
                    "short_id": str(ei.get("rich_sug_short_id") or "").strip(),
                    "nickname": ei.get("rich_sug_nickname") or ""}, ""
        if hit_nocard and attempt < 2:
            time.sleep(0.6)
            continue                              # 有这个词、没带卡 → 再试
        if hit_nocard:
            # 重试后仍然没卡：联想认得这个词、但没给用户卡 —— 没有 sec_uid
            # 就访问不了主页接口，**这不等于「查无此号」**。用 {"nocard": True}
            # 告诉调用方：要用搜索接口精确搜一遍才能定论。
            return {"nocard": True}, ""
        return None, ""                          # 有候选、没这个人 → 真查无此号
    return None, last


# ------------------------------------------------------- App 端联想（兜底）
# 抖音极速版 41.1.0 的搜索建议接口：同样**免签名、免登录**，但和网页端 sug
# 不是一条线。2026-11-15 实测这 5 个号网页端 sug 一律「查无此号」，
# App 端都有卡：yipink / subuwan / bszxn / wawaxuan / ZMJSDMY。
# 参数是从模拟器 guest RAM 里抓的真机请求原样抄的（设备指纹一套固定值）。
_APP_SUG_HOST = "https://search5-search-m-hj.amemv.com/aweme/v1/search/sug/"
_APP_SUG_UA = ("com.ss.android.ugc.aweme.lite/410100 "
               "(Linux; U; Android 13; zh_CN; SM-N9860)")
# keyword 用占位符替换，别用 % 格式化 —— 模板里有 %7B 这类转义会被吃掉
_APP_SUG_Q = (
    "keyword=__KW__&source=general&from_group_id=7707653622964016889"
    "&enter_from=homepage_hot&enter_from_second&sug_enter_type=1"
    "&sug_gap_time=4410201&sug_active_search_query&sug_server_extra&presearch"
    "&pitaya_upload_info"
    "&penetrate_params=%7B%22time_since_cold_launch_ms%22%3A7397255%7D"
    "&klink_egdi=AAIW2PR1Vtz7icIQ0rMe2XvNFXOgYzX1LMYRxIinQ4zuFInkfV4BKkee"
    "&iid=3383676218661336&device_id=749245340603929&ac=wifi"
    "&channel=huawei_2329_64_1115&aid=2329&app_name=douyin_lite"
    "&version_code=410100&version_name=41.1.0&device_platform=android"
    "&os=android&ssmix=a&device_type=SM-N9860&device_brand=samsung"
    "&language=zh&os_api=33&os_version=13&manifest_version_code=410101"
    "&resolution=1098*1952&dpi=320&update_version_code=41109900"
    "&_rticket=__RT__&package=com.ss.android.ugc.aweme.lite&mcc_mnc=46001"
    "&gold_container=0&first_launch_timestamp=1794741907"
    "&last_deeplink_update_version_code=0&cpu_support64=true"
    "&host_abi=arm64-v8a&is_guest_mode=0&app_type=normal&minor_status=0"
    "&appTheme=light&is_preinstall=0&need_personal_recommend=1"
    "&is_android_pad=0&is_android_fold=0&ts=__TS__"
    "&cdid=7b1a8769-18ef-42ed-91ca-385e04b5f466&md=0")
# **不吃系统代理**：本机 Clash 开着，amemv 走代理会被 fake-ip 拦掉/降速
_APP_OP = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def _app_sug_url(kw):
    now = int(time.time())
    return (_APP_SUG_HOST + "?" + _APP_SUG_Q
            .replace("__KW__", urllib.parse.quote(kw, safe=""))
            .replace("__RT__", str(now * 1000))
            .replace("__TS__", str(now)))


def api_sug_app(kw, timeout=15):
    """App 端联想。返回结构与 `api_sug` 一致，只在网页端 sug 判 miss 时兜底用。

    与网页端的关键差别：**它更认「抖音号本身作为关键词」**（网页端联想会漏）。
    为了不认错人，只收 `rich_sug_short_id` 与关键词一字不差（不分大小写）的那条
    —— 这是抖音号对抖音号，和项目铁律同源，不是拿 uid/昵称去猜。
    """
    import gzip
    import zlib

    kw = (kw or "").strip()
    if not kw:
        return None, "没有关键词"
    low = kw.lower()
    last = "App 联想没返回"
    for attempt in range(2):
        if attempt:
            time.sleep(0.5)
        try:
            req = urllib.request.Request(
                _app_sug_url(kw),
                headers={"User-Agent": _APP_SUG_UA,
                         "Accept-Encoding": "identity", "Connection": "close"})
            with _APP_OP.open(req, timeout=timeout) as r:
                raw = r.read()
        except Exception as ex:
            last = "App 联想 %s" % str(ex)[:70]
            continue
        if not raw:
            last = "App 联想空响应"
            continue
        if raw[:2] == b"\x1f\x8b":
            try:
                raw = gzip.decompress(raw)
            except Exception:
                pass
        if raw[:1] not in (b"{", b"["):
            for w in (15, -15):
                try:
                    raw = zlib.decompress(raw, w)
                    break
                except Exception:
                    pass
        try:
            d = json.loads(raw)
        except Exception:
            last = "App 联想返回的不是 JSON"
            continue
        if d.get("status_code") not in (0, None):
            last = "App 联想 status_code=%s" % d.get("status_code")
            continue
        lst = d.get("sug_list") or []
        if not lst:
            last = "App 联想没有返回候选"
            continue
        nocard = False
        for it in lst:
            ei = it.get("extra_info") or {}
            sec = (ei.get("rich_sug_sec_uid") or "").strip()
            sid = str(ei.get("rich_sug_short_id") or "").strip()
            if not sec:
                if (it.get("content") or "").strip().lower() == low:
                    nocard = True
                continue
            if (sid or "").lower() != low:
                continue          # 卡是别人（或猜错词）→ 不收，绝不靠昵称猜
            return {"sec_uid": sec,
                    "uid": str(ei.get("rich_sug_user_id") or ""),
                    "short_id": sid,
                    "nickname": ei.get("rich_sug_nickname") or ""}, ""
        if nocard:
            return {"nocard": True}, ""
        return None, ""           # 有候选、没有这串号 → 真查无此号
    return None, last


# ------------------------------------------------------------------ 搜索 / 主页 / 详情
_SEARCH = {"impr_id": ""}


def api_search(kw, limit=8):
    """搜用户。这条**吃配额**：冻结期内不发请求，命中 2484 立刻冻结并抛 RateLimited。

    参数是照网页搜索页那一套调的（search_channel=aweme_user_web + switch_tab + 列表参数），
    search_id 用上一次响应里的 log_pb.impr_id 回传，不造假——写死一个假 id 更容易被风控盯上。
    """
    left, _fz = freeze_left()
    if left > 0:
        raise RateLimited("搜索冻结中，剩 %.1f 小时" % (left / 3600.0), wait=left)
    kw = (kw or "").strip()
    if not kw:
        return [], "没有搜索关键词"
    extra = {"keyword": kw, "search_channel": "aweme_user_web",
             "search_source": "switch_tab", "query_correct_type": "1",
             "is_filter_search": "0", "offset": "0", "count": str(limit),
             "list_type": "single", "need_filter_settings": "0",
             "enable_history": "1", "disable_rs": "0", "from_group_id": "",
             "pc_search_top_1_params": '{"enable_ai_search_top_1":1}'}
    if _SEARCH.get("impr_id"):
        extra["search_id"] = _SEARCH["impr_id"]
    try:
        d = api_get("/aweme/v1/web/discover/search/", extra, need_sign=True)
    except RateLimited:
        raise
    except urllib.error.HTTPError as e:
        if e.code in (403, 429):
            freeze_set(FREEZE_HOURS, "搜索接口 %d" % e.code)
            raise RateLimited("搜索接口 %d" % e.code)
        raise
    except Exception as ex:
        return [], str(ex)[:120]
    sc = d.get("status_code")
    if sc == 2484:
        freeze_set(FREEZE_HOURS, "搜索 2484（配额耗尽）")
        raise RateLimited("抖音限流 2484（搜索配额耗尽）")
    if sc not in (0, None):
        return [], "搜索 status_code=%s %s" % (sc, str(d.get("status_msg") or "")[:40])
    imp = (d.get("log_pb") or {}).get("impr_id")
    if imp:
        _SEARCH["impr_id"] = str(imp)
    items = []
    # 用户搜索（search_channel=aweme_user_web）的结果在**顶层 user_list**，
    # 每项 {user_info: {...}}。旧的 d["data"] 解析是综合搜索的形状，在这里
    # 永远是空列表 —— 登录搜索兜底等于从来没工作过（2026-11-15 石锤修复）。
    rows = d.get("user_list") or []
    if not rows:
        rows = d.get("data") or []          # 兼容综合搜索形状
    for x in rows:
        u = x.get("user_info") or x.get("user") or {}
        if not isinstance(u, dict) or not u:
            continue
        p = user_to_profile(u)
        if p.get("sec_uid"):
            items.append(p)
    return items[:limit], ""


def bare_alive(kw, limit=6):
    """「去点版」这串号是不是**一个独立存在的号** —— 补点前的否决闸。

    2026-11-19 ying__a 事故：discover 搜 `ying__a` 时第 0 位返回的是 `ying__a.`
    （y-—/555 粉，另一个人），补点脚本就把 key 改成带点版、资料也换成了那个人；
    真正的 `ying__a`（YING/3362 粉/33 作品）反而被顶掉，磁盘目录也被改名成
    `[ying__a.]`。而用户搜索 `ying__a` 的第 0 位明明是 YING。

    所以补点之前必须先问一句「去点版自己是不是真号」：
      返回 (True, 用户卡)  → 去点版真实存在，**绝不许补点**，按这张卡写资料
      返回 (False, 说明)   → 真没有这串号，允许补点（仍挂待人工）
      返回 (None, 说明)    → 这次查不了（限流/降权/报错）→ 不许补点，保持原样
    """
    kw = (kw or "").strip()
    if not kw:
        return None, "空关键词"
    try:
        items, err = api_search(kw, limit=limit)
    except RateLimited as e:
        return None, "限流：%s" % str(e)[:60]
    except Exception as e:                                       # noqa: BLE001
        return None, "%s: %s" % (type(e).__name__, str(e)[:60])
    if err:
        return None, err[:80]
    if not items:
        # 零候选不可信：降权时连已知真号都会返回空（2026-11-19 实测 ztwhh 0 候选）
        return None, "零候选（搜索可能被降权）"
    for it in items:
        if _dy_eq(it.get("dy_id"), kw):
            return True, it
    return False, "第0位=%s" % (items[0].get("dy_id") or "")


def api_profile(sec, timeout=15):
    """主页资料。纯 HTTP + 登录 cookie 就够，不用签名、不用开浏览器。"""
    sec = (sec or "").strip()
    if not sec:
        return None, "没有 sec_uid"
    extra = {"sec_user_id": sec, "publish_video_strategy_type": "2",
             "source": "channel_pc_web", "personal_center_strategy": "1"}
    try:
        d = api_get("/aweme/v1/web/user/profile/other/", extra, timeout=timeout)
    except RateLimited:
        raise
    except Exception as ex:
        return None, str(ex)[:120]
    sc = d.get("status_code")
    if sc == 2484:
        raise RateLimited("主页接口 2484")
    u = d.get("user") or {}
    if not u:
        return None, "主页接口没返回 user（status=%s）" % sc
    p = user_to_profile(u)
    p["sec_uid"] = p.get("sec_uid") or sec
    p["raw"] = json.dumps({"user": u}, ensure_ascii=False)[:4000]
    # 已注销：接口会回一个只剩 uid 的空壳（nickname/avatar/works 全空），
    # special_state_info.title = "账号已经注销"、user_deleted = true。
    # 这**不是**风控拦截，也不是「联想认错人」—— 账号曾经存在，只是人走了。
    ss = u.get("special_state_info") or {}
    p["gone"] = 1 if (u.get("user_deleted")
                      or (isinstance(ss, dict) and ss.get("special_state") == 1)) else 0
    return p, ""


def _rates_of(v):
    """video.bit_rate → [{label,url,w,h,gear,size}]，按面积从大到小。"""
    dur = _num(v.get("duration"))
    out = []
    for br in (v.get("bit_rate") or []):
        pa = br.get("play_addr") or {}
        u = _first_url(pa)
        if not u:
            continue
        w = _num(pa.get("width")) or _num(v.get("width"))
        h = _num(pa.get("height")) or _num(v.get("height"))
        short = min(w, h) if (w and h) else 0
        brate = _num(br.get("bit_rate"))
        out.append({
            "label": ("%dP" % short) if short else (br.get("gear_name") or "原画"),
            "url": u, "w": w, "h": h,
            "gear": br.get("gear_name") or "",
            "size": int(brate / 8.0 * dur / 1000.0) if (brate and dur) else 0,
        })
    out.sort(key=lambda r: (r["w"] * r["h"], r["size"]), reverse=True)
    seen, uniq = set(), []
    for r in out:
        if r["label"] in seen:
            continue
        seen.add(r["label"])
        uniq.append(r)
    if not uniq:
        u = _first_url(v.get("play_addr"))
        if u:
            w, h = _num(v.get("width")), _num(v.get("height"))
            short = min(w, h) if (w and h) else 0
            uniq = [{"label": ("%dP" % short) if short else "原画", "url": u,
                     "w": w, "h": h, "gear": "", "size": 0}]
    return uniq


def _imgs_of(a):
    """图文作品的素材：图片、以及夹在中间的短视频片段。"""
    out = []
    for im in (a.get("images") or []):
        if not isinstance(im, dict):
            continue
        src = _first_url(im)
        vsub = im.get("video") or {}
        if vsub:
            vsrc = _first_url(vsub.get("play_addr")) or src
            if vsrc:
                out.append({"src": vsrc, "kind": "video",
                            "cover": src or vsrc,
                            "w": _num(vsub.get("width")), "h": _num(vsub.get("height")),
                            "dur": _num(vsub.get("duration"))})
                continue
        if src:
            out.append({"src": src, "kind": "image", "cover": src,
                        "w": _num(im.get("width")), "h": _num(im.get("height")),
                        "dur": 0})
    return out


# 作品详情短缓存（2026-12-05）：preview / author/sec / 油猴取当前作品会在几秒内
# 对同一个 aid 打多次签名请求。成功结果缓存 60 秒；失败不缓存，限频异常照常上抛。
# 下载和「重新同步」传 fresh=True 绕过，直链/资料以当时接口为准。
_DETAIL_CACHE = {}
_DETAIL_LOCK = threading.Lock()
_DETAIL_TTL = 60.0


def api_detail(aid, fresh=False):
    """作品详情：视频清晰度、图文素材、音乐、作者。这条必须签名，走浏览器。"""
    aid = str(aid or "").strip()
    if not aid.isdigit():
        return {"err": "作品 id 不对"}
    if not fresh:
        with _DETAIL_LOCK:
            hit = _DETAIL_CACHE.get(aid)
        if hit and time.time() - hit[0] < _DETAIL_TTL:
            return dict(hit[1])          # 浅拷贝：调用方改顶层键不会污染缓存
    try:
        d = api_get("/aweme/v1/web/aweme/detail/", {"aweme_id": aid},
                    need_sign=True, timeout=30)
    except RateLimited:
        raise
    except Exception as ex:
        return {"err": str(ex)[:160]}
    a = d.get("aweme_detail") or {}
    if not a:
        return {"err": "详情接口没返回作品（可能已删除或仅自己可见）"}
    v = a.get("video") or {}
    mus = a.get("music") or {}
    au = a.get("author") or {}
    tags = [t.get("hashtag_name") for t in (a.get("text_extra") or [])
            if t.get("hashtag_name")]
    out = {
        "id": str(a.get("aweme_id") or aid),
        "desc": a.get("desc") or "",
        "tags": tags,
        "dur": _num(v.get("duration")) or _num(a.get("duration")),
        "cover": _first_url(v.get("cover")) or _first_url(v.get("origin_cover")),
        "rates": _rates_of(v),
        "imgs": _imgs_of(a),
        # 统计与个人状态：卡片/快照要显示点赞数、亮红心（详情接口也给 user_digged）
        "digg": _num((a.get("statistics") or {}).get("digg_count")),
        "comment": _num((a.get("statistics") or {}).get("comment_count")),
        "share": _num((a.get("statistics") or {}).get("share_count")),
        "digged": a.get("user_digged"),
        "collect_stat": _num(a.get("collect_stat")),
        "at": _num(a.get("create_time")),
        "music": {"url": _music_url(mus),
                  "title": (mus.get("title") or "").strip(),
                  "author": (mus.get("author") or "").strip(),
                  "dur": _num(mus.get("duration"))},
        "author": {
            "sec_uid": (au.get("sec_uid") or "").strip(),
            "uid": str(au.get("uid") or "").strip(),
            "dy_id": (au.get("unique_id") or "").strip(),
            "short_id": str(au.get("short_id") or "").strip(),
            "nickname": (au.get("nickname") or "").strip(),
            "signature": (au.get("signature") or "").strip(),
            "avatar": _first_url(au.get("avatar_thumb")),
            "follower": _num(au.get("follower_count")),
            "following": _num(au.get("following_count")),
        },
        "author_prof": user_to_profile(au),
        "err": "",
    }
    with _DETAIL_LOCK:
        _DETAIL_CACHE[aid] = (time.time(), out)
    return out


def api_rates(aid):
    det = api_detail(aid)
    if det.get("err"):
        return [], det["err"]
    return det.get("rates") or [], ""


def api_posts(sec, cursor=0):
    """作者作品列表 → (items, 下一页游标, 还有更多, err)。必须签名，走浏览器。"""
    sec = (sec or "").strip()
    if not sec:
        return [], 0, False, "没有 sec_uid"
    extra = {"sec_user_id": sec, "max_cursor": str(cursor), "count": "18",
             "locate_query": "false", "show_live_replay_strategy": "1",
             "need_time_list": "1", "time_list_query": "0",
             "publish_video_strategy_type": "2"}
    try:
        d = api_get("/aweme/v1/web/aweme/post/", extra, need_sign=True, timeout=30)
    except RateLimited:
        raise
    except Exception as ex:
        return [], 0, False, str(ex)[:160]
    sc = d.get("status_code")
    if sc not in (0, None):
        return [], 0, False, "作品列表 status_code=%s" % sc
    items = []
    for a in (d.get("aweme_list") or []):
        v = a.get("video") or {}
        st = a.get("statistics") or {}
        mus = a.get("music") or {}
        imgs = _imgs_of(a)
        aid = str(a.get("aweme_id") or "")
        digged = a.get("user_digged")
        items.append({
            "id": aid,
            "desc": a.get("desc") or "",
            "kind": "image" if imgs else "video",
            "cover": _first_url(v.get("cover")) or _first_url(v.get("origin_cover")),
            "src": _first_url(v.get("play_addr")),
            # 音乐：图文播放时要放；标题给播放页/快照用
            "music": _music_url(mus),
            "music_title": (mus.get("title") or "").strip(),
            "music_author": (mus.get("author") or "").strip(),
            "music_dur": _num(mus.get("duration")),
            # 公开统计（卡片左下角的点赞数就是 digg）
            "digg": _num(st.get("digg_count")),
            "comment": _num(st.get("comment_count")),
            "share": _num(st.get("share_count")),
            "play": _num(st.get("play_count")),
            # 个人状态：当前登录账号是否点过赞（1/0，无需额外请求）
            "digged": digged,
            "user_digged": digged,
            "collect_stat": _num(a.get("collect_stat")),
            "dur": _num(v.get("duration")),
            "w": _num(v.get("width")), "h": _num(v.get("height")),
            "at": _num(a.get("create_time")),
            "create_time": _num(a.get("create_time")),
            "url": ("https://www.douyin.com/video/" + aid) if aid else "",
            "imgs": imgs,
        })
    return items, _num(d.get("max_cursor")), bool(d.get("has_more")), ""


def share_to_sec(url, timeout=12):
    """App「分享 → 复制链接」给的短链 → (sec_uid, err)。

    极速版/正式版 App 的分享链接是 `https://v.douyin.com/xxxx/`，302 到
    `https://www.douyin.com/user/MS4wLjABAAAA…`。这一步纯 HTTP，**不要登录、不占搜索配额**，
    是「App 里搜到人 → 拿身份」唯一必需的一环（App 界面本身不显示 sec_uid）。
    也兼容直接粘整段分享文案（「7.42 复制打开抖音… https://v.douyin.com/xxx/ …」）。
    """
    s = (url or "").strip()
    if not s:
        return "", "没有链接"
    m = re.search(r"https?://[^\s，。、]+", s)
    if not m:
        return "", "这段文字里没有链接"
    u = m.group(0).rstrip("）)】」\"'")
    hdr = {"User-Agent": UA, "Referer": "https://www.douyin.com/"}
    try:
        req = urllib.request.Request(u, headers=hdr)
        with urllib.request.urlopen(req, timeout=timeout) as r:
            final = r.geturl() or ""
            html = r.read(400000).decode("utf-8", "ignore")
    except urllib.error.HTTPError as e:
        return "", "链接打不开（HTTP %s）" % e.code
    except Exception as e:
        return "", "链接打不开：%s" % str(e)[:80]
    for t in (final, html):
        mm = re.search(r"/(?:share/)?user/(MS4wLjABAAAA[A-Za-z0-9_\-]+)", t)
        if mm:
            return mm.group(1), ""
        mm = re.search(r"sec_uid[\"']?\s*[:=]\s*[\"']?(MS4wLjABAAAA[A-Za-z0-9_\-]+)", t)
        if mm:
            return mm.group(1), ""
    return "", "链接里没解析出 sec_uid（可能已失效或是视频链接，不是主页）"


def _swap_us_dot(s):
    """下划线 / 点互换的备用查询词（只用于**找卡**，验号不变）。

    老下载器/油猴把号里的 `.` 洗成 `_`（kk6.25 → kk6_25）是唯一有据可查的歧义，
    所以只保留这一个互换方向，不再做任何其它变形（2026-11-15 用户纠错：
    「乱变体」不制造正确答案，只会拿别的号来撞）。
    每个变体命中卡后，验号仍然只认 dy_id 与文件名原样一字不差，对不上就空手。
    """
    s = (s or "").strip()
    if not s:
        return []
    if "_" in s:
        alt = s.replace("_", ".")
    elif "." in s:
        alt = s.replace(".", "_")
    else:
        return []
    return [alt] if alt and alt != s else []


def pick_candidate(key, items, want=""):
    """从搜索结果里挑「就是这串号」的那个人。挑不到宁可空手，绝不抓错人。

    ⚠️ 有 `want`（号）时**只认号**，连昵称完全相同的都不要 —— 2026-11-14 事故：
    文件名 `_SinYo` 被解析成 `SinYo`，搜索里有个昵称正好叫 `Sinyo` 的**另一个人**，
    昵称兜底直接把他抓进库、还把号写成他自己的 Jessie_880818。号对不上就该空手。
    没有号（纯昵称找人）时，才允许按昵称完全相等挑。
    """
    w = (want or "").strip().lower()
    if w:
        # want 有值 = 文件名里确认过抖音号：只认抖音号精确相等。
        # 先看 unique_id（自定义号）；没自定义号的账号 unique_id 为空，
        # 退回 short_id（系统号，也就是主页上显示的「抖音号：xxx」）。
        # uid 一律不参与比对（2026-11-15 用户定档：uid 对上 = 认错人的老路）。
        for it in (items or []):
            if _dy_eq(it.get("dy_id"), w):
                return it, "exact"
        for it in (items or []):
            if _dy_eq(it.get("short_id"), w):
                return it, "short"
        return None, ""
    k = (key or "").strip().lower()
    if not k:
        return None, ""
    for it in (items or []):
        ids = {str(it.get(kk) or "").strip().lower()
               for kk in ("dy_id", "short_id", "uid")}
        if k in ids:
            return it, "exact"
    for it in (items or []):
        if (it.get("nickname") or "").strip().lower() == k:
            return it, "nickname"
    return None, ""


def _dy_eq(a, b):
    """抖音号比对：**不区分大小写**，两边都有值才算相等。

    2026-11-15 用户定档：抖音号本身大小写不敏感（页面显示会随手改大小写，
    `yy006114w` 在主页上是 `Yy006114W`），严格字节比会白丢 13% 的自定义号。
    """
    x = (a or "").strip().lower()
    y = (b or "").strip().lower()
    return bool(x) and x == y


def _id_ok(p, want, sug=None):
    """验号：want（抖音号）有值时，这个人必须真持有这串号。

    第一条路走 profile.dy_id（unique_id）—— 最权威。
    但**没自定义过抖音号的账号，unique_id 是空的**（纯数字系统号全这样），
    这时退回联想给的 short_id：它就是主页上「抖音号：xxx」显示的那串，
    2026-11-15 用浏览器开 4 个纯数字号主页实测 4/4 一字不差。

    dy_id 有值但不等 → 直接判不是这个人（他自己设了别的号），不许再兜底。
    """
    want = (want or "").strip()
    if not want:
        return True, ""
    if _dy_eq(p.get("dy_id"), want):
        return True, "dy_id"
    if not (p.get("dy_id") or "").strip():
        alt = (sug or {}).get("short_id") or p.get("short_id")
        if _dy_eq(alt, want):
            return True, "short_id"
    return False, ""


def _placeholder(p, sug=None, want=""):
    """抖音的「占位账号」：号不存在时拿来凑数的假人。

    特征：昵称是「用户 + 一长串数字」（或干脆空昵称），而且自己没设抖音号
    （unique_id / short_id 都空）。它的联想 content 恰好等于你输的那串号，
    不挡住就会写进库里变成一只假人。

    两条例外（2026-11-15 补）：
      - 已注销账号是空壳但**不是假人**，走 gone 轨单独处理；
      - 联想把「这个号」本身给了我们（sug.short_id == want）→ 他就是号主，
        只是用了默认昵称，不许当假人丢掉。
    """
    if (p or {}).get("gone"):
        return False
    nick = ((p.get("nickname") or "").strip()
            or ((sug or {}).get("nickname") or "").strip())
    if not nick:
        return True                      # 连昵称都没有，不可能是真账号
    if not re.match(r"^用户\d{6,}$", nick):
        return False
    if _dy_eq((sug or {}).get("short_id") or p.get("short_id"), want):
        return False                     # 自己就持有这串号 → 真号，只是没起昵称
    return not ((p.get("dy_id") or "").strip() or (p.get("short_id") or "").strip())


# ------------------------------------------------------------------ 补全编排
def api_fill(author, sec_uid="", kw="", look_extra=True, want="", mode="visitor"):
    """给一个作者补资料。所有补全入口（单个/批量/补缺/重抓）共用这一条。

    顺序：库里 sec_uid 能对上号 → 直接用；否则问联想（不占搜索配额）；
    联想明确说没有 → 直接判死号；联想自己抽风 → **登录通道**才退搜索兜底。

    通道（mode）：
      visitor = 游客接口。纯 HTTP、不带 cookie、**全程不碰 discover/search**，
                所以不吃搜索配额、也不受搜索冻结影响 → 可以放心大批量跑。
      login   = 登录接口（备用）。联想带浏览器 cookie，联想拿不到再退搜索（吃配额）。

    返回 (profile, how, err)。how 取值：profile / sug / gone / sugmiss /
    sugnocard / sugerr / id_search。
    """
    sec = (sec_uid or "").strip()
    want = (want or "").strip()
    kw = (kw or author or "").strip()
    mode = (mode or "visitor").strip().lower()
    if mode not in ("visitor", "login"):
        mode = "visitor"
    err = ""

    if sec:
        p, err = api_profile(sec)
        if p:
            # 已注销：只剩一个带 uid 的空壳，任何号都比不出来 —— 但 sec_uid 本身
            # 是成立的（账号曾经存在），照存，只是单独标一个「线上已注销」。
            if p.get("gone"):
                return p, "gone", "账号已注销"
            # 只认抖音号：want 有值时 sec_uid 拉回来的人 unique_id 必须一字不差。
            # profile 不返回 unique_id（系统数字号）时退回 short_id 兜底，见 _id_ok。
            ok, _via = _id_ok(p, want)
            if ok:
                return p, "profile", ""
            err = "sec_uid 指向的是另一个人"
        if not kw:
            return None, "", err

    # 联想：原样先试；miss 了再试变体（下划线↔点互换）。
    # 结论口径：有候选但没这个人 → missed；命中词但没发用户卡 → nocard
    # （**不算查无此号**，拿不到 sec_uid 访问不了主页而已）；接口抽风 → sugerr。
    # **查询放宽、验号不变**：每个变体命中卡后立刻按 dy_id 一字不差比对，
    # 对不上（联想给的是别人/改名号/占位号）→ 换下一个变体，绝不放行。
    s, sug_err, missed, prof_err, saw_ph, saw_bad, nocard = (
        None, "", False, "", False, False, False)
    for k in [kw] + _swap_us_dot(kw):
        try:
            s2, err2 = api_sug(k, mode=mode)
        except RateLimited:
            raise
        except Exception as ex:
            s2, err2 = None, str(ex)[:80]
        if s2 and s2.get("sec_uid"):
            p2, err3 = api_profile(s2["sec_uid"])
            if p2 and p2.get("gone"):
                return p2, "gone", "账号已注销"
            if p2 and not _placeholder(p2, s2, want):
                ok, _via = _id_ok(p2, want, s2)
                if ok:
                    return p2, "sug", ""
                saw_bad = True                # 这张卡不是这串号的主人 → 试下一变体
            elif p2:
                saw_ph = True                 # 占位账号（假人）
            else:
                prof_err = err3 or "主页接口没拿到资料"
        elif s2 and s2.get("nocard"):
            nocard = True                     # 联想认得这个词、但没发用户卡
        elif s2 is None and not err2:
            missed = True                     # 有候选但没这个人（明确 miss）
        if err2:
            sug_err = err2
    if nocard:
        sug_err = ""
    elif missed:
        sug_err = ""

    # 网页端联想没认出这串号（miss / 给的是别人 / 给了占位假人）→ 用 App 端再问一次。
    # 2026-11-15 实测：网页端 sug 对 yipink / subuwan / bszxn 一律查无此号，
    # App 端都有卡且 short_id 与关键词一字不差。这不是放宽标准，是换一条更全的索引。
    #
    # probe 用 `want or kw`：纯字母的 key（yipink / subuwan）会被 `_kw_for` 判成
    # 「像昵称、不许当号」，want 是空的 —— 但人确实是这个号。此时拿 key 自己去问，
    # **验号仍然只认 short_id 一字不差**，所以 ovo 这种真昵称照样收不到任何卡。
    probe = (want or kw or "").strip()
    if probe and (missed or saw_bad or saw_ph or nocard):
        try:
            sa, _ea = api_sug_app(probe)
        except Exception:
            sa = None
        if sa and sa.get("sec_uid"):
            pa, _ep = api_profile(sa["sec_uid"])
            if pa and pa.get("gone"):
                return pa, "gone", "账号已注销"
            if pa and not _placeholder(pa, sa, probe):
                ok2, _via2 = _id_ok(pa, probe, sa)
                if ok2:
                    return pa, "sugapp", ""
                saw_bad = True

    if saw_ph:
        return None, "sugmiss", "抖音号 %s 查无此号（联想给的是占位账号）" % want
    if nocard:
        if mode != "login":
            # 游客通道：没有卡就拿不到 sec_uid、访问不了主页，游客手段到此为止。
            # **不下「死号」结论** —— 联想认得这个词，人可能在，留给登录搜索复核。
            return None, "sugnocard", ("抖音号 %s 联想有此号但未发用户卡"
                                       "（无法访问主页信息），需登录精确搜索复核" % want)
        # 登录通道：往下走精确搜索定论
    elif prof_err:
        if mode != "login":
            # 联想指到人了、但资料没拉回来（网络/接口抖动）——不许判死，报异常让上层重试
            return None, "sugerr", "联想命中但资料拉取失败：%s" % prof_err
        err = prof_err
    elif saw_bad:
        # 卡命中、资料也拉到了，但号都对不上 → 明确「没这个人」（别人/改名号）
        return None, "sugmiss", "抖音号 %s 查无此号（联想给的是别的账号）" % want
    elif missed and mode != "login":
        return None, "sugmiss", "抖音号 %s 不存在（联想查无此号）" % (want or kw)
    else:
        err = sug_err
    if mode != "login":
        # 游客通道**绝不碰搜索**：discover/search 吃配额，撞一次 2484 就冻 1 小时，
        # 「游客接口能放心批量」这个前提就没了。联想抽风就如实报 sug 异常，
        # 上层（批量）会把它排到末尾重试一轮，不会被当成死号。
        return None, "sugerr", err

    items, serr = api_search(kw, limit=8)
    cand, _how = pick_candidate(want or kw, items, want=want)
    if cand:
        csec = (cand.get("sec_uid") or "").strip()
        if csec:
            p, _e = api_profile(csec)
            if p:
                if p.get("gone"):
                    return p, "gone", "账号已注销"
                return p, "id_search", ""
        return cand, "id_search", ""
    return None, "", serr or err or "搜不到这个人"


# ------------------------------------------------------------------ 下载
def download_media(url, path, timeout=90, referer="https://www.douyin.com/",
                   progress=None, cancel=None):
    """直下到本地。抖音 CDN 认 Referer，不带就是 403。

    progress(got, total) 每块回写一次真实字节进度；cancel() 每块前调一次，
    抛异常就走既有 .part 清理，不留半成品。两个参数都可选，老调用点不用改。
    """
    url = (url or "").strip()
    if not url.startswith("http"):
        raise ValueError("下载地址不对")
    req = urllib.request.Request(url, headers={
        "User-Agent": UA, "Referer": referer, "Accept": "*/*"})
    tmp = path + ".part"
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            try:
                total = int(r.headers.get("Content-Length") or 0)
            except (TypeError, ValueError):
                total = 0
            got = 0
            with open(tmp, "wb") as f:
                while True:
                    if cancel:
                        cancel()
                    chunk = r.read(1 << 20)
                    if not chunk:
                        break
                    f.write(chunk)
                    got += len(chunk)
                    if progress:
                        progress(got, total)
        os.replace(tmp, path)
    except Exception:
        try:
            os.remove(tmp)
        except OSError:
            pass
        raise
    return path


def _cache_img(url, folder, ext=".jpg"):
    url = (url or "").strip()
    if not url.startswith("http"):
        return ""
    name = hashlib.md5(url.encode("utf-8")).hexdigest()[:16] + ext
    p = os.path.join(folder, name)
    if os.path.exists(p) and os.path.getsize(p) > 1024:
        return name
    try:
        download_media(url, p, timeout=40)
        return name
    except Exception:
        return ""


def download_avatar(url, sec="", author=""):
    """头像落本地（离线也能显示）。返回文件名，失败返回空。"""
    return _cache_img(url, AVA_DIR, ".jpg")


def download_cover(u):
    n = _cache_img(u, IMG_DIR, ".jpg")
    return (n, "") if n else ("", "封面下载失败")


def api_bg(sec, cover, force=False):
    """主页背景图落本地。按 sec_uid 命名，换人就会换图。"""
    cover = (cover or "").strip()
    if not cover.startswith("http"):
        return "", "没有背景图地址"
    name = hashlib.md5(((sec or "").strip() or "x").encode("utf-8")).hexdigest()[:16] + ".jpg"
    p = os.path.join(BG_DIR, name)
    if not force and os.path.exists(p) and os.path.getsize(p) > 1024:
        return name, ""
    try:
        download_media(cover, p, timeout=40)
        return name, ""
    except Exception as e:
        return "", str(e)[:80]


# ------------------------------------------------------------------ 状态
def session_state():
    port = _cdp_port()
    st = {"chrome_ok": bool(port), "logged_in": logged_in(), "note": ""}
    if port:
        pg = _douyin_page()
        if pg:
            st["page"] = (pg.get("url") or "")[:90]
        else:
            st["note"] = "浏览器开着，但还没有抖音标签页"
    else:
        st["note"] = "浏览器没开（补全资料不需要它，看作品列表才要）"
    if not st["logged_in"]:
        st["note"] = (st["note"] + "；" if st["note"] else "") + "没读到登录 cookie"
    return st


def rate_info():
    return {"frozen": _frozen(), "left": freeze_left()[0],
            "freeze": freeze_load()}
