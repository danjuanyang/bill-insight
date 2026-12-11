# -*- coding: utf-8 -*-
"""聚合统计层：所有口径在这里一次算清，前端只负责画。

三条口径反复被强调，因为它们决定了数字对不对：
  1. 支出 = 收/支 为「支出」的金额合计（毛额）。
  2. 退款单独拎出来：能拿到「成功退款」列就用列，否则用退款流水行。
  3. 净支出 = 毛支出 - 退款。这是主口径，也是和"支付宝官方已扣退款"能对上的那个数。
  4. 不计收支（还款/理财申赎/收支互转）永远不进气，只作「资金流转」展示。
"""
import sqlite3
import statistics
from collections import defaultdict
from datetime import datetime

from .store import connect
from .classify import NON_CONSUME, ALL_CATEGORIES

WEEKDAY_LABEL = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"]
WEEKDAY_LABEL_SUN_FIRST = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"]


def _where(platform: str, month: str, scope: str, extra: str = "", user_id: str = None) -> tuple:
    clauses = ["1=1"]
    params = []
    if user_id:
        clauses.append("user_id = ?")
        params.append(user_id)
    if platform in ("wechat", "alipay"):
        clauses.append("platform = ?")
        params.append(platform)
    if month and month != "all":
        clauses.append("month = ?")
        params.append(month)
    if scope == "consume":
        # 口径只约束"支出"：收入、退款、资金流转永远不被类目口径过滤掉，
        # 否则工资会被当成"人情往来"一起剃掉，收入永远显示 0。
        clauses.append(
            "(direction <> 'expense' OR category NOT IN (%s))" % ",".join("?" * len(NON_CONSUME))
        )
        params.extend(NON_CONSUME)
    if extra:
        clauses.append(extra)
    return " AND ".join(clauses), params


# 退款金额表达式：两套机制并存也不重复扣
#   微信：退款是独立"收入"流水行，没有退款列；
#   支付宝：旧版有「成功退款（元）」列，没有独立退款行。
# 万一某天两边都有，用商户单号匹配到的（列>0 的）那笔做闸门，退款行不再重复计入。
REFUND_EXPR = """(
  SUM(CASE WHEN direction='expense' THEN refunded_amount ELSE 0 END)
  + SUM(CASE WHEN is_refund=1 AND NOT EXISTS (
        SELECT 1 FROM txs e
        WHERE e.platform = txs.platform AND e.direction='expense'
          AND (e.user_id IS txs.user_id OR e.user_id = txs.user_id)
          AND e.refunded_amount > 0 AND e.merchant_no <> ''
          AND e.merchant_no = txs.merchant_no
     ) THEN amount ELSE 0 END)
)"""


def dashboard(platform: str = "all", month: str = "all", scope: str = "consume", user_id: str = None) -> dict:
    conn = connect()
    try:
        return _dashboard(conn, platform, month, scope, user_id)
    finally:
        conn.close()


