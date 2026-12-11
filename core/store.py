# -*- coding: utf-8 -*-
"""SQLite 存储：以「平台 + 交易单号」做幂等去重。

为什么不是每次上传都重算？因为账单是"按月导出、跨年要拼"的——
同一笔交易很可能出现在两份文件里（用户导出区间有重叠）。
调研里那些工具最常见的翻车点就是重复计数，我们直接从存储层堵死：
同一平台同一交易单号，第二次进来直接被忽略，并在上传回执里告诉你"忽略 N 笔重复"。
"""
import hashlib
import os
import sqlite3
from datetime import datetime

from . import classify

DB_PATH = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "data", "bills.db")

SCHEMA = """
CREATE TABLE IF NOT EXISTS txs (
    id              TEXT PRIMARY KEY,
    user_id         TEXT,
    batch_id        TEXT,
    platform        TEXT NOT NULL,
    ts              TEXT NOT NULL,
    month           TEXT NOT NULL,
    weekday         INTEGER NOT NULL,
    hour            INTEGER NOT NULL,
    type            TEXT,
    counterparty    TEXT,
    product         TEXT,
    direction       TEXT NOT NULL,
    amount          REAL NOT NULL,
    method          TEXT,
    status          TEXT,
    order_no        TEXT,
    merchant_no     TEXT,
    remark          TEXT,
    refunded_amount REAL DEFAULT 0,
    is_refund       INTEGER DEFAULT 0,
    category        TEXT,
    category_reason TEXT,
    merchant        TEXT,
    raw             TEXT,
    created_at      TEXT
);
CREATE INDEX IF NOT EXISTS idx_txs_month ON txs(month);
CREATE INDEX IF NOT EXISTS idx_txs_platform ON txs(platform);
CREATE INDEX IF NOT EXISTS idx_txs_category ON txs(category);
CREATE TABLE IF NOT EXISTS batches (
    id         TEXT PRIMARY KEY,
    user_id    TEXT,
    filename   TEXT,
    platform   TEXT,
    total      INTEGER,
    inserted   INTEGER,
    duplicated INTEGER,
    created_at TEXT
);
"""

# 兼容旧库：已有表缺列时补上（用户选了"清空重来"，但保险起见保留迁移路径）
_MIGRATIONS = (
    "ALTER TABLE txs ADD COLUMN user_id TEXT",
    "ALTER TABLE batches ADD COLUMN user_id TEXT",
)


def _migrate(conn):
    for sql in _MIGRATIONS:
        try:
            conn.execute(sql)
        except sqlite3.OperationalError:
            pass  # 列已存在


def connect():
    os.makedirs(os.path.dirname(DB_PATH), exist_ok=True)
    conn = sqlite3.connect(DB_PATH, timeout=15)
    conn.row_factory = sqlite3.Row
    return conn


def init_db():
    with connect() as conn:
        conn.executescript(SCHEMA)
        _migrate(conn)
        # 索引依赖 user_id 列，必须在迁移补列之后创建
        conn.execute("CREATE INDEX IF NOT EXISTS idx_txs_user ON txs(user_id)")


def make_id(rec: dict, user_id: str = "") -> str:
    """用户 + 平台 + 交易单号；没有单号时退化成内容指纹（时间+金额+商户+商品）。
    用户维度进主键，保证两个用户导入同一笔交易互不冲突、互不覆盖。"""
    uid = user_id or "legacy"
    order_no = (rec.get("order_no") or "").strip()
    if order_no and order_no not in ("", "/", "-"):
        return "%s:%s:%s" % (uid, rec["platform"], order_no)
    fingerprint = "|".join(
        str(rec.get(k) or "") for k in ("ts", "amount", "counterparty", "product", "direction")
    )
    return "%s:%s:h:%s" % (uid, rec["platform"],
                           hashlib.sha1(fingerprint.encode("utf-8")).hexdigest()[:20])


