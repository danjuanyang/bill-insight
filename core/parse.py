# -*- coding: utf-8 -*-
"""账单单据解析：微信支付 / 支付宝。

真实世界里的账单长这样（都是"一段说明 + 一行表头 + 一堆数据"）：

    微信：utf-8(BOM) 的 csv 或 xlsx，表头固定 11 列，
          「收/支」只有 支出 / 收入 / 不计收支 三种，金额带 ¥ 前缀。
    支付宝：GBK 的 csv（新版是 utf-8），历史上有两套表头：
          旧版 16 列（交易创建时间 / 金额（元） / 成功退款（元）…）
          新版 12 列（交易时间 / 交易分类 / 商品说明 / 金额…）

所以本模块不写死列号，而是"先认表头、再按语义映射列"：
表头行 = 前 40 行里同时出现「交易时间(或交易创建时间)」和「金额」的那一行。
这样两套支付宝表头、微信 csv/xlsx，同一套代码全都能吃。
"""
import csv
import io
import re
from datetime import datetime

from .xlsx import read_xlsx

# 收支方向
EXPENSE, INCOME, NEUTRAL = "expense", "income", "neutral"

AMOUNT_RE = re.compile(r"-?\d+(?:\.\d+)?")


# ---------------------------------------------------------------- 解码 / 切行

def decode_text(data: bytes) -> str:
    """账单最常见的三种编码：utf-8-sig（微信/新版支付宝）、gb18030（旧版支付宝）、utf-16。"""
    if data[:2] in (b"\xff\xfe", b"\xfe\xff"):
        for enc in ("utf-16", "utf-16-le", "utf-16-be"):
            try:
                return data.decode(enc)
            except UnicodeDecodeError:
                continue
    for enc in ("utf-8-sig", "utf-8"):
        try:
            return data.decode(enc)
        except UnicodeDecodeError:
            pass
    # GBK 家族：gb18030 是超集，且对孤立字节容错最好
    try:
        return data.decode("gb18030")
    except UnicodeDecodeError:
        return data.decode("gb18030", errors="replace")


def _rows_from_csv(text: str) -> list:
    """支付宝 csv 每行结尾带逗号、表头带空格，交给 csv 模块切分后逐格 strip。"""
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    reader = csv.reader(io.StringIO(text))
    rows = []
    for row in reader:
        rows.append([(c or "").strip().replace("\u3000", " ").strip() for c in row])
    return rows


def table_rows(data: bytes) -> list:
    """任意账单文件 -> 二维字符串表格。按 magic 判断 xlsx / 文本。"""
    if data[:2] == b"PK":
        return [[(c or "").strip() for c in row] for row in read_xlsx(data)]
    return _rows_from_csv(decode_text(data))


# ---------------------------------------------------------------- 平台识别

def detect_platform(rows: list, filename: str = "") -> str:
    # 平台名可能埋在很长的导出说明里（"电子客户回单"在支付宝说明第 20 行），
    # 扫描范围放宽到前 120 行，别被说明长度卡住。
    head = " ".join(" ".join(r) for r in rows[:120])
    name = (filename or "").lower()
    if "支付宝" in head or "alipay" in head or "交易创建时间" in head or "电子客户回单" in head:
        return "alipay"
    if "微信" in head or "weixin" in head or "微信支付账单" in head:
        return "wechat"
    if "支付宝" in name or "alipay" in name:
        return "alipay"
    if "微信" in name or "wechat" in name:
        return "wechat"
    # 兜底：新版支付宝表头里有「交易分类」，微信表头里有「当前状态」
    if any("交易分类" in c for r in rows[:120] for c in r):
        return "alipay"
    if any("当前状态" in c for r in rows[:120] for c in r):
        return "wechat"
    raise ValueError("认不出这是谁的账单：既不像微信支付账单，也不像支付宝账单")


# ---------------------------------------------------------------- 表头定位