def _dashboard(conn: sqlite3.Connection, platform: str, month: str, scope: str, user_id: str = None) -> dict:
    where, params = _where(platform, month, scope, user_id=user_id)

    row = conn.execute(
        """
        SELECT
          SUM(CASE WHEN direction='expense' THEN amount ELSE 0 END) AS gross,
          SUM(CASE WHEN direction='income' AND is_refund=0 THEN amount ELSE 0 END) AS income,
          SUM(CASE WHEN direction='neutral' THEN amount ELSE 0 END) AS neutral,
          %s AS refund,
          SUM(CASE WHEN direction IN ('expense','income') THEN 1 ELSE 0 END) AS cnt,
          MIN(ts) AS first_ts, MAX(ts) AS last_ts
        FROM txs WHERE %s
        """
        % (REFUND_EXPR, where),
        params,
    ).fetchone()

    gross = round(row["gross"] or 0, 2)
    refund = round(row["refund"] or 0, 2)
    income = round(row["income"] or 0, 2)
    neutral = round(row["neutral"] or 0, 2)
    net = round(gross - refund, 2)
    cnt = row["cnt"] or 0

    days = 1
    if row["first_ts"] and row["last_ts"]:
        try:
            d1 = datetime.fromisoformat(row["first_ts"])
            d2 = datetime.fromisoformat(row["last_ts"])
            days = max((d2 - d1).days + 1, 1)
        except ValueError:
            days = 1

    # ---------------- 月度趋势
    months = []
    for r in conn.execute(
        """
        SELECT month,
          SUM(CASE WHEN direction='expense' THEN amount ELSE 0 END) AS gross,
          SUM(CASE WHEN direction='income' AND is_refund=0 THEN amount ELSE 0 END) AS income,
          %s AS refund,
          SUM(CASE WHEN direction='expense' THEN 1 ELSE 0 END) AS cnt
        FROM txs WHERE %s GROUP BY month ORDER BY month
        """
        % (REFUND_EXPR, where),
        params,
    ).fetchall():
        g = round(r["gross"] or 0, 2)
        rf = round(r["refund"] or 0, 2)
        months.append(
            {
                "month": r["month"],
                "expense": round(g - rf, 2),
                "gross": g,
                "refund": rf,
                "income": round(r["income"] or 0, 2),
                "count": r["cnt"] or 0,
            }
        )

    # ---------------- 类目
    cat_rows = conn.execute(
        """
        SELECT category, SUM(amount) AS amt, COUNT(*) AS cnt
        FROM txs WHERE %s AND direction='expense' GROUP BY category ORDER BY amt DESC
        """
        % where,
        params,
    ).fetchall()
    cat_total = sum(r["amt"] or 0 for r in cat_rows) or 1
    categories = [
        {
            "category": r["category"],
            "amount": round(r["amt"], 2),
            "count": r["cnt"],
            "ratio": round((r["amt"] or 0) / cat_total, 4),
        }
        for r in cat_rows
    ]

    # ---------------- 时段 / 星期 / 热力图
    hours = [0.0] * 24
    hour_cnt = [0] * 24
    weekdays = [0.0] * 7
    heat = [[0.0] * 24 for _ in range(7)]
    heat_cnt = [[0] * 24 for _ in range(7)]
    for r in conn.execute(
        "SELECT hour, weekday, SUM(amount) s, COUNT(*) c FROM txs WHERE %s AND direction='expense' GROUP BY hour, weekday" % where,
        params,
    ).fetchall():
        h, w, s, c = r["hour"], r["weekday"], r["s"] or 0, r["c"]
        hours[h] += s
        hour_cnt[h] += c
        weekdays[w - 1] += s
        heat[w - 1][h] += s
        heat_cnt[w - 1][h] += c

    # ---------------- 商家 Top
    merchants = [
        {"merchant": r["merchant"] or r["counterparty"] or "未知商户", "amount": round(r["amt"], 2), "count": r["cnt"]}
        for r in conn.execute(
            """
            SELECT merchant, counterparty, SUM(amount) amt, COUNT(*) cnt
            FROM txs WHERE %s AND direction='expense' AND amount > 0
            GROUP BY merchant ORDER BY amt DESC LIMIT 10
            """
            % where,
            params,
        ).fetchall()
    ]

    # ---------------- 平台分布
    platforms = [
        {"platform": r["platform"], "amount": round(r["amt"], 2), "count": r["cnt"]}
        for r in conn.execute(
            "SELECT platform, SUM(amount) amt, COUNT(*) cnt FROM txs WHERE %s AND direction='expense' GROUP BY platform" % where,
            params,
        ).fetchall()
    ]

    # ---------------- 日粒度（日历热图）
    daily = [
        {"date": r["d"], "amount": round(r["amt"], 2)}
        for r in conn.execute(
            "SELECT substr(ts,1,10) d, SUM(amount) amt FROM txs WHERE %s AND direction='expense' GROUP BY d ORDER BY d" % where,
            params,
        ).fetchall()
    ]

    # ---------------- 单笔 Top
    top_tx = [
        {
            "ts": r["ts"],
            "counterparty": r["counterparty"],
            "product": r["product"],
            "category": r["category"],
            "amount": round(r["amount"], 2),
            "platform": r["platform"],
        }
        for r in conn.execute(
            """SELECT ts, counterparty, product, category, amount, platform
               FROM txs WHERE %s AND direction='expense' ORDER BY amount DESC LIMIT 5""" % where,
            params,
        ).fetchall()
    ]

    # 当月/全量可选月份清单（不受月份筛选影响，用于顶部 chips）
    av_months = []
    av_sql = """SELECT month,
             SUM(CASE WHEN direction='expense' THEN amount ELSE 0 END) gross,
             SUM(CASE WHEN direction='expense' THEN 1 ELSE 0 END) cnt
           FROM txs"""
    av_args = ()
    if user_id:
        av_sql += " WHERE user_id = ?"
        av_args = (user_id,)
    av_sql += " GROUP BY month ORDER BY month"
    for r in conn.execute(av_sql, av_args).fetchall():
        av_months.append({"month": r["month"], "gross": round(r["gross"] or 0, 2), "count": r["cnt"]})

    insights = _insights(months, categories, hours, weekdays, net, cnt, top_tx)

    return {
        "calibre": {
            "scope": scope,
            "platform": platform,
            "month": month,
            "gross": gross,
            "refund": refund,
            "income": income,
            "neutral": neutral,
            "net": net,
        },
        "summary": {
            "net_expense": net,
            "gross_expense": gross,
            "refund": refund,
            "income": income,
            "neutral": neutral,
            "balance": round(income - net, 2),
            "count": cnt,
            "days": days,
            "avg_day": round(net / days, 2),
            "avg_tx": round(net / cnt, 2) if cnt else 0,
            "first_ts": row["first_ts"],
            "last_ts": row["last_ts"],
        },
        "months": months,
        "available_months": av_months,
        "categories": categories,
        "hours": [round(x, 2) for x in hours],
        "hour_counts": hour_cnt,
        "weekdays": [round(x, 2) for x in weekdays],
        "weekday_labels": WEEKDAY_LABEL,
        "heatmap": [[round(x, 2) for x in row] for row in heat],
        "heatmap_counts": heat_cnt,
        "merchants": merchants,
        "platforms": platforms,
        "daily": daily,
        "top_transactions": top_tx,
        "insights": insights,
    }


