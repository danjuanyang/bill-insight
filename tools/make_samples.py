# -*- coding: utf-8 -*-
"""造一份"像真的"样例账单，用来做端到端自测和首屏演示。

刻意埋了四类"坑"进去，验证口径是否真的踩得住：
  1. 不计收支（信用卡还款、余额宝转入）—— 绝不能被算进消费；
  2. 全额退款（支出 + 退款两条流水）—— 净支出要被抵掉；
  3. 成功退款列（支付宝旧版特有）—— 优先用列，不重复扣；
  4. 重复导出（两份文件区间重叠）—— 存储层要幂等去重。

运行：python tools/make_samples.py
"""
import os
import random
import sys
from datetime import datetime, timedelta

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, BASE)

from core.xlsx import write_xlsx  # noqa: E402

SAMPLE_DIR = os.path.join(BASE, "samples")
random.seed(20240101)

# 商户池：(交易对方, 商品, 类款式, 金额区间, 平台偏好)
DAILY = [
    ("美团外卖", "外卖订单", "meal", (18, 46), "mix"),
    ("星巴克咖啡", "拿铁", "meal", (28, 42), "mix"),
    ("肯德基", "宅急送", "meal", (25, 60), "mix"),
    ("瑞幸咖啡", "生椰拿铁", "meal", (13, 22), "mix"),
    ("老乡鸡", "现金付款", "meal", (18, 35), "mix"),
    ("海底捞火锅", "堂食", "meal", (120, 320), "mix"),
    ("全家便利店", "日用", "daily", (8, 30), "mix"),
    ("盒马鲜生", "生鲜", "daily", (60, 200), "alipay"),
    ("永辉超市", "超市购物", "daily", (50, 180), "mix"),
    ("滴滴出行", "网约车", "traffic", (9, 42), "mix"),
    ("地铁乘车码", "地铁", "traffic", (3, 8), "alipay"),
    ("中国石化", "加油", "traffic", (200, 350), "mix"),
    ("淘宝", "购物", "shop", (39, 480), "alipay"),
    ("京东", "自营订单", "shop", (89, 899), "alipay"),
    ("拼多多", "百货", "shop", (9, 99), "mix"),
    ("优衣库", "服装", "cloth", (99, 399), "mix"),
    ("屈臣氏", "护肤", "cloth", (49, 168), "mix"),
    ("万达影城", "电影票", "fun", (35, 75), "mix"),
    ("腾讯视频", "会员续费", "fun", (25, 25), "mix"),
    ("中国移动", "话费充值", "phone", (59, 99), "mix"),
    ("大药房", "药品", "medical", (15, 120), "mix"),
    ("当当网", "图书", "edu", (39, 129), "alipay"),
]

WEIGHT = {  # 每月的笔数（按类款）
    "meal": 34, "traffic": 18, "shop": 6, "daily": 9,
    "cloth": 2, "fun": 3, "phone": 1, "medical": 1, "edu": 1,
}


def money(lo, hi):
    return round(random.uniform(lo, hi), 2)


def order_no(seq, prefix="4200"):
    return "%s%04d%08d%04d" % (prefix, 1000 + seq % 9000, 20240000 + seq, seq % 10000)


