"""Local static server, CORS proxy, logs, and LAN sync for AI Chat."""
from __future__ import annotations

import http.client
import json
import mimetypes
import os
import re
import base64
import secrets
import socket
import ssl
import subprocess
import sys
import threading
from datetime import datetime, timezone
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

# 静态文件（index.html / css / js）所在目录
STATIC_ROOT = Path(__file__).resolve().parent
# 数据目录：用 AI_CHAT_DATA 指定，默认 <静态根>/data。
# 换一个工作区 = 换一个目录（配合不同端口，两个浏览器就能各存各的）。
DATA_ROOT = Path(os.environ.get("AI_CHAT_DATA") or (STATIC_ROOT / "data")).resolve()
ROOT = STATIC_ROOT  # SimpleHTTPRequestHandler 仍然从这里提供静态文件

LOG_DIR = DATA_ROOT / "logs"
LOG_FILE = LOG_DIR / "ai-chat.log"
import hashlib
SYNC_TOKEN_FILE = DATA_ROOT / "sync-token.txt"

# 数据落盘：一个键一个文件、一个会话一个文件 —— 目录里能直接看、能手动备份
DATA_KV_DIR = DATA_ROOT / "kv"
DATA_CONV_DIR = DATA_ROOT / "conversations"

MAX_LOGS = 800
SYNC_LOCK = threading.Lock()


def now_iso() -> str:
    return datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")


def _safe_name(value: str) -> str:
    """文件名只保留安全字符，避免路径穿越"""
    cleaned = re.sub(r"[^A-Za-z0-9_.-]", "_", str(value))
    return cleaned[:120] or "unnamed"


def write_json_atomic(path: Path, value) -> None:
    """先写临时文件再 rename：中途断电不会留下半个文件"""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(value, ensure_ascii=False), encoding="utf-8")
    os.replace(tmp, path)


def read_json_file(path: Path, default=None):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return default


def load_kv_all(kv_dir: Path) -> dict:
    result = {}
    if kv_dir.is_dir():
        for path in kv_dir.glob("*.json"):
            result[path.stem] = read_json_file(path)
    return result


def load_conversations_all(conv_dir: Path) -> dict:
    result = {}
    if conv_dir.is_dir():
        for path in conv_dir.glob("*.json"):
            value = read_json_file(path)
            if isinstance(value, dict):
                result[str(value.get("id") or path.stem)] = value
    return result


def load_logs() -> list[dict]:
    if not LOG_FILE.exists():
        return []
    entries = []
    for line in LOG_FILE.read_text(encoding="utf-8").splitlines():
        try:
            entries.append(json.loads(line))
        except json.JSONDecodeError:
            continue
    return entries[-MAX_LOGS:]


def append_log(entry: dict) -> None:
    LOG_DIR.mkdir(exist_ok=True)
    entry = {"time": now_iso(), **entry}
    with LOG_FILE.open("a", encoding="utf-8") as file:
        file.write(json.dumps(entry, ensure_ascii=False) + "\n")
    if LOG_FILE.stat().st_size > 1_500_000:
        recent = load_logs()[-MAX_LOGS:]
        LOG_FILE.write_text("".join(json.dumps(item, ensure_ascii=False) + "\n" for item in recent), encoding="utf-8")


def get_sync_token() -> str:
    if SYNC_TOKEN_FILE.exists():
        return SYNC_TOKEN_FILE.read_text(encoding="utf-8").strip()
    token = secrets.token_urlsafe(18)
    SYNC_TOKEN_FILE.parent.mkdir(parents=True, exist_ok=True)
    SYNC_TOKEN_FILE.write_text(token, encoding="utf-8")
    return token


def get_lan_ips() -> tuple[str | None, list[str]]:
    """Return the default-route IPv4 first, then other non-loopback addresses."""
    addresses: set[str] = set()
    primary: str | None = None
    try:
        probe = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        probe.connect(("192.0.2.1", 80))
        primary = probe.getsockname()[0]
        probe.close()
        if not primary.startswith(("127.", "169.254.")):
            addresses.add(primary)
    except OSError:
        primary = None
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ip = info[4][0]
            if not ip.startswith(("127.", "169.254.")):
                addresses.add(ip)
    except socket.gaierror:
        pass
    return primary if primary in addresses else None, sorted(addresses)


def image_file(base, meta):
    ext = {'image/jpeg':'jpg','image/png':'png','image/webp':'webp','image/gif':'gif','image/avif':'avif'}.get(meta.get('mime'), 'bin')
    return base / 'images' / (meta['sha256'] + '.' + ext)


def image_index(base, key):
    return base / 'images' / 'index' / (hashlib.sha256(key.encode()).hexdigest() + '.json')