def _insights(months, categories, hours, weekdays, net, cnt, top_tx) -> list:
    out = []
    if categories:
        top = categories[0]
        out.append(
            {
                "icon": "chart",
                "title": "最大支出类目",
                "value": top["category"],
                "desc": "¥%s · 占 %.1f%%" % (_fmt(top["amount"]), top["ratio"] * 100),
            }
        )
    if any(hours):
        peak = max(range(24), key=lambda h: hours[h])
        bucket = _hour_bucket(peak)
        out.append(
            {
                "icon": "clock",
                "title": "最烧钱时段",
                "value": bucket,
                "desc": "累计 ¥%s" % _fmt(hours[peak]),
            }
        )
    if any(weekdays):
        w = max(range(7), key=lambda i: weekdays[i])
        out.append(
            {
                "icon": "calendar",
                "title": "最费钱的星期",
                "value": WEEKDAY_LABEL[w],
                "desc": "合计 ¥%s" % _fmt(weekdays[w]),
            }
        )
    if len(months) >= 2:
        cur, prev = months[-1], months[-2]
        if prev["expense"]:
            chg = (cur["expense"] - prev["expense"]) / prev["expense"] * 100
            out.append(
                {
                    "icon": "trend",
                    "title": "%s 环比" % cur["month"],
                    "value": ("%+.1f%%" % chg),
                    "desc": "%s ¥%s → ¥%s" % (prev["month"], _fmt(prev["expense"]), _fmt(cur["expense"])),
                    "up": chg > 0,
                }
            )
    if top_tx:
        t = top_tx[0]
        out.append(
            {
                "icon": "flame",
                "title": "单笔最高",
                "value": "¥%s" % _fmt(t["amount"]),
                "desc": "%s · %s" % (t["counterparty"] or t["product"], t["ts"][:10]),
            }
        )
    return out