def build_records():
    """生成 2024 全年流水：(ts, 平台, 类型, 对方, 商品, 收/支, 金额, 状态, 单号, 商户单号, 备注, 退款)"""
    recs = []
    seq = 1
    start = datetime(2024, 1, 1)

    for day in range(366):
        d = start + timedelta(days=day)
        if d.year != 2024:
            break

        # 早餐/午餐/晚餐
        for hour, w in ((8, 0.7), (12, 0.95), (19, 0.8)):
            if random.random() > w:
                continue
            shop = random.choice([x for x in DAILY if x[2] == "meal"])
            amount = money(*shop[3])
            ts = d.replace(hour=hour, minute=random.randint(0, 59))
            platform = "alipay" if (shop[4] == "alipay" or (shop[4] == "mix" and random.random() < 0.45)) else "wechat"
            recs.append((ts, platform, "商户消费", shop[0], shop[1], "支出", amount, "支付成功", order_no(seq), "M%s" % order_no(seq, "9"), "", 0))
            seq += 1

        # 交通
        if random.random() < WEIGHT["traffic"] / 30:
            shop = random.choice([x for x in DAILY if x[2] == "traffic"])
            ts = d.replace(hour=random.choice([8, 9, 18, 19, 21]), minute=random.randint(0, 59))
            platform = "alipay" if shop[4] == "alipay" else "wechat"
            recs.append((ts, platform, "商户消费", shop[0], shop[1], "支出", money(*shop[3]), "支付成功", order_no(seq), "", "", 0))
            seq += 1

        # 其他日用/购物/娱乐
        for kind, weight in WEIGHT.items():
            if kind in ("meal", "traffic"):
                continue
            if random.random() < weight / 30:
                shop = random.choice([x for x in DAILY if x[2] == kind])
                ts = d.replace(hour=random.randint(10, 22), minute=random.randint(0, 59))
                platform = "alipay" if shop[4] == "alipay" else "wechat"
                recs.append((ts, platform, "商户消费", shop[0], shop[1], "支出", money(*shop[3]), "支付成功", order_no(seq), "", "", 0))
                seq += 1

        # 每月固定项
        if d.day == 5:
            recs.append((d.replace(hour=9, minute=12), "wechat", "转账", "房东王先生", "房租转账", "支出", 2800.00, "已存入零钱", order_no(seq), "", "2024年%d月房租" % d.month, 0))
            seq += 1
            recs.append((d.replace(hour=9, minute=30), "alipay", "转账", "国家电网", "电费缴纳", "支出", money(60, 190), "交易成功", order_no(seq, "2024"), "", "", 0))
            seq += 1
        if d.day == 10:
            recs.append((d.replace(hour=10, minute=5), "alipay", "转账", "某某科技有限公司", "工资代发", "收入", 18500.00, "交易成功", order_no(seq, "2024"), "", "月薪", 0))
            seq += 1
        if d.day == 12:
            recs.append((d.replace(hour=11, minute=2), "wechat", "信用卡还款", "招商银行信用卡", "信用卡还款", "不计收支", money(2000, 4800), "支付成功", order_no(seq), "", "", 0))
            seq += 1
            recs.append((d.replace(hour=11, minute=20), "alipay", "转账", "余额宝", "余额宝-自动转入", "不计收支", money(500, 3000), "交易成功", order_no(seq, "2024"), "", "", 0))
            seq += 1
        if d.day == 18 and d.month in (2, 5, 8, 11):
            recs.append((d.replace(hour=20, minute=41), "wechat", "微信红包", "张三", "恭喜发财，大吉大利", "支出", 200.00, "已存入零钱", order_no(seq), "", "生日红包", 0))
            seq += 1

    # 埋坑：全额退款（支出 680 + 退款 680）
    ts = datetime(2024, 3, 16, 14, 22)
    recs.append((ts, "wechat", "商户消费", "京东", "扫地机器人", "支出", 680.00, "已全额退款", order_no(9991), "M9991", "", 0))
    recs.append((ts + timedelta(days=2), "wechat", "退款", "京东", "扫地机器人 退款", "收入", 680.00, "已到账", order_no(9992), "M9991", "退款", 0))

    # 埋坑：部分退款（支付宝，用「成功退款」列表达）
    ts = datetime(2024, 6, 8, 21, 3)
    recs.append((ts, "alipay", "即时到账交易", "天猫超市", "洗衣液套装", "支出", 268.00, "交易成功", order_no(9993, "2024"), "M9993", "", 68.00))

    recs.sort(key=lambda r: r[0])
    return recs