TIME_KEYS = ("交易时间", "交易创建时间", "付款时间", "记录时间", "记账时间", "时间")
AMOUNT_KEYS = ("金额", "金额（元）", "金额(元)", "金额元")

# 每个字段按优先级列候选表头（用"包含"匹配，避免全角括号空格干扰）
# 用户在真实账单里见过两套变体：
#   微信官方 11 列：交易时间/交易类型/交易对方/商品/收(支)/金额(元)…
#   记账 App 导出：记录时间/分类/收支类型/金额/备注/账户/来源/标签
# 所以候选要覆盖两套词表，"分类"对应类型、"收支类型"对应方向。
FIELD_RULES = {
    "ts": ["交易时间", "交易创建时间", "付款时间", "记录时间", "记账时间", "最近修改时间"],
    "type": ["交易分类", "交易类型", "分类", "类型"],
    "counterparty": ["交易对方", "对方账号", "对方名称"],
    "product": ["商品说明", "商品名称", "商品"],
    # direction 要在 type 之后绑定，_map_header 用 used 集合天然消歧：
    # 支付宝模板里"分类"先被 type 占用，"收支类型"才轮到 direction。
    "direction": ["收支类型", "收/支", "收支", "收／支"],
    "amount": ["金额（元）", "金额(元)", "金额"],
    "method": ["收/付款方式", "支付方式", "付款方式", "账户"],
    "status": ["当前状态", "交易状态"],
    "order_no": ["交易订单号", "交易单号", "交易号"],
    "merchant_no": ["商家订单号", "商户单号"],
    "remark": ["备注"],
    "refund": ["成功退款"],
    "service_fee": ["服务费"],
}


def _match(row: list, candidates: list, used: set) -> int:
    for cand in candidates:  # 候选本身有优先级
        for i, cell in enumerate(row):
            if i in used or not cell:
                continue
            if cand in cell:
                return i
    return -1


def _map_header(row: list) -> dict:
    """把一行按 FIELD_RULES 映射成 {field: col_index}。"""
    mapping, used = {}, set()
    for field, cands in FIELD_RULES.items():
        idx = _match(row, cands, used)
        if idx >= 0:
            mapping[field] = idx
            used.add(idx)
    return mapping


# 真实账单在表头之前有十几行说明（微信昵称 / 导出信息 / 特别提示…），
# 说明里也常出现「时间」「金额」字样。不能再用两个关键词就认表头。
# 判据升级为：一行命中足够多的「已知表头字段」、列数够多，才算真表头。
_MIN_HEADER_FIELDS = 4
_MIN_HEADER_COLS = 4
_SCAN_LIMIT = 800          # 放宽到 800 行，覆盖任意长度的导出说明
_NOTE_MARKERS = ("微信支付账单明细", "导出信息", "特别提示", "微信昵称",
                 "支付宝账户", "起始时间", "终止时间", "起始日期", "终止日期",
                 "导出时间", "导出交易类型", "本回单", "本明细", "仅供",
                 "账单明细列表", "电子客户回单", "账号:")


def _looks_like_note_row(row: list) -> bool:
    """说明行：整行拼起来是一句话，而不是若干短列名。"""
    joined = " ".join(c for c in row if c)
    if not joined:
        return True
    return any(m in joined for m in _NOTE_MARKERS)