def _hour_bucket(h: int) -> str:
    buckets = [
        (0, 5, "凌晨 0-6 点"),
        (6, 8, "早晨 6-9 点"),
        (9, 11, "上午 9-12 点"),
        (12, 13, "午间 12-14 点"),
        (14, 17, "下午 14-18 点"),
        (18, 21, "傍晚 18-22 点"),
        (22, 23, "深夜 22-24 点"),
    ]
    for lo, hi, label in buckets:
        if lo <= h <= hi:
            return label
    return "%d 点" % h


def _fmt(v) -> str:
    v = float(v or 0)
    if v >= 10000:
        return "%.1f万" % (v / 10000)
    return "{:,.0f}".format(v) if v >= 1000 else "%.0f" % v


def records(platform="all", month="all", scope="consume", category="all", q="", page=1, size=50,
            user_id: str = None) -> dict:
    where, params = _where(platform, month, scope if category != "all" else "all", user_id=user_id)
    if category != "all":
        where += " AND category = ?"
        params.append(category)
    if q:
        where += " AND (counterparty LIKE ? OR product LIKE ? OR remark LIKE ?)"
        like = "%%%s%%" % q
        params.extend([like, like, like])

    conn = connect()
    try:
        total = conn.execute("SELECT COUNT(*) FROM txs WHERE %s" % where, params).fetchone()[0]
        page = max(1, int(page))
        size = min(max(int(size), 10), 200)
        rows = conn.execute(
            """SELECT ts, platform, type, counterparty, product, direction, amount, category,
                      category_reason, merchant, status, method, order_no, remark
               FROM txs WHERE %s ORDER BY ts DESC, id DESC LIMIT ? OFFSET ?""" % where,
            params + [size, (page - 1) * size],
        ).fetchall()
    finally:
        conn.close()

    return {
        "total": total,
        "page": page,
        "size": size,
        "items": [dict(r) for r in rows],
        "categories": ALL_CATEGORIES,
    }


# ============================================================ 订阅 / 异常检测
# 阈值来自对 5350 笔真实样例的探测，
# 不写死金额：分位数相对每个用户自身的历史，月花 500 和 5 万的人各自适配。

def _analyze_subscriptions(conn, where, params):
    """按 merchant 分组判定订阅。返回 (订阅项, 高频稳定商户, 订阅商户名集合)。

    关键取舍：光看「跨月多 + 金额稳」会把天天买咖啡误判成订阅——
    实测星巴克 140 笔/12 月 CV 仅 0.116。所以必须加「月均笔数 ≤2」约束。
    """
    rows = conn.execute(
        "SELECT merchant, counterparty, month, amount FROM txs WHERE %s "
        "AND direction='expense' AND amount>0" % where,
        params,
    ).fetchall()
    groups = defaultdict(list)
    for r in rows:
        name = (r["merchant"] or r["counterparty"] or "未知商户").strip()
        groups[name].append((r["month"], float(r["amount"] or 0)))

    items, high_freq, sub_names = [], [], set()
    for name, pairs in groups.items():
        months = sorted(set(m for m, _ in pairs))
        n_month = len(months)
        if n_month < 3:
            continue
        amounts = [a for _, a in pairs]
        mean_amt = statistics.mean(amounts)
        if mean_amt <= 0:
            continue
        cv = statistics.pstdev(amounts) / mean_amt
        if cv > 0.20:
            continue
        monthly_cnt = len(pairs) / n_month          # 月均笔数：区分订阅与高频消费的关键
        monthly_amt = sum(amounts) / n_month
        entry = {
            "merchant": name,
            "monthly": round(monthly_amt, 2),
            "annual": round(monthly_amt * 12, 2),
            "months": months,
            "month_count": n_month,
            "tx_count": len(pairs),
            "avg_per_month": round(monthly_cnt, 1),
            "cv": round(cv, 3),
            "confidence": "高度确定" if cv <= 0.05 else "疑似",
        }
        if monthly_cnt <= 2 and monthly_amt >= 5:
            items.append(entry)
            sub_names.add(name)
        elif monthly_cnt > 2:
            high_freq.append(entry)                 # 高频但不算订阅，单独折叠展示
    items.sort(key=lambda x: -x["monthly"])
    high_freq.sort(key=lambda x: -x["tx_count"])
    return items, high_freq[:12], sub_names


