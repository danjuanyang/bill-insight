# -*- coding: utf-8 -*-
"""用户系统与鉴权：纯标准库实现，零依赖。

安全要点：
  - 密码用 PBKDF2-HMAC-SHA256 + 每用户随机盐，12 万次迭代，永不明文落库；
  - 会话令牌用 secrets.token_urlsafe(32)（256 位熵），带 7 天有效期；
  - 校验用 hmac.compare_digest 做常量时间比较，防时序侧信道；
  - 登录失败统一提示，不区分"用户名不存在"还是"密码错误"，防用户枚举。
"""
import base64
import hashlib
import hmac
import os
import re
import secrets
import sqlite3
from datetime import datetime, timedelta

from .store import connect

ITERATIONS = 120_000
SESSION_DAYS = 7
USERNAME_RE = re.compile(r"^[A-Za-z0-9_]{3,20}$")

SCHEMA = """
CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  username      TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  created_at    TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token      TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
"""


def init_auth_db():
    with connect() as conn:
        conn.executescript(SCHEMA)


# ---------------------------------------------------------------- 密码哈希

def _hash_password(password: str, salt: bytes = None) -> str:
    salt = salt or os.urandom(16)
    dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, ITERATIONS)
    return "pbkdf2_sha256$%d$%s$%s" % (
        ITERATIONS,
        base64.b64encode(salt).decode("ascii"),
        base64.b64encode(dk).decode("ascii"),
    )


def _verify_password(password: str, encoded: str) -> bool:
    try:
        algo, iters, salt_b64, hash_b64 = encoded.split("$")
        if algo != "pbkdf2_sha256":
            return False
        salt = base64.b64decode(salt_b64)
        expected = base64.b64decode(hash_b64)
        actual = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, int(iters))
        return hmac.compare_digest(actual, expected)
    except (ValueError, TypeError):
        return False


# ---------------------------------------------------------------- 用户名校验

def validate_username(username: str) -> tuple:
    """返回 (规范用户名或 None, 错误信息或 None)。"""
    name = (username or "").strip()
    if not USERNAME_RE.fullmatch(name):
        return None, "用户名需为 3-20 位字母、数字或下划线"
    return name, None


def validate_password(password: str) -> tuple:
    pwd = password or ""
    if len(pwd) < 8:
        return None, "密码至少 8 位"
    return pwd, None


# ---------------------------------------------------------------- 注册 / 登录 / 会话

def register(username: str, password: str) -> tuple:
    """成功返回 (user dict, None)；失败返回 (None, 错误信息)。"""
    name, err = validate_username(username)
    if err:
        return None, err
    pwd, err = validate_password(password)
    if err:
        return None, err
    user_id = "u_" + secrets.token_hex(8)
    now = datetime.now().isoformat(timespec="seconds")
    conn = connect()
    try:
        try:
            conn.execute(
                "INSERT INTO users (id, username, password_hash, created_at) VALUES (?,?,?,?)",
                (user_id, name, _hash_password(pwd), now),
            )
            conn.commit()
        except sqlite3.IntegrityError:
            return None, "用户名已被占用"
    finally:
        conn.close()
    return {"id": user_id, "username": name}, None


def login(username: str, password: str) -> tuple:
    """成功返回 (user dict, token, None)；失败返回 (None, None, 错误信息)。"""
    name = (username or "").strip()
    pwd = password or ""
    conn = connect()
    try:
        row = conn.execute("SELECT * FROM users WHERE username = ?", (name,)).fetchone()
    finally:
        conn.close()
    # 统一错误提示，防止枚举用户名
    generic = "用户名或密码错误"
    if not row or not _verify_password(pwd, row["password_hash"]):
        return None, None, generic
    token = issue_token(row["id"])
    return {"id": row["id"], "username": row["username"]}, token, None


def issue_token(user_id: str) -> str:
    token = secrets.token_urlsafe(32)
    now = datetime.now()
    conn = connect()
    try:
        conn.execute(
            "INSERT INTO sessions (token, user_id, created_at, expires_at) VALUES (?,?,?,?)",
            (token, user_id, now.isoformat(timespec="seconds"),
             (now + timedelta(days=SESSION_DAYS)).isoformat(timespec="seconds")),
        )
        conn.commit()
    finally:
        conn.close()
    return token


def user_from_token(token: str) -> dict:
    """校验 token，返回 user dict；无效/过期返回 None。"""
    if not token:
        return None
    conn = connect()
    try:
        row = conn.execute(
            """SELECT u.id, u.username, s.expires_at
               FROM sessions s JOIN users u ON u.id = s.user_id
               WHERE s.token = ?""",
            (token,),
        ).fetchone()
        if not row:
            return None
        try:
            expires = datetime.fromisoformat(row["expires_at"])
        except ValueError:
            return None
        if datetime.now() >= expires:
            conn.execute("DELETE FROM sessions WHERE token = ?", (token,))
            conn.commit()
            return None
        return {"id": row["id"], "username": row["username"]}
    finally:
        conn.close()


def logout(token: str):
    if not token:
        return
    conn = connect()
    try:
        conn.execute("DELETE FROM sessions WHERE token = ?", (token,))
        conn.commit()
    finally:
        conn.close()