class ChatHandler(SimpleHTTPRequestHandler):
    server_version = "AIChatLANServer/1.0"

    def __init__(self, *args, **kwargs):
        # 静态文件从 STATIC_ROOT 提供，数据目录只放数据 —— 两者不能混
        super().__init__(*args, directory=str(STATIC_ROOT), **kwargs)

    # 默认数据目录就在 STATIC_ROOT/data 里，所以静态服务必须只放行网页资源。
    # 只按前缀判断会被 /css/../data/... 绕过，这里按解析后的真实路径判断。
    def send_head(self):
        try:
            target = Path(self.translate_path(self.path)).resolve()
        except OSError:
            self.send_error(HTTPStatus.NOT_FOUND)
            return None
        allowed = (
            target == STATIC_ROOT
            or target == STATIC_ROOT / "index.html"
            or STATIC_ROOT / "css" in target.parents
            or STATIC_ROOT / "js" in target.parents
        )
        if not allowed:
            self.send_error(HTTPStatus.NOT_FOUND)
            return None
        return super().send_head()

    def list_directory(self, path):
        """不给目录列表：避免把 data、日志、脚本文件名暴露出去。"""
        self.send_error(HTTPStatus.NOT_FOUND)
        return None

    def log_message(self, format: str, *args) -> None:
        return

    def _send_json(self, status: int, payload: dict, cors: bool = False) -> None:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        if cors:
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type, X-AI-Chat-Token, X-AI-Chat-Workspace")
        self.end_headers()
        self.wfile.write(data)

    def _read_json(self) -> dict:
        length = int(self.headers.get("Content-Length", "0"))
        raw = self.rfile.read(length) if length else b"{}"
        try:
            value = json.loads(raw.decode("utf-8"))
            return value if isinstance(value, dict) else {}
        except (UnicodeDecodeError, json.JSONDecodeError):
            return {}

    def _sync_authorized(self) -> bool:
        return secrets.compare_digest(self.headers.get("X-AI-Chat-Token", ""), get_sync_token())

    def _workspace_dir(self) -> Path:
        """
        按浏览器区分数据目录：Chrome / Edge 各一份，互不覆盖。
        前端在每个 /api/data 请求里带 X-AI-Chat-Workspace。
        """
        workspace = re.sub(r"[^A-Za-z0-9_-]", "", self.headers.get("X-AI-Chat-Workspace") or "")[:32]
        return DATA_ROOT / "workspaces" / workspace if workspace else DATA_ROOT

    def _data_authorized(self) -> bool:
        """本机（桌面自己）免口令；局域网里的其他设备要带同步口令"""
        if self.client_address[0] in ("127.0.0.1", "::1"):
            return True
        return self._sync_authorized()

    def _handle_data_get(self, kind: str) -> None:
        if not self._data_authorized():
            self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "token invalid"}, True)
            return
        base = self._workspace_dir()
        if kind == 'images':
            key = parse_qs(urlparse(self.path).query).get('id', [''])[0]
            if key:
                meta = read_json_file(image_index(base, key))
                if not meta:
                    return self._send_json(404, {'error': '图片不存在'}, True)
                raw = image_file(base, meta).read_bytes()
                if hashlib.sha256(raw).hexdigest() != meta['sha256']:
                    return self._send_json(500, {'error': '图片校验失败'}, True)
                payload = {'meta': meta, 'data': base64.b64encode(raw).decode('ascii')}
            else:
                payload = {'images': list(load_kv_all(base / 'images' / 'index').values())}
        elif kind == 'kv':
            payload = {"kv": load_kv_all(base / "kv")}
        elif kind == "conversations":
            payload = {"conversations": load_conversations_all(base / "conversations")}
        else:
            payload = {
                "kv": load_kv_all(base / "kv"),
                "conversations": load_conversations_all(base / "conversations"),
            }
        payload['storageVersion'] = 2
        self._send_json(HTTPStatus.OK, payload, True)

    def _handle_data_post(self, kind: str) -> None:
        if not self._data_authorized():
            self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "token invalid"}, True)
            return
        payload = self._read_json()
        base = self._workspace_dir()
        kv_dir = base / "kv"
        conv_dir = base / "conversations"
        if kind == 'images':
            meta = payload.get('meta', {})
            key = meta.get('id')
            if not isinstance(key, str) or not key:
                return self._send_json(400, {'error':'缺少图片编号'}, True)
            index = image_index(base, key)
            if payload.get('remove'):
                if index.exists():
                    archive = base / 'trash' / 'images' / (secrets.token_hex(16) + '.json')
                    archive.parent.mkdir(parents=True, exist_ok=True)
                    os.replace(index, archive)
            else:
                try:
                    raw = base64.b64decode(payload.get('data', ''), validate=True)
                    if not raw or len(raw) > 64 * 1024 * 1024:
                        raise ValueError()
                except (ValueError, TypeError):
                    return self._send_json(400, {'error':'图片数据无效或超过 64 MB'}, True)
                meta['sha256'] = hashlib.sha256(raw).hexdigest()
                old = read_json_file(index)
                if old and old['sha256'] != meta['sha256']:
                    return self._send_json(409, {'error':'同编号图片内容不同，已保留原件'}, True)
                target = image_file(base, meta)
                target.parent.mkdir(parents=True, exist_ok=True)
                if not target.exists():
                    tmp = target.with_suffix('.tmp')
                    tmp.write_bytes(raw)
                    os.replace(tmp, target)
                write_json_atomic(index, meta)
        else:
            if payload.get('replace'):
                return self._send_json(409, {'error':'请升级客户端，已停用整库覆盖'}, True)
            upserts = payload.get('upserts', {})
            deletes = payload.get('deletes', [])
            expected = payload.get('expected', {})
            keys = set(upserts) | set(deletes)
            if any(not isinstance(k, str) or _safe_name(k) != k for k in keys):
                return self._send_json(400, {'error':'会话编号不合法'}, True)
            for key in keys:
                path = conv_dir / (key + '.json')
                old = read_json_file(path)
                if (path.exists() and not old) or (old != expected.get(key) and old != upserts.get(key)):
                    return self._send_json(409, {'error':'会话已在其他页面更新，请先导出当前内容再刷新'}, True)
                if key in upserts and upserts[key].get('id') != key:
                    return self._send_json(400, {'error':'会话编号不一致'}, True)
            if kind in ('kv', 'all'):
                for key, value in payload.get('kv', {}).items():
                    path = kv_dir / (_safe_name(key) + '.json')
                    if kind == 'kv' or not path.exists():
                        write_json_atomic(path, value)
            if kind in ('conversations', 'all'):
                if payload.get('backup') and keys:
                    snapshot = load_conversations_all(conv_dir)
                    # 目标端本来就没有会话时不要留下一个 {} 空备份
                    if snapshot:
                        write_json_atomic(base / 'backups' / (secrets.token_hex(16) + '.json'), snapshot)
                for key, conv in upserts.items():
                    write_json_atomic(conv_dir / (key + '.json'), conv)
                for key in deletes:
                    target = conv_dir / (key + '.json')
                    if target.exists():
                        archive = base / 'trash' / (secrets.token_hex(16) + '.json')
                        archive.parent.mkdir(parents=True, exist_ok=True)
                        os.replace(target, archive)
        self._send_json(200, {'ok': True}, True)

    def _handle_proxy(self) -> None:
        payload = self._read_json()
        target_url = payload.get("url", "")
        method = (payload.get("method") or "POST").upper()
        req_headers = payload.get("headers") or {}
        req_body = payload.get("body") or ""
        if not target_url:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "url is required"}, True)
            return
        parsed = urlparse(target_url)
        if parsed.scheme not in ("http", "https") or not parsed.hostname:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "only absolute http/https URLs are allowed"}, True)
            return
        if method not in ("GET", "POST", "PUT", "PATCH", "DELETE"):
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "unsupported proxy method"}, True)
            return
        host = parsed.hostname
        port = parsed.port or (443 if parsed.scheme == "https" else 80)
        path = parsed.path or "/"
        if parsed.query:
            path += "?" + parsed.query
        conn = http.client.HTTPSConnection(host, port, context=ssl.create_default_context(), timeout=120) if parsed.scheme == "https" else http.client.HTTPConnection(host, port, timeout=120)
        clean_headers = {k: v for k, v in req_headers.items() if k.lower() not in ("host", "content-length", "transfer-encoding", "connection")}
        try:
            conn.request(method, path, body=base64.b64decode(payload["bodyBase64"], validate=True) if payload.get("bodyBase64") else (req_body.encode("utf-8") if req_body else None), headers=clean_headers)
            resp = conn.getresponse()
            self.send_response(resp.status)
            for key, value in resp.headers.items():
                if key.lower() not in ("transfer-encoding", "content-length", "connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "upgrade"):
                    self.send_header(key, value)
            self.send_header("Access-Control-Allow-Origin", "*")
            self.end_headers()
            stream = getattr(resp, "read1", resp.read)
            while chunk := stream(1024):
                self.wfile.write(chunk)
                self.wfile.flush()
        except ConnectionError as exc:
            # 客户端主动断开（停止生成 / 关页面 / 切换会话）或上游中途掐断。
            # 这里必须覆盖整个 ConnectionError 家族：BrokenPipe、ConnectionReset 之外
            # 还有 WinError 10053 对应的 ConnectionAbortedError —— 只列前两个会漏掉它，
            # 掉到下面的兜底分支后会往已经断开的 socket 写响应，再抛一次异常。
            append_log({"kind": "proxy", "event": "stream_broken", "message": f"代理流式传输中断：{type(exc).__name__}: {exc}", "details": {"host": host, "url": target_url}})
        except Exception as exc:
            append_log({"kind": "proxy", "event": "failed", "message": f"代理请求失败：{type(exc).__name__}: {exc}", "details": {"host": host, "url": target_url, "method": method}})
            # 回错误也要防护：此时连接可能已经不可写，不能再让异常逸出
            try:
                if not self.wfile.closed:
                    self._send_json(HTTPStatus.BAD_GATEWAY, {"error": f"Proxy error: {exc}"}, True)
            except Exception:
                pass
        finally:
            conn.close()

    def do_OPTIONS(self) -> None:
        if urlparse(self.path).path in ("/api/proxy", "/api/logs", "/api/logs/clear", "/api/open-data-folder", "/api/data/all", "/api/data/kv", "/api/data/conversations", "/api/data/images"):
            self.send_response(HTTPStatus.NO_CONTENT)
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type, X-AI-Chat-Token, X-AI-Chat-Workspace")
            self.end_headers()
            return
        super().do_OPTIONS()

    def do_GET(self) -> None:
        path = urlparse(self.path).path
        if path == "/api/ping":
            self._send_json(HTTPStatus.OK, {"ok": True, "serverTime": now_iso()}, True)
            return
        if path == "/api/logs":
            self._send_json(HTTPStatus.OK, {"logs": load_logs()}, True)
            return
        if path in ("/api/data/all", "/api/data/kv", "/api/data/conversations", "/api/data/images"):
            with SYNC_LOCK:
                self._handle_data_get(path.rsplit('/', 1)[-1])
            return
        if path == "/api/data-folder":
            self._send_json(200, {'ok': True, 'path': str(DATA_ROOT), 'logs': str(LOG_DIR)}, True)
            return
        super().do_GET()
        if not path.startswith("/api/"):
            append_log({"kind": "access", "method": "GET", "path": path or "/", "client": self.client_address[0]})

    def do_POST(self) -> None:
        path = urlparse(self.path).path
        if path == "/api/proxy":
            self._handle_proxy()
            return
        if path in ("/api/data/all", "/api/data/kv", "/api/data/conversations", "/api/data/images"):
            with SYNC_LOCK:
                self._handle_data_post(path.rsplit('/', 1)[-1])
            return
        if path == "/api/logs":
            payload = self._read_json()
            entry = payload.get("entry")
            if not isinstance(entry, dict):
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": "entry must be an object"})
                return
            append_log({"kind": str(entry.get("kind", "operation"))[:30], "event": str(entry.get("event", "unknown"))[:80], "message": str(entry.get("message", ""))[:500], "details": entry.get("details", {}), "payload": entry.get("payload", {})})
            self._send_json(HTTPStatus.CREATED, {"ok": True}, True)
            return
        if path == "/api/logs/clear":
            LOG_DIR.mkdir(exist_ok=True)
            LOG_FILE.write_text("", encoding="utf-8")
            self._send_json(HTTPStatus.OK, {"ok": True}, True)
            return
        if path == "/api/open-data-folder":
            try:
                if os.name == "nt":
                    os.startfile(str(DATA_ROOT))
                elif os.name == "posix":
                    subprocess.Popen(["open" if sys.platform == "darwin" else "xdg-open", str(DATA_ROOT)])
                self._send_json(HTTPStatus.OK, {"ok": True, "path": str(DATA_ROOT)}, True)
            except (OSError, NameError) as exc:
                self._send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": str(exc), "path": str(DATA_ROOT)}, True)
            return
        self._send_json(HTTPStatus.NOT_FOUND, {"error": "not found"})

    def end_headers(self) -> None:
        self.send_header("Cache-Control", "no-store")
        super().end_headers()


def main() -> None:
    DATA_ROOT.mkdir(parents=True, exist_ok=True)
    port = int(os.environ.get("AI_CHAT_PORT", "5200"))
    address = ("0.0.0.0", port)
    server = ThreadingHTTPServer(address, ChatHandler)
    print(f"AI Chat server running at http://localhost:{port}")
    primary_ip, lan_ips = get_lan_ips()
    if primary_ip:
        print("\nRecommended phone sync address (your active network):")
        print(f"  http://{primary_ip}:{port}")
    if lan_ips:
        others = [ip for ip in lan_ips if ip != primary_ip]
        if others:
            print("\nOther addresses (usually VPN or virtual adapters; do not use unless needed):")
            for ip in others:
                print(f"  http://{ip}:{port}")
    else:
        print("\nNo LAN IPv4 address was detected. Check your Wi-Fi or Ethernet connection.")
    print("\nAndroid CORS proxy address: use the same LAN address above in model settings.")
    print(f"LAN sync token: {get_sync_token()}")
    print(f"Logs are saved to {LOG_FILE}")
    print(f"Data folder: {DATA_ROOT}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