def subscriptions(user_id: str = None) -> dict:
    """订阅与固定支出识别。口径同 dashboard 的消费口径，按用户隔离。"""
    conn = connect()
    try:
        where, params = _where("all", "all", "consume", user_id=user_id)
        items, high_freq, _ = _analyze_subscriptions(conn, where, params)

        ctx = conn.execute(
            "SELECT SUM(CASE WHEN direction='expense' THEN amount ELSE 0 END) gross, "
            + REFUND_EXPR + " AS refund, COUNT(DISTINCT month) nmonth FROM txs WHERE " + where,
            params,
        ).fetchone()
        net = float(ctx["gross"] or 0) - float(ctx["refund"] or 0)
        nmonth = max(ctx["nmonth"] or 1, 1)
        monthly_net = net / nmonth                 # 月均净支出做占比分母，避免全期/单月口径混用
        monthly_total = round(sum(i["monthly"] for i in items), 2)
        annual_total = round(sum(i["annual"] for i in items), 2)
        return {
            "items": items,
            "high_freq": high_freq,
            "summary": {
                "count": len(items),
                "monthly_total": monthly_total,
                "annual_total": annual_total,
                "ratio": round(monthly_total / monthly_net, 4) if monthly_net > 0 else 0,
                "monthly_net": round(monthly_net, 2),
            },
            "calibre": {
                "min_months": 3, "max_avg_per_month": 2,
                "max_cv": 0.20, "min_monthly": 5,
            },
        }
    finally:
        conn.close()


def _percentile(sorted_vals: list, p: float) -> float:
    if not sorted_vals:
        return 0.0
    idx = min(int(len(sorted_vals) * p), len(sorted_vals) - 1)
    return sorted_vals[idx]