def find_header(rows: list) -> tuple:
    """返回 (header_row_index, 列映射 dict)，找不到则抛错。

    逐行扫描全文件，只有同时满足下列条件才认作表头：
      1. 命中「交易时间/交易创建时间」类字段；
      2. 命中「金额」字段；
      3. 整行命中的已知表头字段 ≥ _MIN_HEADER_FIELDS；
      4. 非空列数 ≥ _MIN_HEADER_COLS；
      5. 不是说明行（不含「导出信息/特别提示」等标记）；
      6. 其后 3 行内有 ≥1 行能解析出日期（证明后面确实是数据）。
    这样即使前面有几百行说明、说明里带「时间」「金额」字样，也不会误判。
    """
    candidates = []
    for r in range(min(len(rows), _SCAN_LIMIT)):
        row = rows[r]
        if _looks_like_note_row(row):
            continue
        mapping = _map_header(row)
        if "ts" not in mapping or "amount" not in mapping:
            continue
        if len(mapping) < _MIN_HEADER_FIELDS:
            continue
        non_empty = sum(1 for c in row if c and c.strip())
        if non_empty < _MIN_HEADER_COLS:
            continue
        # 确认表头后面确实跟着数据行
        has_data = False
        for probe in rows[r + 1: r + 6]:
            ts_cell = probe[mapping["ts"]] if mapping["ts"] < len(probe) else ""
            if parse_time(ts_cell) is not None:
                has_data = True
                break
        if not has_data:
            continue
        candidates.append((len(mapping), r, mapping))
        break  # 从前往后，取第一个合格表头

    if not candidates:
        raise ValueError(
            "没找到账单表头：已扫描前 %d 行。请确认上传的是微信/支付宝导出的原始账单 CSV/XLSX，" 
            "且包含「交易时间」和「金额」列" % _SCAN_LIMIT)
    _, r, mapping = candidates[0]
    return r, mapping


# ---------------------------------------------------------------- 归一层

def parse_amount(text: str) -> float:
    """'¥1,234.50 ' / '1234.5' / '￥0.00' -> 1234.5"""
    if not text:
        return 0.0
    cleaned = str(text).replace(",", "").replace("¥", "").replace("￥", "").strip()
    m = AMOUNT_RE.search(cleaned)
    if not m:
        return 0.0
    try:
        return round(float(m.group()), 2)
    except ValueError:
        return 0.0


def parse_time(text):
    """解析时间，兼容三种形态：
      1) 字符串 2024-05-01 12:00:00 / 2024/5/1 / 2024.5.1
      2) Excel 序列号 46366.6800925926（用户真实模板就是这种，整数天 + 小数时分秒）
      3) Unix 时间戳（10 位秒 / 13 位毫秒）
    """
    if text is None:
        return None
    # xlsx 读取器可能给出 float/int，先转字符串再判；纯数字走序列号/时间戳分支
    raw = str(text).strip()
    if not raw:
        return None
    if re.fullmatch(r"\d+(?:\.\d+)?", raw):
        val = float(raw)
        # Unix 时间戳：10 位秒（1e9~1e10）或 13 位毫秒（1e12~1e13）
        if val >= 1_000_000_000_000:
            return datetime.fromtimestamp(val / 1000)
        if val >= 1_000_000_000:
            return datetime.fromtimestamp(val)
        # Excel 序列号：1900 日期系统，基准 1899-12-30（含 Excel 闰年 bug 补偿）
        # 合理区间 1(1900-01-01) ~ 2958465(9999-12-31)
        if 1 <= val <= 2_958_465:
            from datetime import timedelta
            # 浮点天转秒会带 ±几微秒漂移（如 16:19:20.000001），
            # 直接按总秒数 round 到整秒，避免污染小时/月份统计。
            return datetime(1899, 12, 30) + timedelta(seconds=round(val * 86400))
        return None
    text = raw.replace("/", "-").replace(".", "-")
    text = re.sub(r"\s+", " ", text)
    for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%d %H:%M", "%Y-%m-%d"):
        try:
            return datetime.strptime(text[:19] if "%S" in fmt else text[:16], fmt)
        except ValueError:
            continue
    m = re.search(r"(\d{4})-(\d{1,2})-(\d{1,2})", text)
    if m:
        try:
            return datetime(int(m.group(1)), int(m.group(2)), int(m.group(3)))
        except ValueError:
            return None
    return None


DIRECTION_MAP = {
    "支出": EXPENSE,
    "收入": INCOME,
    "不计收支": NEUTRAL,
    "中性交易": NEUTRAL,
    "/": NEUTRAL,
    "": NEUTRAL,
}