def insert_records(filename: str, parsed: dict, user_id: str = "") -> dict:
    """写入一批解析结果，返回回执（新增/重复/分类分布）。"""
    records = parsed["records"]
    uid = user_id or "legacy"
    batch_id = hashlib.sha1(
        ("%s|%s|%s|%s" % (uid, filename, parsed["platform"],
                          datetime.now().isoformat())).encode("utf-8")
    ).hexdigest()[:12]

    inserted, duplicated = 0, 0
    cat_count = {}
    now = datetime.now().isoformat(timespec="seconds")

    conn = connect()
    try:
        cur = conn.cursor()
        for rec in records:
            category, reason = classify.classify(rec)
            ts = datetime.fromisoformat(rec["ts"])
            row = (
                make_id(rec, uid),
                uid,
                batch_id,
                rec["platform"],
                rec["ts"],
                ts.strftime("%Y-%m"),
                ts.isoweekday(),
                ts.hour,
                rec.get("type", ""),
                rec.get("counterparty", ""),
                rec.get("product", ""),
                rec["direction"],
                float(rec["amount"]),
                rec.get("method", ""),
                rec.get("status", ""),
                rec.get("order_no", ""),
                rec.get("merchant_no", ""),
                rec.get("remark", ""),
                float(rec.get("refunded_amount") or 0),
                1 if rec.get("is_refund") else 0,
                category,
                reason,
                classify.clean_merchant(rec.get("counterparty", "")),
                rec.get("raw", ""),
                now,
            )
            cur.execute(
                """INSERT OR IGNORE INTO txs (id, user_id, batch_id, platform, ts, month, weekday, hour,
                   type, counterparty, product, direction, amount, method, status, order_no,
                   merchant_no, remark, refunded_amount, is_refund, category, category_reason,
                   merchant, raw, created_at)
                   VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                row,
            )
            if cur.rowcount == 1:
                inserted += 1
                if rec["direction"] != "neutral":
                    cat_count[category] = cat_count.get(category, 0) + 1
            else:
                duplicated += 1

        cur.execute(
            "INSERT INTO batches (id, user_id, filename, platform, total, inserted, duplicated, created_at) VALUES (?,?,?,?,?,?,?,?)",
            (batch_id, uid, filename, parsed["platform"], len(records), inserted, duplicated, now),
        )
        conn.commit()
    finally:
        conn.close()

    top_cats = sorted(cat_count.items(), key=lambda kv: -kv[1])[:5]
    return {
        "batch_id": batch_id,
        "filename": filename,
        "platform": parsed["platform"],
        "total": len(records),
        "inserted": inserted,
        "duplicated": duplicated,
        "warnings": parsed.get("warnings", []),
        "top_categories": [{"category": c, "count": n} for c, n in top_cats],
    }


def reset(user_id: str = None):
    """清空账单。传 user_id 只清该用户；不传则清全部（仅供运维/迁移用）。"""
    conn = connect()
    try:
        if user_id:
            conn.execute("DELETE FROM txs WHERE user_id = ?", (user_id,))
            conn.execute("DELETE FROM batches WHERE user_id = ?", (user_id,))
        else:
            conn.execute("DELETE FROM txs")
            conn.execute("DELETE FROM batches")
        conn.commit()
    finally:
        conn.close()


def coverage(user_id: str = None) -> dict:
    """批次覆盖统计。传 user_id 时只统计该用户的数据。"""
    where = " WHERE user_id = ?" if user_id else ""
    params = (user_id,) if user_id else ()
    conn = connect()
    try:
        row = conn.execute(
            "SELECT COUNT(*) n, MIN(ts) a, MAX(ts) b FROM txs" + where, params
        ).fetchone()
        platforms = [
            dict(r)
            for r in conn.execute(
                "SELECT platform, COUNT(*) n FROM txs" + where + " GROUP BY platform", params
            ).fetchall()
        ]
        batches = [
            dict(r)
            for r in conn.execute(
                "SELECT filename, platform, total, inserted, duplicated, created_at FROM batches"
                + where + " ORDER BY created_at DESC LIMIT 20", params
            ).fetchall()
        ]
    finally:
        conn.close()
    return {
        "count": row["n"],
        "first": row["a"],
        "last": row["b"],
        "platforms": platforms,
        "batches": batches,
    }
