# -*- coding: utf-8 -*-
"""账单显微镜 · 零依赖后端（Python 标准库即可跑，不需要 pip install 任何东西）

    python app.py            # 默认 http://127.0.0.1:8848
    python app.py --port 9000

路由：
    GET  /                     H5 页面
    POST /api/upload           原始字节上传（文件名放在 X-File-Name，URL 编码）
    POST /api/demo             载入内置示例账单
    GET  /api/dashboard        聚合看板数据
    GET  /api/records          明细分页
    GET  /api/coverage         已导入批次
    GET  /api/persona          消费人格
    GET  /api/share/data       分享卡片用的脱敏聚合数据
    POST /api/share/snapshot   提交卡片PNG，生成脱敏快照页
    GET  /s/<id>.html          公开脱敏快照页（无需登录）
    POST /api/reset            清空数据
"""
import argparse
import base64
import binascii
import html as html_lib
import json
import os
import re
import sys
import threading
import time
import traceback
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs, unquote

BASE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, BASE)

from core import analytics, store, auth          # noqa: E402
from core.parse import parse_bill                # noqa: E402

WEB_DIR = os.path.join(BASE, "web")
SAMPLE_DIR = os.path.join(BASE, "samples")
SHARE_DIR = os.path.join(BASE, "shared")  # 公开脱敏快照页存放目录
MAX_UPLOAD = 32 * 1024 * 1024
MAX_SHARE_IMAGE = 8 * 1024 * 1024  # 快照卡片图片上限 8MB

MIME = {
    ".html": "text/html; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".svg": "image/svg+xml",
    ".json": "application/json; charset=utf-8",
    ".png": "image/png",
    ".ico": "image/x-icon",
}

_lock = threading.Lock()