def normalize_direction(raw: str) -> str:
    raw = (raw or "").strip()
    return DIRECTION_MAP.get(raw, NEUTRAL)


# "这不代表消费"的强信号：还款 / 理财申赎 / 提现充值 / 内部转账
NEUTRAL_HINTS = (
    "还款", "余额宝", "零钱通", "理财通", "基金", "赎回", "转入", "转出",
    "提现", "充值", "借款", "借呗", "花呗还款", "自动转入", "亲密付还款",
    "信用卡", "定投", "买入", "卖出",
)

REFUND_HINTS = ("退款", "退货", "已退")

CLOSED_HINTS = ("已关闭", "交易关闭", "失败", "已撤销")


def is_neutral_guess(type_text: str, product: str, counterparty: str) -> bool:
    blob = "%s %s %s" % (type_text or "", product or "", counterparty or "")
    return any(h in blob for h in NEUTRAL_HINTS)


def looks_refund(type_text: str, product: str, status: str) -> bool:
    blob = "%s %s %s" % (type_text or "", product or "", status or "")
    return any(h in blob for h in REFUND_HINTS)


def looks_closed(status: str) -> bool:
    return any(h in (status or "") for h in CLOSED_HINTS)


# ---------------------------------------------------------------- 主解析入口

def parse_bill(data: bytes, filename: str = "bill.csv") -> dict:
    """账单文件 -> {platform, records, stats, warnings}"""
    rows = table_rows(data)
    platform = detect_platform(rows, filename)
    header_idx, col = find_header(rows)

    def cell(row, field, default=""):
        idx = col.get(field)
        if idx is None or idx >= len(row):
            return default
        return row[idx]

    records, skipped = [], 0
    for row in rows[header_idx + 1:]:
        if not row or not any(row):
            continue
        # 尾巴上的分割线 / "以上共X笔" / 导出信息
        head_cell = "".join(row[:2])
        if head_cell.startswith("---") or "明细列表" in head_cell or not head_cell.strip():
            continue

        ts = parse_time(cell(row, "ts"))
        if ts is None:
            skipped += 1
            continue

        amount = parse_amount(cell(row, "amount"))
        direction = normalize_direction(cell(row, "direction"))
        type_text = cell(row, "type")
        product = cell(row, "product")
        counterparty = cell(row, "counterparty")
        status = cell(row, "status")
        refunded = parse_amount(cell(row, "refund"))

        # 微信的「收/支」对某些行是空或 "/"，用关键词兜一层
        if direction == NEUTRAL and not cell(row, "direction"):
            if is_neutral_guess(type_text, product, counterparty):
                direction = NEUTRAL

        if amount == 0 and direction == EXPENSE:
            skipped += 1
            continue
        if looks_closed(status) and direction == EXPENSE:
            skipped += 1
            continue

        records.append(
            {
                "platform": platform,
                "ts": ts.isoformat(sep=" "),
                "type": type_text,
                "counterparty": counterparty,
                "product": product,
                "direction": direction,
                "amount": amount,
                "method": cell(row, "method"),
                "status": status,
                "order_no": cell(row, "order_no"),
                "merchant_no": cell(row, "merchant_no"),
                "remark": cell(row, "remark"),
                "refunded_amount": refunded,
                "is_refund": bool(looks_refund(type_text or product, product, status))
                and direction == INCOME,
                "raw": " | ".join(c for c in row if c)[:400],
            }
        )

    if not records:
        raise ValueError("表头认出来了，但一条有效交易都没解析到，检查一下文件是否导出完整")

    warnings = []
    if skipped:
        warnings.append("跳过 %d 行无效记录（已关闭/金额为 0/时间缺失）" % skipped)

    return {
        "platform": platform,
        "records": records,
        "header_row": header_idx + 1,
        "parsed": len(records),
        "skipped": skipped,
        "warnings": warnings,
        "columns": sorted(col.keys()),
    }