def build_wechat_rows(records, start, end):
    rows = [
        ["微信支付账单明细"],
        ["微信昵称：[示例用户]"],
        ["起始时间：[%s] 终止时间：[%s]" % (start.strftime("%Y-%m-%d %H:%M:%S"), end.strftime("%Y-%m-%d %H:%M:%S"))],
        ["导出类型：[全部] 导出时间：[%s]" % (end + timedelta(days=1)).strftime("%Y-%m-%d %H:%M:%S")],
    ]
    exp = [r for r in records if r[5] == "支出"]
    inc = [r for r in records if r[5] == "收入"]
    neu = [r for r in records if r[5] == "不计收支"]
    rows.append(["共%d笔记录" % len(records)])
    rows.append(["收入：%d笔 %.2f元" % (len(inc), sum(r[6] for r in inc))])
    rows.append(["支出：%d笔 %.2f元" % (len(exp), sum(r[6] for r in exp))])
    rows.append(["中性交易：%d笔 %.2f元" % (len(neu), sum(r[6] for r in neu))])
    rows.append(["注：1. 充值/提现/理财通购买/零钱通存取/信用卡还款等交易，将计入中性交易"])
    rows.append(["-------------------------微信支付账单明细列表--------------------"])
    rows.append(["交易时间", "交易类型", "交易对方", "商品", "收/支", "金额(元)", "支付方式",
                 "当前状态", "交易单号", "商户单号", "备注"])
    for ts, _, typ, cp, prod, direction, amount, status, ono, mno, remark, _ in records:
        rows.append([
            ts.strftime("%Y-%m-%d %H:%M:%S"), typ, cp, prod, direction,
            "¥%.2f" % amount, "零钱" if random.random() < 0.5 else "招商银行(1234)",
            status, ono, mno, remark,
        ])
    return rows


def write_wechat_csv(records, start, end, path):
    rows = build_wechat_rows(records, start, end)
    text = "\n".join(",".join('"%s"' % c.replace('"', '""') if ("," in c or '"' in c) else c for c in row) for row in rows)
    with open(path, "w", encoding="utf-8-sig", newline="") as fh:
        fh.write(text + "\n")


def build_alipay_rows(records, start, end):
    rows = [
        ["支付宝交易记录明细查询"],
        ["账号:[example@mail.com]"],
        ["起始日期:[%s]    终止日期:[%s]" % (start.strftime("%Y-%m-%d %H:%M:%S"), end.strftime("%Y-%m-%d %H:%M:%S"))],
        ["---------------------------------交易记录明细列表------------------------------------"],
        ["交易号 ", "商家订单号 ", "交易创建时间 ", "付款时间 ", "最近修改时间 ", "交易来源地 ",
         "类型 ", "交易对方 ", "商品名称 ", "金额（元） ", "收/支 ", "交易状态 ",
         "服务费（元） ", "成功退款（元） ", "备注 ", "资金状态 "],
    ]
    for ts, _, typ, cp, prod, direction, amount, status, ono, mno, remark, refunded in records:
        rows.append([
            ono, mno, ts.strftime("%Y-%m-%d %H:%M:%S"), ts.strftime("%Y-%m-%d %H:%M:%S"),
            ts.strftime("%Y-%m-%d %H:%M:%S"), "手机客户端", typ, cp, prod,
            "%.2f" % amount, direction, status, "0.00", "%.2f" % refunded, remark,
            "已支出" if direction == "支出" else "已收入",
        ])
    rows.append(["------------------------------------------------------------------------------------"])
    rows.append(["共%d笔记录" % len(records)])
    return rows


def write_alipay_csv(records, start, end, path):
    rows = build_alipay_rows(records, start, end)
    text = "\n".join(",".join(('"%s"' % c) if ("," in str(c)) else str(c) for c in row) + "," for row in rows)
    with open(path, "w", encoding="gb18030", newline="") as fh:
        fh.write(text + "\n")