def anomalies(user_id: str = None) -> dict:
    """异常大额 + 夜间交易检测。固定支出（房租等）先剔除，否则每月必报异常。"""
    conn = connect()
    try:
        where, params = _where("all", "all", "consume", user_id=user_id)
        _, _, sub_names = _analyze_subscriptions(conn, where, params)

        rows = conn.execute(
            "SELECT ts, merchant, counterparty, category, amount, hour FROM txs WHERE %s "
            "AND direction='expense' AND amount>0" % where,
            params,
        ).fetchall()
        by_cat = defaultdict(list)
        by_merchant_cat = defaultdict(list)
        for r in rows:
            cat = r["category"] or "其他"
            amt = float(r["amount"] or 0)
            name = (r["merchant"] or r["counterparty"] or "未知商户").strip()
            by_cat[cat].append(amt)
            by_merchant_cat[(cat, name)].append(amt)
        pct = {
            cat: {
                "p50": _percentile(v, 0.50),
                "p80": _percentile(v, 0.80),
                "p95": _percentile(v, 0.95),
            }
            for cat, v in by_cat.items()
        }

        big, night_count, night_amt, night_big = [], 0, 0.0, 0
        for r in rows:
            name = (r["merchant"] or r["counterparty"] or "未知商户").strip()
            amt = float(r["amount"] or 0)
            cat = r["category"] or "其他"
            q = pct.get(cat, {"p50": 0, "p80": 0, "p95": 0})
            # 倍数基准取「商户P50 与 类目P50 的较大者」——即这家店的「常态水位」：
            #   - 交通类目混着 2 元公交和 300 元加油，若用类目 P50=27 当基准，加油会被误标成 11 倍；
            #   - 加油自身 P50=289，说明 300 就是它的常态，取较大者 ×2.5 后不会被误报；
            #   - 京东自身 P50=472，873 虽高但属同一档，不算异常；
            #   - 真离群点（星巴克平时 34 突然 300）基准 34，×2.5 后能抓出。
            mvals = sorted(by_merchant_cat.get((cat, name), []))
            mp50 = _percentile(mvals, 0.50) if len(mvals) >= 3 else q["p50"]
            base = max(mp50, q["p50"]) or q["p50"]
            try:
                hour = int(r["hour"] or 0)
            except (TypeError, ValueError):
                hour = 0
            # 异常大额：金额进类目前 5% 且明显高于自身常态，且不是固定支出
            if name not in sub_names and amt >= q["p95"] and amt >= base * 2.5:
                big.append({
                    "ts": r["ts"], "merchant": name, "category": cat,
                    "amount": round(amt, 2), "p95": round(q["p95"], 2),
                    "multiple": round(amt / base, 1) if base else 0,
                })
            if hour >= 23 or hour <= 5:
                night_count += 1
                night_amt += amt
                if amt >= q["p80"]:
                    night_big += 1
        big.sort(key=lambda x: -x["amount"])
        total = len(rows)
        gross = sum(float(r["amount"] or 0) for r in rows)
        night_amt = round(night_amt, 2)
        big_amt = round(sum(b["amount"] for b in big), 2)
        return {
            "big": big[:20],
            "night": {
                "count": night_count, "amount": night_amt,
                "big_count": night_big,
                "ratio": round(night_amt / gross, 4) if gross else 0,
            },
            "summary": {
                "big_count": len(big), "big_amount": big_amt,
                "big_ratio": round(big_amt / gross, 4) if gross else 0,
                "total_count": total, "gross": round(gross, 2),
            },
            "calibre": {"big": "≥类目P95 且 ≥自身常态×2.5，剔除固定支出", "night": "23:00-05:00"},
        }
    finally:
        conn.close()


# ============================================================ 消费人格
# 用现有聚合数据派生「标签 + 文案」，纯规则、零依赖、不联网。
# 语气原则（沿袭消费观察）：统计描述而非价值判断，禁止指责性措辞。

_PERSONA_ARCHETYPE = {
    "餐饮美食": ("人间烟火型", "把日子过得有滋有味", "你愿意把不少快乐都花在餐桌上"),
    "交通出行": ("城市漫游型", "脚步不停的生活家", "路上的每一段都算数"),
    "购物百货": ("品质采买型", "精挑细选的生活策展人", "你很在意买回来的东西是否称心"),
    "服饰美妆": ("精致悦己型", "把自己打理得很好", "你舍得为喜欢的样子投资"),
    "日用生活": ("顾家守护型", "把日子照护得妥妥当当", "你把钱花在了让生活稳妥的地方"),
    "休闲娱乐": ("自在悦己型", "懂得为快乐买单", "你很清楚怎么让自己开心"),
    "医疗健康": ("健康守护型", "把身体放在第一位", "你对自己的关心落到了实处"),
    "教育培训": ("成长投资型", "一直在给自己充电", "你愿意为将来的自己下注"),
    "通讯数码": ("数字生活型", "紧跟科技的节拍", "你乐于拥抱新工具"),
    "金融保险": ("稳健规划型", "给未来留好底气", "你习惯为不确定的日子做准备"),
}