class Handler(BaseHTTPRequestHandler):
    server_version = "BillInsight/1.0"

    def log_message(self, fmt, *args):  # 精简日志
        sys.stderr.write("[%s] %s\n" % (self.log_date_time_string(), fmt % args))

    # ------------------------------------------------------------ 基础响应
    def _send(self, code: int, body: bytes, ctype: str, cache: str = "no-store"):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", cache)
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _json(self, data, code: int = 200):
        body = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self._send(code, body, "application/json; charset=utf-8")

    def _error(self, msg: str, code: int = 400):
        self._json({"ok": False, "error": msg}, code)

    def _bearer_token(self) -> str:
        header = self.headers.get("Authorization", "")
        if header.startswith("Bearer "):
            return header[7:].strip()
        return ""

    def _current_user(self):
        """返回当前登录用户 dict；无效 token 返回 None 并回 401。"""
        user = auth.user_from_token(self._bearer_token())
        if not user:
            self._error("未登录或登录已过期，请重新登录", 401)
            return None
        return user

    def _json_body(self) -> dict:
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0:
            return {}
        try:
            body = json.loads(self.rfile.read(length).decode("utf-8"))
            return body if isinstance(body, dict) else {}
        except (ValueError, UnicodeDecodeError):
            return {}

    # ------------------------------------------------------------ 分享快照
    @staticmethod
    def _snapshot_html(image_b64: str, title: str, byline: str, disclaimer: str) -> str:
        """生成自包含的脱敏快照页：只有卡片图片与文字，无任何脚本或原始数据。"""
        esc = html_lib.escape
        title = esc(title or "我的消费画像")[:60]
        byline = esc(byline or "")[:60]
        disclaimer = esc(disclaimer or "")[:120]
        return (
            "<!DOCTYPE html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\">"
            "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">"
            "<meta name=\"robots\" content=\"noindex, nofollow\">"
            "<title>" + title + " · 消费分享卡</title>"
            "<style>"
            "*{box-sizing:border-box}body{margin:0;min-height:100vh;display:flex;align-items:center;"
            "justify-content:center;background:#f5f8f7;font-family:-apple-system,BlinkMacSystemFont,"
            "'PingFang SC','Microsoft YaHei',sans-serif;padding:24px}"
            ".wrap{width:100%;max-width:420px}.card{background:#fff;border-radius:16px;overflow:hidden;"
            "box-shadow:0 12px 40px -20px rgba(15,118,110,.4)}"
            ".card img{width:100%;display:block}.foot{text-align:center;color:#52605f;font-size:12px;"
            "line-height:1.7;margin-top:16px}.tag{display:inline-block;color:#0f766e;font-weight:600}"
            "</style></head><body><div class=\"wrap\"><div class=\"card\">"
            "<img alt=\"消费分享卡片\" src=\"data:image/png;base64," + image_b64 + "\">"
            "</div><div class=\"foot\"><span class=\"tag\">账单显微镜</span> · " + title +
            ((" · " + byline) if byline else "") + "<br>" + disclaimer + "</div></div></body></html>"
        )

    def _serve_shared(self, name: str):
        # 仅允许 uuid hex 文件名，杜绝路径穿越
        if not re.fullmatch(r"[0-9a-f]{32}\.html", name):
            return self._error("快照不存在", 404)
        full = os.path.join(SHARE_DIR, name)
        if not os.path.isfile(full):
            return self._error("快照不存在", 404)
        with open(full, "rb") as fh:
            body = fh.read()
        # 公开快照可缓存，避免每次回源
        self._send(200, body, "text/html; charset=utf-8", cache="public, max-age=86400")

    def _handle_share_snapshot(self):
        """接收前端渲染好的脱敏卡片 PNG，生成可公开访问的静态快照页。

        安全边界：后端只接受 PNG 图片与文案，不接触任何账单明细；
        卡片内容由前端按脱敏口径绘制，后端仅校验图片格式与体积。
        """
        user = self._current_user()
        if not user:
            return None
        body = self._json_body()
        image = body.get("image", "")
        prefix = "data:image/png;base64,"
        if not image.startswith(prefix):
            return self._error("卡片图片格式不正确", 400)
        raw_b64 = image[len(prefix):]
        if len(raw_b64) > MAX_SHARE_IMAGE * 2:  # base64 膨胀约 4/3，留余量
            return self._error("卡片图片过大", 413)
        try:
            img_bytes = base64.b64decode(raw_b64, validate=True)
        except (binascii.Error, ValueError):
            return self._error("卡片图片解码失败", 400)
        if not img_bytes.startswith(b"\x89PNG\r\n\x1a\n"):
            return self._error("卡片图片不是有效 PNG", 400)
        if len(img_bytes) > MAX_SHARE_IMAGE:
            return self._error("卡片图片过大", 413)

        sid = uuid.uuid4().hex
        filename = sid + ".html"
        page = self._snapshot_html(
            raw_b64,
            body.get("title", "我的消费画像"),
            body.get("byline", ""),
            body.get("disclaimer", ""),
        )
        os.makedirs(SHARE_DIR, exist_ok=True)
        with open(os.path.join(SHARE_DIR, filename), "w", encoding="utf-8") as fh:
            fh.write(page)
        # 返回相对路径，前端用 window.location.origin 拼绝对地址，
        # 本机访问与公网部署（若用户自行发布）都能正确生成二维码
        return self._json({
            "ok": True,
            "data": {
                "id": sid,
                "path": "/s/" + filename,
                "created_at": int(time.time()),
            },
        })

    # ------------------------------------------------------------ 路由
    def do_GET(self):
        parsed = urlparse(self.path)
        path = parsed.path
        qs = parse_qs(parsed.query)
        try:
            if path in ("/", "/index.html"):
                return self._serve_file("index.html")
            if path.startswith("/web/"):
                return self._serve_file(path[5:])
            if path.startswith("/s/"):
                return self._serve_shared(path[3:])
            if path == "/api/auth/me":
                user = self._current_user()
                return self._json({"ok": True, "data": user}) if user else None
            if path in ("/api/dashboard", "/api/records", "/api/coverage",
                        "/api/subscriptions", "/api/anomalies", "/api/persona",
                        "/api/share/data"):
                user = self._current_user()
                if not user:
                    return None
            if path == "/api/dashboard":
                return self._json(
                    {
                        "ok": True,
                        "data": analytics.dashboard(
                            qs.get("platform", ["all"])[0],
                            qs.get("month", ["all"])[0],
                            qs.get("scope", ["consume"])[0],
                            user_id=user["id"],
                        ),
                    }
                )
            if path == "/api/records":
                return self._json(
                    {
                        "ok": True,
                        "data": analytics.records(
                            qs.get("platform", ["all"])[0],
                            qs.get("month", ["all"])[0],
                            qs.get("scope", ["consume"])[0],
                            qs.get("category", ["all"])[0],
                            qs.get("q", [""])[0],
                            qs.get("page", ["1"])[0],
                            qs.get("size", ["50"])[0],
                            user_id=user["id"],
                        ),
                    }
                )
            if path == "/api/coverage":
                return self._json({"ok": True, "data": store.coverage(user["id"])})
            if path == "/api/subscriptions":
                return self._json({"ok": True, "data": analytics.subscriptions(user["id"])})
            if path == "/api/anomalies":
                return self._json({"ok": True, "data": analytics.anomalies(user["id"])})
            if path == "/api/persona":
                return self._json({"ok": True, "data": analytics.persona(user["id"])})
            if path == "/api/share/data":
                return self._json({"ok": True, "data": analytics.share_data(user["id"])})
            return self._error("没有这个页面", 404)
        except Exception as exc:  # noqa: BLE001
            traceback.print_exc()
            return self._error("服务端出错了：%s" % exc, 500)

    def do_POST(self):
        parsed = urlparse(self.path)
        try:
            if parsed.path == "/api/auth/register":
                body = self._json_body()
                user, err = auth.register(body.get("username", ""), body.get("password", ""))
                if err:
                    return self._error(err, 409)
                return self._json({"ok": True, "data": user})
            if parsed.path == "/api/auth/login":
                body = self._json_body()
                user, token, err = auth.login(body.get("username", ""), body.get("password", ""))
                if err:
                    return self._error(err, 401)
                return self._json({"ok": True, "data": {"user": user, "token": token}})
            if parsed.path == "/api/auth/logout":
                auth.logout(self._bearer_token())
                return self._json({"ok": True, "data": {"logout": True}})
            if parsed.path == "/api/share/snapshot":
                return self._handle_share_snapshot()
            if parsed.path in ("/api/upload", "/api/demo", "/api/reset"):
                user = self._current_user()
                if not user:
                    return None
                self._user = user
            if parsed.path == "/api/upload":
                return self._handle_upload()
            if parsed.path == "/api/demo":
                return self._handle_demo()
            if parsed.path == "/api/reset":
                store.reset(self._user["id"])
                return self._json({"ok": True, "data": {"reset": True}})
            return self._error("没有这个接口", 404)
        except Exception as exc:  # noqa: BLE001
            traceback.print_exc()
            return self._error("服务端出错了：%s" % exc, 500)

    # ------------------------------------------------------------ 静态文件
    def _serve_file(self, rel: str):
        rel = rel.replace("\\", "/").lstrip("/")
        full = os.path.normpath(os.path.join(WEB_DIR, rel))
        if not full.startswith(WEB_DIR) or not os.path.isfile(full):
            return self._error("文件不存在", 404)
        ext = os.path.splitext(full)[1].lower()
        with open(full, "rb") as fh:
            body = fh.read()
        cache = "no-store"  # 便于迭代后立即生效，避免浏览器缓存旧前端
        self._send(200, body, MIME.get(ext, "application/octet-stream"), cache)

    # ------------------------------------------------------------ 上传
    def _handle_upload(self):
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0:
            return self._error("空文件")
        if length > MAX_UPLOAD:
            return self._error("文件太大（上限 32MB）", 413)

        raw_name = self.headers.get("X-File-Name") or "bill"
        filename = unquote(raw_name)
        data = self.rfile.read(length)

        try:
            parsed = parse_bill(data, filename)
        except ValueError as exc:
            return self._error("%s：%s" % (filename, exc), 422)
        except Exception as exc:  # noqa: BLE001
            traceback.print_exc()
            return self._error("%s 解析失败：%s" % (filename, exc), 422)

        with _lock:
            receipt = store.insert_records(filename, parsed, self._user["id"])

        return self._json({"ok": True, "data": receipt})

    # ------------------------------------------------------------ 示例数据
    def _handle_demo(self):
        files = [
            ("微信支付账单(20240101-20240630).csv", "wechat"),
            ("微信支付账单(20240701-20241231).xlsx", "wechat"),
            ("alipay_record_20240401_20241231.csv", "alipay"),
        ]
        receipts = []
        with _lock:
            for name, _ in files:
                path = os.path.join(SAMPLE_DIR, name)
                if not os.path.isfile(path):
                    continue
                with open(path, "rb") as fh:
                    data = fh.read()
                try:
                    parsed = parse_bill(data, name)
                    receipts.append(store.insert_records(name, parsed, self._user["id"]))
                except Exception as exc:  # noqa: BLE001
                    receipts.append({"filename": name, "error": str(exc)})
        if not receipts:
            return self._error("示例账单还没生成，先跑 python tools/make_samples.py", 500)
        return self._json(
            {"ok": True, "data": {"receipts": receipts,
                                  "coverage": store.coverage(self._user["id"])}}
        )


def main():
    ap = argparse.ArgumentParser(description="账单显微镜")
    ap.add_argument("--port", type=int, default=8848)
    ap.add_argument("--host", default="127.0.0.1")
    args = ap.parse_args()

    store.init_db()
    auth.init_auth_db()
    os.makedirs(SHARE_DIR, exist_ok=True)
    httpd = ThreadingHTTPServer((args.host, args.port), Handler)
    print("账单显微镜已启动 → http://%s:%d   (Ctrl+C 停止)" % (args.host, args.port))
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n已停止")


if __name__ == "__main__":
    main()