def write_alipay_new_csv(records, start, end, path):
    """新版支付宝表头（12 列，自带「交易分类」）。

    新版账单自带官方分类，可以直接免掉关键词猜类目 —— 这条路径必须单独验证。
    为了让这批数据不跟旧版文件撞单号，日期整体平移到 2025 年、单号加前缀。
    """
    rows = [
        ["支付宝交易记录明细查询"],
        ["账号:[example@mail.com]"],
        ["起始日期:[%s]    终止日期:[%s]" % (start.strftime("%Y-%m-%d %H:%M:%S"), end.strftime("%Y-%m-%d %H:%M:%S"))],
        ["交易时间", "交易分类", "交易对方", "对方账号", "商品说明", "收/支", "金额",
         "收/付款方式", "交易状态", "交易订单号", "商家订单号", "备注"],
    ]
    cat_of = {
        "美团外卖": "餐饮美食", "星巴克咖啡": "餐饮美食", "肯德基": "餐饮美食",
        "滴滴出行": "交通出行", "地铁乘车码": "交通出行", "中国石化": "交通出行",
        "淘宝": "日用百货", "京东": "日用百货", "盒马鲜生": "日用百货",
        "万达影城": "文教娱乐", "腾讯视频": "文教娱乐", "优衣库": "服饰装扮",
        "中国移动": "通讯物流", "大药房": "医疗健康", "当当网": "文教娱乐",
    }
    for ts, _, typ, cp, prod, direction, amount, status, ono, mno, remark, _r in records:
        shifted = ts.replace(year=ts.year + 1)
        rows.append([
            shifted.strftime("%Y-%m-%d %H:%M:%S"), cat_of.get(cp, "其他"), cp, "", prod,
            direction, "%.2f" % amount, "余额宝", status, "2025" + ono[-14:],
            ("M2025" + mno[-12:]) if mno else "", remark,
        ])
    text = "\n".join(
        ",".join(('"%s"' % str(c).replace('"', '""')) if ("," in str(c) or '"' in str(c)) else str(c) for c in row)
        for row in rows
    )
    with open(path, "w", encoding="utf-8-sig", newline="") as fh:
        fh.write(text + "\n")


def main():
    os.makedirs(SAMPLE_DIR, exist_ok=True)
    recs = build_records()

    h1 = [r for r in recs if r[1] == "wechat" and r[0] < datetime(2024, 7, 1)]
    h2 = [r for r in recs if r[1] == "wechat" and r[0] >= datetime(2024, 7, 1)]
    # 埋坑 4：H2 文件里混入两条 H1 已导出的记录（模拟"区间重叠"）
    dup = h1[-2:]
    h2 = sorted(h2 + dup, key=lambda r: r[0])

    write_wechat_csv(h1, datetime(2024, 1, 1), datetime(2024, 6, 30, 23, 59, 59),
                     os.path.join(SAMPLE_DIR, "微信支付账单(20240101-20240630).csv"))

    rows = build_wechat_rows(h2, datetime(2024, 7, 1), datetime(2024, 12, 31, 23, 59, 59))
    with open(os.path.join(SAMPLE_DIR, "微信支付账单(20240701-20241231).xlsx"), "wb") as fh:
        fh.write(write_xlsx(rows))

    ali = [r for r in recs if r[1] == "alipay" and r[0] >= datetime(2024, 4, 1)]
    write_alipay_csv(ali, datetime(2024, 4, 1), datetime(2024, 12, 31, 23, 59, 59),
                     os.path.join(SAMPLE_DIR, "alipay_record_20240401_20241231.csv"))

    # 新版支付宝表头样例（手动上传试验用）：取 2024 年底一小段，平移到 2025 年
    write_alipay_new_csv([r for r in ali if r[0] >= datetime(2024, 12, 1)][:45],
                         datetime(2025, 12, 1), datetime(2025, 12, 31),
                         os.path.join(SAMPLE_DIR, "alipay_record_new_format_2025_样例.csv"))

    print("样例账单已生成 →", SAMPLE_DIR)
    for name in sorted(os.listdir(SAMPLE_DIR)):
        size = os.path.getsize(os.path.join(SAMPLE_DIR, name))
        print("  %-52s %7.1f KB" % (name, size / 1024))


if __name__ == "__main__":
    main()