def persona(user_id: str = None) -> dict:
    """消费人格：基于 dashboard 聚合数据派生标签与文案，按用户隔离。

    设计取舍：
      1. 完全复用现有口径（消费口径 / 净支出），不新增 schema、不联网、零依赖；
      2. 数据太少（<10 笔或无净支出）时不硬凑人格，给可解释的空态；
      3. 每个标签都带 basis（数据依据），文案可追溯，和「分类理由」一脉相承；
      4. 标签中性偏正向，作息/节奏/态度分开，避免单一维度给人下结论。
    """
    conn = connect()
    try:
        d = _dashboard(conn, "all", "all", "consume", user_id)
        s = d["summary"]
        cats = d["categories"]
        hours = d["hours"]
        gross = s["gross_expense"] or 0
        net = s["net_expense"] or 0
        meta = {
            "count": s["count"],
            "months": len(d["months"]),
            "net": net,
            "avg_tx": s["avg_tx"],
        }

        if s["count"] < 10 or net <= 0:
            return {
                "available": False,
                "name": "待解锁",
                "headline": "你的消费人格还没显影",
                "narrative": (
                    "目前只有 %d 笔记录，样本还太少。导入更多账单后，我会从类目偏好、"
                    "作息节奏和消费习惯三个角度，帮你画一幅属于自己的消费画像。"
                ) % s["count"],
                "tags": [], "facets": [], "evidence": [], "meta": meta,
            }

        # 固定支出（订阅）信号：复用订阅判定，避免口径漂移
        where, params = _where("all", "all", "consume", user_id=user_id)
        subs, _, _ = _analyze_subscriptions(conn, where, params)
        sub_monthly = round(sum(i["monthly"] for i in subs), 2)
        sub_ratio = sub_monthly / net if net else 0

        # 类目重心
        top = cats[0]
        r1 = top["ratio"]
        if r1 >= 0.30:
            name, headline, poetic = _PERSONA_ARCHETYPE.get(
                top["category"], ("生活探索型", "认真过好每一天", "你把钱花在了自己在意的地方")
            )
        else:
            name, headline, poetic = "均衡生活型", "样样都来一点的生活家", "你的支出分布得很均匀，没有特别偏爱的类目"

        # 作息：夜间 23:00–05:00 支出占比（与消费观察口径一致）
        night_amt = sum(hours[h] for h in (23, 0, 1, 2, 3, 4, 5))
        night_ratio = night_amt / gross if gross else 0
        peak = max(range(24), key=lambda h: hours[h]) if any(hours) else -1
        refund_ratio = s["refund"] / gross if gross else 0

        tags = []
        if night_ratio >= 0.15:
            tags.append({"label": "夜猫子", "kind": "作息", "basis": "夜间支出占 %.1f%%" % (night_ratio * 100)})
        elif 0 <= peak <= 9:
            tags.append({"label": "早起鸟", "kind": "作息", "basis": "%02d 点前后花钱最多" % peak})
        else:
            tags.append({"label": "日间派", "kind": "作息", "basis": "消费集中在白天"})

        if sub_ratio >= 0.15:
            tags.append({"label": "订阅达人", "kind": "节奏", "basis": "固定支出月均 ¥%s" % _fmt(sub_monthly)})
        elif s["avg_tx"] >= 300:
            tags.append({"label": "大件决策者", "kind": "节奏", "basis": "笔均 ¥%s" % _fmt(s["avg_tx"])})
        elif s["count"] >= 500 and s["avg_tx"] < 100:
            tags.append({"label": "高频小额", "kind": "节奏", "basis": "%s 笔 · 笔均 ¥%s" % (_fmt(s["count"]), _fmt(s["avg_tx"]))})
        else:
            tags.append({"label": "稳健日常", "kind": "节奏", "basis": "笔均 ¥%s" % _fmt(s["avg_tx"])})

        if refund_ratio >= 0.03:
            tags.append({"label": "精打细算", "kind": "态度", "basis": "累计退款 ¥%s" % _fmt(s["refund"])})
        else:
            tags.append({"label": "清爽账本", "kind": "态度", "basis": "退款少，账目清楚"})

        tail = []
        if night_ratio >= 0.15:
            tail.append("夜间支出占 %.1f%%" % (night_ratio * 100))
        if sub_ratio >= 0.15:
            tail.append("每月固定支出约 ¥%s" % _fmt(sub_monthly))
        if refund_ratio >= 0.03:
            tail.append("累计退回 ¥%s" % _fmt(s["refund"]))
        narrative = (
            "过去 %d 个月，你留下了 %s 笔消费记录，算得上一位%s。" % (meta["months"], _fmt(s["count"]), name)
            + "%s占 %.1f%%，%s。" % (top["category"], r1 * 100, poetic)
            + ("另外，" + "；".join(tail) + "。" if tail else "整体节奏平稳，账目清清爽爽。")
        )

        facets = [
            {"label": c["category"], "value": round(c["ratio"] * 100)} for c in cats[:4]
        ]
        evidence = ["%s 占 %.1f%%" % (top["category"], r1 * 100)]
        if night_ratio >= 0.15:
            evidence.append("夜间支出占 %.1f%%" % (night_ratio * 100))
        if sub_ratio >= 0.15:
            evidence.append("固定支出月均 ¥%s" % _fmt(sub_monthly))
        if refund_ratio >= 0.03:
            evidence.append("累计退款 ¥%s" % _fmt(s["refund"]))

        return {
            "available": True,
            "name": name,
            "headline": headline,
            "narrative": narrative,
            "tags": tags,
            "facets": facets,
            "evidence": evidence,
            "meta": meta,
        }
    finally:
        conn.close()


