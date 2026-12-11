# -*- coding: utf-8 -*-
"""端到端验证分享卡片功能：真实浏览器登录、渲染、导出、生成快照。"""
import os
from playwright.sync_api import sync_playwright

BASE = "http://127.0.0.1:8848"
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "share_verify")
os.makedirs(OUT, exist_ok=True)

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1440, "height": 1000})
    errs = []
    page.on("pageerror", lambda e: errs.append(str(e)))
    page.on("console", lambda m: errs.append("console:" + m.text) if m.type == "error" else None)

    page.goto(BASE, wait_until="networkidle")
    # 登录
    page.fill("#authUsername", "persona_check")
    page.fill("#authPassword", "checkpass123")
    page.click("#authSubmit")
    page.wait_for_selector("#btnShare:not([hidden])", timeout=10000)
    print("[OK] 登录成功，分享按钮显示")

    # 打开分享弹窗
    page.click("#btnShare")
    page.wait_for_selector("#shareModal:not([hidden])", timeout=10000)
    page.wait_for_timeout(600)
    print("[OK] 分享弹窗打开")

    # 检查卡片 canvas 尺寸与像素非空
    dim = page.evaluate("""() => {
      const c = document.querySelector('#shareCanvas');
      const ctx = c.getContext('2d');
      const data = ctx.getImageData(0,0,c.width,c.height).data;
      let nonWhite = 0;
      for (let i=0;i<data.length;i+=400){ if (data[i]<245||data[i+1]<245||data[i+2]<245) nonWhite++; }
      return {w:c.width,h:c.height,nonWhite};
    }""")
    print("[卡片] 尺寸 %dx%d, 非白采样点 %d" % (dim["w"], dim["h"], dim["nonWhite"]))
    assert dim["w"] == 750 and dim["h"] > 600, "卡片尺寸异常"
    assert dim["nonWhite"] > 50, "卡片疑似空白"

    # 默认三模块：截图
    page.screenshot(path=os.path.join(OUT, "01_share_modal.png"), full_page=False)
    card_png = page.evaluate("() => document.querySelector('#shareCanvas').toDataURL('image/png')")
    with open(os.path.join(OUT, "02_card_default.png"), "wb") as f:
        import base64
        f.write(base64.b64decode(card_png.split(",", 1)[1]))
    print("[OK] 默认卡片已渲染并导出 PNG")

    # 勾选全部模块
    page.check("input[data-mod='biggest']")
    page.check("input[data-mod='monthly']")
    page.check("input[data-mod='merchants']")
    page.wait_for_timeout(400)
    dim2 = page.evaluate("() => {const c=document.querySelector('#shareCanvas');return {w:c.width,h:c.height};}")
    print("[卡片] 全模块尺寸 %dx%d" % (dim2["w"], dim2["h"]))
    assert dim2["h"] > dim["h"], "勾选更多模块后卡片应变高"
    page.screenshot(path=os.path.join(OUT, "03_all_modules.png"), full_page=False)
    print("[OK] 全模块渲染通过")

    # 取消敏感模块，生成链接与二维码
    page.uncheck("input[data-mod='merchants']")
    page.click("#shareMakeLink")
    page.wait_for_selector("#shareLinkBox:not([hidden])", timeout=10000)
    page.wait_for_timeout(600)
    url = page.input_value("#shareUrl")
    print("[链接] %s" % url)
    assert url.startswith(BASE + "/s/"), "链接格式异常"
    qrinfo = page.evaluate("""() => {
      const c = document.querySelector('#shareQr');
      const d = c.getContext('2d').getImageData(0,0,c.width,c.height).data;
      let dark=0; for(let i=0;i<d.length;i+=4){ if(d[i]<100&&d[i+1]<100&&d[i+2]<100) dark++; }
      return dark;
    }""")
    print("[二维码] 深色像素 %d" % qrinfo)
    assert qrinfo > 100, "二维码疑似空白"
    page.screenshot(path=os.path.join(OUT, "04_link_qr.png"), full_page=False)
    print("[OK] 链接与二维码生成通过")

    # 图片弹窗
    page.click("#shareViewImage")
    page.wait_for_selector("#imageModal:not([hidden])", timeout=5000)
    print("[OK] 图片大图弹窗打开")
    page.click("#imageClose")

    # 检查 JS 错误
    print("[JS 错误] %d 条" % len(errs))
    for e in errs[:10]:
        print("   ", e)

    browser.close()

print("=== 全部端到端验证通过 ===")
print("截图目录:", os.path.abspath(OUT))
