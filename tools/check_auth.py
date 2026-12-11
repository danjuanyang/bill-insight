# -*- coding: utf-8 -*-
"""临时诊断：验证登录持久化与退出行为。"""
import urllib.error
import urllib.request

from playwright.sync_api import sync_playwright

BASE = "http://127.0.0.1:8848"

with sync_playwright() as p:
    b = p.chromium.launch(headless=True)
    ctx = b.new_context()
    pg = ctx.new_page()
    errs = []
    pg.on("pageerror", lambda e: errs.append(str(e)))

    pg.goto(BASE, wait_until="networkidle")
    print("初始是否显示登录页:", not pg.locator("#authScreen").is_hidden())

    pg.fill("#authUsername", "persona_check")
    pg.fill("#authPassword", "checkpass123")
    pg.click("#authSubmit")
    pg.wait_for_selector("#btnShare:not([hidden])", timeout=10000)
    token = pg.evaluate("() => localStorage.getItem('bill-insight-token')")
    print("登录后是否显示登录页:", not pg.locator("#authScreen").is_hidden())
    print("localStorage token:", bool(token))
    print("用户名显示:", pg.locator("#userName").inner_text())

    pg.reload(wait_until="networkidle")
    pg.wait_for_timeout(800)
    print("刷新后是否显示登录页:", not pg.locator("#authScreen").is_hidden(), "(应为 False)")
    print("刷新后用户名:", pg.locator("#userName").inner_text(), "(应为 persona_check)")

    pg2 = ctx.new_page()
    pg2.goto(BASE, wait_until="networkidle")
    pg2.wait_for_timeout(800)
    print("新标签是否显示登录页:", not pg2.locator("#authScreen").is_hidden())
    print("新标签用户名:", pg2.locator("#userName").inner_text())
    pg2.close()

    pg.click("#btnLogout")
    pg.wait_for_timeout(500)
    print("退出后 authScreen 显示:", not pg.locator("#authScreen").is_hidden(), "(应为 True)")
    print("退出后 localStorage token:", pg.evaluate("() => localStorage.getItem('bill-insight-token')"))
    print("退出提示:", pg.locator("#toast").inner_text())

    # 端到端确认服务端会话已失效
    req = urllib.request.Request(BASE + "/api/auth/me", headers={"Authorization": "Bearer " + token})
    try:
        urllib.request.urlopen(req, timeout=5)
        print("退出后旧 token 调 /api/auth/me: HTTP 200 (FAIL，会话未清除)")
    except urllib.error.HTTPError as e:
        print("退出后旧 token 调 /api/auth/me: HTTP", e.code, "(应为 401)")

    pg.reload(wait_until="networkidle")
    pg.wait_for_timeout(500)
    print("退出后刷新是否显示登录页:", not pg.locator("#authScreen").is_hidden(), "(应为 True)")

    print("JS 错误数:", len(errs))
    for e in errs[:5]:
        print("  ERR:", e)
    b.close()
