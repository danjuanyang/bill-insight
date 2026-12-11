# -*- coding: utf-8 -*-
"""验证海报卡片三套主题渲染 + 月度图点击 + 无 JS 错误。"""
from playwright.sync_api import sync_playwright
import base64
import os

OUT = "share_verify"
os.makedirs(OUT, exist_ok=True)

with sync_playwright() as p:
    b = p.chromium.launch(headless=True)
    pg = b.new_page(viewport={"width": 1440, "height": 900})
    errs = []
    pg.on("pageerror", lambda e: errs.append(str(e)))
    pg.goto("http://127.0.0.1:8848", wait_until="networkidle")
    pg.fill("#authUsername", "persona_check")
    pg.fill("#authPassword", "checkpass123")
    pg.click("#authSubmit")
    pg.wait_for_selector("#btnShare:not([hidden])")
    pg.click("#btnShare")
    pg.wait_for_selector("#shareModal:not([hidden])")
    pg.wait_for_timeout(500)

    # 主题数量与默认
    print("主题按钮数:", pg.locator(".theme-opt").count())
    print("默认激活主题:", pg.locator(".theme-opt.active").get_attribute("data-theme"))

    # 逐主题渲染（默认三模块）
    for theme in ["jade", "night", "sunrise"]:
        pg.click(f'.theme-opt[data-theme="{theme}"]')
        pg.wait_for_timeout(450)
        dim = pg.evaluate("() => { var c=document.querySelector('#shareCanvas'); return {w:c.width,h:c.height} }")
        data = pg.evaluate("() => document.querySelector('#shareCanvas').toDataURL('image/png')")
        fn = os.path.join(OUT, f"poster_{theme}.png")
        open(fn, "wb").write(base64.b64decode(data.split(",", 1)[1]))
        print(f"主题 {theme}: {dim['w']}x{dim['h']} -> {fn}")

    # 全模块（青绿）
    pg.click('.theme-opt[data-theme="jade"]')
    for mod in ["biggest", "monthly"]:
        pg.check(f'.mod-check input[data-mod="{mod}"]')
    pg.wait_for_timeout(500)
    dim = pg.evaluate("() => { var c=document.querySelector('#shareCanvas'); return {w:c.width,h:c.height} }")
    data = pg.evaluate("() => document.querySelector('#shareCanvas').toDataURL('image/png')")
    fn = os.path.join(OUT, "poster_all.png")
    open(fn, "wb").write(base64.b64decode(data.split(",", 1)[1]))
    print(f"全模块: {dim['w']}x{dim['h']} -> {fn}")

    # 月度图点击（全年）
    pg.click("#shareClose")
    pg.evaluate("() => document.querySelector('.nav-item[data-view=monthly]').click()")
    pg.wait_for_timeout(500)
    box = pg.locator("#chartMonth").bounding_box()
    pts = pg.evaluate("""() => {
        var el=document.querySelector('#chartMonth'), i=echarts.getInstanceByDom(el), o=i.getOption(), d=o.series[0].data;
        return d.map((v,k)=>i.convertToPixel({seriesIndex:0},[k,v/2]));
    }""")
    hits = 0
    for pair in pts:
        pg.evaluate("() => { var d=document.getElementById('drill-monthly'); if(d) d.innerHTML='' }")
        pg.mouse.click(box["x"] + pair[0], box["y"] + pair[1])
        pg.wait_for_timeout(120)
        if pg.evaluate("() => !!document.querySelector('#drill-monthly article.drill')"):
            hits += 1
    print(f"月度图柱中点击命中: {hits}/{len(pts)}")

    print("JS 错误数:", len(errs))
    for e in errs[:5]:
        print("  ERR:", e)
    b.close()
