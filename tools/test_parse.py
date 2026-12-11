# -*- coding: utf-8 -*-
"""账单解析回归测试：专门钉住「导出说明文本」类问题。

运行：python tools/test_parse.py
覆盖：
  1. 微信 / 支付宝官方真实格式的头部说明（昵称 / 导出信息 / 特别提示 …）
  2. 表头被推到 40 行以外（用户报 422 的真实场景）
  3. 说明行里混入「时间」「金额」字样，不得误判为表头
  4. 平台名埋在深行
  5. 旧样例全部仍能解析
"""
import glob
import os
import sys

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, BASE)

from core.parse import parse_bill, table_rows, detect_platform, find_header  # noqa: E402

PASS, FAIL = 0, 0


def check(name, cond, detail=""):
    global PASS, FAIL
    if cond:
        PASS += 1
        print("  [PASS] %-46s %s" % (name, detail))
    else:
        FAIL += 1
        print("  [FAIL] %-46s %s" % (name, detail))


DATA_ROW = "2023-05-01 12:00:00,商户消费,星巴克,拿铁,支出,¥35.00,零钱,支付成功,ORD1,M1,/"
WX_HEADER = "交易时间,交易类型,交易对方,商品,收/支,金额(元),支付方式,当前状态,交易单号,商户单号,备注"

WX_REAL = """微信支付账单明细,,,,,,,,,,
微信昵称:[测试],,,,,,,,,,
起始时间:[2019-08-01 00:00:00] 终止时间:[2019-09-30 23:59:59],,,,,,,,,,
导出类型:[全部],,,,,,,,,,
导出时间:[2019-10-09 16:05:22],,,,,,,,,,
,,,,,,,,,,,
共43笔记录,,,,,,,,,,
收入:1笔 0.35元,,,,,,,,,,
支出:1笔 28.16元,,,,,,,,,,
中性交易:0笔 0.00元,,,,,,,,,,
注:,,,,,,,,,,
1. 充值/提现/理财通购买/零钱通存取/信用卡还款等交易,将计入中性交易,,,,,,,,,,
2. 本明细仅展示当前账单中的交易,不包括已删除的记录,,,,,,,,,,
3. 本明细仅供个人对账使用,,,,,,,,,,
,,,,,,,,,,,
----------------------微信支付账单明细列表--------------------,,,,,,,,,,
""" + WX_HEADER + "\n" + DATA_ROW + "\n"

ALI_REAL = """------------------------------------------------------------------------------------
导出信息：
姓名：xx
支付宝账户：xx@gmail.com
起始时间：[2023-02-10 00:00:00] 终止时间：[2023-02-13 23:59:59]
导出交易类型：[全部]
导出时间：[2023-02-13 09:12:52]
共66笔记录
收入：1笔 28.50元
支出：63笔 16.54元
不计收支：2笔 16.37元
特别提示：
1.本回单内容可表明支付宝受理了相应支付交易申请；
2.请勿将本回单作为收款方发货的凭据使用；
3.支付宝快捷支付等非余额支付方式可能既产生支付宝交易也同步产生银行交易；
4.本回单如经任何涂改、编造，均立即失去效力；
5.部分账单如：充值提现、账户转存等不计入为收入或者支出，记为不计收支类；
6.因统计逻辑不同，明细金额直接累加后，可能会和下方统计金额不一致；
7.禁止将本回单用于非法用途；
8.本明细仅展示当前账单中的交易，不包括已删除的记录；
------------------------支付宝（中国）网络技术有限公司 电子客户回单------------------------
交易时间 ,交易分类 ,交易对方 ,对方账号 ,商品说明 ,收/支 ,金额 ,收/付款方式 ,交易状态 ,交易订单号 ,商家订单号 ,备注 ,
2023-02-12 21:32:14 ,餐饮美食 ,星巴克 ,/ ,拿铁 ,支出 ,35.00 ,余额 ,交易成功 ,ORD2 ,M2 , ,
"""

# 说明行 Ultra 长 + 表头在第 40 行外
WX_LONG = "微信支付账单明细\n" + "".join(
    "说明行 %d：本账单仅供对账使用，请勿用于其他用途\n" % i for i in range(45)
) + WX_HEADER + "\n" + DATA_ROW + "\n"

# 说明行混入「时间」「金额」字样
WX_TRAP = ("微信支付账单明细\n微信昵称:[测试]\n"
           "导出时间:[2023-05-01 00:00:00] 金额单位:元 合计金额:35.00\n"
           "注:金额单位为元，起始时间见上方\n"
           + WX_HEADER + "\n" + DATA_ROW + "\n")

# 平台名埋在深行
ALI_DEEP = "".join("说明 %d\n" % i for i in range(30)) + \
    "支付宝账户：xx@gmail.com\n" + WX_HEADER + "\n" + DATA_ROW + "\n"