def share_data(user_id: str = None) -> dict:
    """分享卡片用的脱敏聚合数据。

    红线：只返回统计值与人格描述，绝不返回单笔明细、交易单号、
    具体交易时间（只到月份）、商户单号、user_id 或任何可回溯原始账单的字段。
    "最大开支"仅暴露金额与类目；"商家 TOP"为可选敏感模块，由前端提示后勾选。
    """
    conn = connect()
    try:
        d = _dashboard(conn, "all", "all", "consume", user_id)
        s = d["summary"]
        months = d["months"]
        first = months[0]["month"] if months else ""
        last = months[-1]["month"] if months else ""

        p = persona(user_id)
        persona_block = None
        if p.get("available"):
            persona_block = {
                "name": p["name"],
                "headline": p["headline"],
                "narrative": p["narrative"],
                "tags": [{"label": t["label"], "kind": t["kind"]} for t in p.get("tags", [])],
            }

        biggest = None
        if d["top_transactions"]:
            t = d["top_transactions"][0]
            biggest = {"amount": t["amount"], "category": t["category"]}

        return {
            "available": s["count"] > 0,
            "overview": {
                "net": s["net_expense"],
                "count": s["count"],
                "months": len(months),
                "avg_tx": s["avg_tx"],
                "range": (first + " — " + last) if first else "暂无数据",
            },
            "persona": persona_block,
            "categories": [
                {"label": c["category"], "ratio": round(c["ratio"] * 100)}
                for c in d["categories"] if c["amount"] > 0
            ][:6],
            "months": [{"label": m["month"], "value": m["expense"]} for m in months],
            "biggest": biggest,
            "merchants": [
                {"label": m["merchant"], "value": m["amount"]}
                for m in d["merchants"][:5]
            ],
            "disclaimer": "数据仅存本机 · 本卡片为脱敏聚合快照，不含账单明细",
        }
    finally:
        conn.close()