ALI_DEEP = ALI_DEEP.replace(WX_HEADER,
    "交易时间 ,交易分类 ,交易对方 ,商品说明 ,收/支 ,金额 ,交易订单号").replace(
    DATA_ROW, "2023-05-01 12:00:00 ,餐饮美食 ,星巴克 ,拿铁 ,支出 ,35.00 ,ORD3")


def parse(name, text):
    data = text.encode("utf-8")
    rows = table_rows(data)
    hi, col = find_header(rows)
    r = parse_bill(data, name)
    return hi, col, r


def main():
    print("\n=== 1. 微信官方真实头部 ===")
    hi, col, r = parse("wx.csv", WX_REAL)
    check("平台=微信", r["platform"] == "wechat", r["platform"])
    check("表头定位在数据行前", hi >= 15, "header_idx=%d" % hi)
    check("解析出 1 笔", r["parsed"] == 1, str(r["parsed"]))

    print("\n=== 2. 支付宝官方真实头部（特别提示 8 条）===")
    hi, col, r = parse("ali.csv", ALI_REAL)
    check("平台=支付宝", r["platform"] == "alipay", r["platform"])
    check("表头定位在说明后", hi >= 20, "header_idx=%d" % hi)
    check("解析出 1 笔", r["parsed"] == 1, str(r["parsed"]))

    print("\n=== 3. 表头在 40 行外（原 422 场景）===")
    hi, col, r = parse("long.csv", WX_LONG)
    check("表头定位成功", hi >= 45, "header_idx=%d" % hi)
    check("解析出 1 笔", r["parsed"] == 1, str(r["parsed"]))

    print("\n=== 4. 说明行混关键字不误判 ===")
    hi, col, r = parse("trap.csv", WX_TRAP)
    check("表头定位到真表头", hi == 4, "header_idx=%d" % hi)
    check("解析出 1 笔", r["parsed"] == 1, str(r["parsed"]))

    print("\n=== 5. 平台名埋在深行 ===")
    plat = detect_platform(table_rows(ALI_DEEP.encode("utf-8")), "bill.csv")
    check("平台=支付宝", plat == "alipay", plat)

    print("\n=== 6. 用户真实 xlsx 模板：微信（Excel 序列号时间）===")
    wx_tpl = os.path.join(os.path.dirname(BASE), "微信账单模板.xlsx")
    if os.path.isfile(wx_tpl):
        r = parse_bill(open(wx_tpl, "rb").read(), wx_tpl)
        check("平台=微信", r["platform"] == "wechat", r["platform"])
        check("解析出 2 笔", r["parsed"] == 2, "%d 笔" % r["parsed"])
        check("时间落在 2026-12-10",
              all(str(x["ts"]).startswith("2026-12-10") for x in r["records"]),
              r["records"][0]["ts"] if r["records"] else "无记录")
        check("时间无微秒毛刺",
              all("." not in x["ts"] for x in r["records"]),
              r["records"][0]["ts"] if r["records"] else "无记录")
        check("收入方向识别",
              any(x["direction"] == "income" for x in r["records"]), "")
    else:
        check("微信模板存在", False, "工作区未找到 微信账单模板.xlsx")

    print("\n=== 7. 用户真实 xlsx 模板：支付宝（记录时间/收支类型/分类）===")
    ali_tpl = os.path.join(os.path.dirname(BASE), "支付宝账单模板.xlsx")
    if os.path.isfile(ali_tpl):
        r = parse_bill(open(ali_tpl, "rb").read(), ali_tpl)
        check("平台=支付宝", r["platform"] == "alipay", r["platform"])
        check("解析出 2 笔", r["parsed"] == 2, "%d 笔" % r["parsed"])
        check("时间落在 2026-12-10",
              all(str(x["ts"]).startswith("2026-12-10") for x in r["records"]),
              r["records"][0]["ts"] if r["records"] else "无记录")
        check("不计收支识别",
              all(x["direction"] == "neutral" for x in r["records"]), "")
        check("分类映射（投资理财/退款）",
              {x["type"] for x in r["records"]} == {"投资理财", "退款"},
              ",".join(x["type"] for x in r["records"]))
    else:
        check("支付宝模板存在", False, "工作区未找到 支付宝账单模板.xlsx")

    print("\n=== 8. 现有全部样例仍可解析 ===")
    sample_dir = os.path.join(BASE, "samples")
    files = sorted(glob.glob(os.path.join(sample_dir, "*")))
    check("样例文件数 >= 4", len(files) >= 4, "%d 个" % len(files))
    for p in files:
        try:
            r = parse_bill(open(p, "rb").read(), p)
            check(os.path.basename(p), r["parsed"] > 0, "%d 笔" % r["parsed"])
        except Exception as e:
            check(os.path.basename(p), False, str(e)[:60])

    print("\n" + "=" * 60)
    print("结果：%d PASS / %d FAIL" % (PASS, FAIL))
    return 1 if FAIL else 0


if __name__ == "__main__":
    sys.exit(main())
