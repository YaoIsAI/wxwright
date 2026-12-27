# ui_e2e.py - real-browser acceptance for wxwright-sync.
# Starts demo-harness.mjs (mock WeChat + real sync server + real wxwright CLI)
# and drives every button, component and workflow in visible Chrome via Playwright.
# All assertions check actual DOM / network results; screenshots are saved to
# test/screenshots/ as evidence. Requires: pip install playwright + local Chrome.

import os
import re
import subprocess
import sys
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

HERE = Path(__file__).resolve().parent
SHOTS = HERE / "screenshots"
SHOTS.mkdir(exist_ok=True)
CHROME = r"C:\Program Files\Google\Chrome\Application\chrome.exe"
IMAGE_HOST = "images.example.test"

passed = []
failed = []
page_errors = []
console_errors = []


def check(name, fn):
    try:
        fn()
        passed.append(name)
        print(f"PASS  {name}", flush=True)
    except Exception as exc:
        failed.append((name, str(exc)))
        print(f"FAIL  {name} - {exc}", flush=True)


def start_harness():
    proc = subprocess.Popen(
        ["node", "test/demo-harness.mjs"],
        cwd=str(HERE.parent),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    deadline = time.time() + 25
    base = None
    password = None
    while time.time() < deadline:
        line = proc.stdout.readline()
        if not line:
            break
        if line.startswith("DEMO_READY "):
            base = line.strip().split(" ", 1)[1]
        elif line.startswith("DEMO_PASSWORD "):
            password = line.strip().split(" ", 1)[1]
        if base and password:
            return proc, base, password
    err = proc.stderr.read() if proc.poll() is not None else "(timeout)"
    raise RuntimeError(f"harness failed to start: {err}")


def assert_in(needle, text, label):
    if needle not in text:
        raise AssertionError(f"{label} expected {needle!r}, got {text[:300]!r}")


def main():
    proc, base, password = start_harness()
    print(f"HARNESS {base}", flush=True)
    auth_url_seen = []
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(
                executable_path=CHROME,
                headless=False,
                args=["--no-sandbox", "--disable-gpu"],
            )
            context = browser.new_context(viewport={"width": 1440, "height": 900})
            page = context.new_page()
            page.set_default_timeout(12000)
            page.on("pageerror", lambda e: page_errors.append(str(e)))
            page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)
            page.on("response", lambda r: print(f"  [HTTP {r.status}] {r.url}", flush=True) if r.status >= 400 and not r.url.startswith("https://mp.weixin.qq.com") else None)
            # Fulfill the external WeChat QR URL with a harmless stub page so the
            # browser navigates cleanly instead of landing on chrome-error.
            page.route("https://mp.weixin.qq.com/**", lambda route: (
                auth_url_seen.append(route.request.url),
                route.fulfill(status=200, content_type="text/html; charset=utf-8",
                              body="<html><body>WeChat QR authorization stub</body></html>"),
            ))

            page.goto(base, wait_until="networkidle")

            def step_frame():
                assert page.locator("#app.ds-appframe").is_visible()
                assert page.locator("#loginCard").is_visible()
                accent = page.evaluate(
                    "getComputedStyle(document.documentElement)"
                    ".getPropertyValue('--ds-alias-accent').trim()"
                )
                assert accent, "design token --ds-alias-accent missing"
                assert page.locator(".ds-sidebar").is_visible()
                page.screenshot(path=str(SHOTS / "01_login_light.png"), full_page=True)

            check("三栏框架与登录卡可见，design token 生效", step_frame)

            def step_bad_login():
                page.fill("#password", "wrong-password")
                page.click("#loginForm button[type=submit]")
                page.locator("#loginError").wait_for(state="visible")
                assert_in("口令", page.locator("#loginError").inner_text(), "登录错误提示")

            check("错误口令登录被拒且显示错误提示", step_bad_login)

            def step_login():
                page.fill("#password", password)
                page.click("#loginForm button[type=submit]")
                page.locator("#workbench").wait_for(state="visible")
                assert page.locator("#logoutBtn").is_visible()
                assert_in("已收到", page.locator("#ticketState").inner_text(), "票据状态")
                assert_in("已就绪", page.locator("#tokenState").inner_text(), "令牌状态")
                page.screenshot(path=str(SHOTS / "02_workbench_light.png"), full_page=True)

            check("正确口令登录，状态卡显示票据与令牌就绪", step_login)

            def step_bind_url():
                page.click("#bindBtn")
                time.sleep(0.8)
                if page.locator("#statusError").is_visible():
                    raise AssertionError(f"statusError: {page.locator('#statusError').inner_text()}")
                assert auth_url_seen, "未发起微信授权跳转"
                url = auth_url_seen[-1]
                assert_in("componentloginpage", url, "授权页 URL")
                assert_in("pre_auth_code=", url, "预授权码")

            check("扫码绑定按钮生成真实微信官方授权页 URL", step_bind_url)

            def step_bind_accounts():
                for code in ["test-auth-code", "test-auth-code-nopublish"]:
                    resp = page.goto(f"{base}/auth/callback?auth_code={code}", wait_until="domcontentloaded")
                    assert resp.status in (200, 302), f"callback status {resp.status}"
                    page.wait_for_timeout(400)
                page.goto(base, wait_until="networkidle")
                rows = page.locator("#authorizerRows tr").count()
                assert rows == 2, f"expected 2 accounts, got {rows}"
                assert_in("测试公众号", page.locator("#authorizerRows").inner_text(), "账号列表")
                assert "仅草稿箱" in page.locator("#authorizerRows").inner_text()
                assert page.locator("#sidebarAccounts .ds-sidebar-row").count() == 2

            check("授权回调落库：已认证号与未认证号出现在表格和侧栏", step_bind_accounts)

            def step_theme():
                before = page.evaluate("document.documentElement.getAttribute('data-ds-theme')")
                page.click("#themeToggle")
                after = page.evaluate("document.documentElement.getAttribute('data-ds-theme')")
                assert before != after, "主题未切换"
                bg = page.evaluate("getComputedStyle(document.documentElement).getPropertyValue('--ds-alias-background').trim()")
                assert bg, "暗色主题背景变量缺失"
                page.wait_for_timeout(350)  # let 150ms color transitions settle
                page.screenshot(path=str(SHOTS / "03_workbench_dark.png"), full_page=True)
                page.click("#themeToggle")
                assert page.evaluate("document.documentElement.getAttribute('data-ds-theme')") == before

            check("明暗主题切换可逆且 token 生效", step_theme)

            def step_frame_controls():
                page.click("#sidebarToggle")
                assert page.locator("#app").get_attribute("data-sidebar") == "collapsed"
                assert page.locator("#rail").is_visible()
                page.locator("[data-action=expand-sidebar]").click()
                assert page.locator("#app").get_attribute("data-sidebar") == "expanded"
                assert page.locator(".ds-sidebar").is_visible()
                page.locator(".ds-sidebar [data-action=refresh]").click()
                page.wait_for_timeout(300)
                assert_in("已就绪", page.locator("#tokenState").inner_text(), "刷新后令牌状态")

            check("侧栏折叠/导轨展开/刷新按钮全部可用", step_frame_controls)

            def step_convert():
                page.fill("#syncTitle", "本地自动化验收文章")
                page.fill("#syncAuthor", "AI瑶")
                page.fill("#syncDigest", "自动化端到端验证摘要")
                page.fill("#syncThumb", f"http://{IMAGE_HOST}/cover.jpg")
                markdown = (
                    "# 本地验收标题\n\n"
                    "第一段正文。\n\n"
                    f"![配图](http://{IMAGE_HOST}/test-image.jpg)\n\n"
                    "结尾段落。"
                )
                page.fill("#syncMarkdown", markdown)
                page.click("#convertBtn")
                page.locator("#convertResult").wait_for(state="visible")
                result = page.locator("#convertResult").inner_text()
                assert "chars" in result or "R-" in result, f"转换结果异常: {result}"
                assert page.locator("#markdownPanel").is_visible()
                assert not page.locator("#htmlPanel").is_visible()

            check("Markdown 模式调用真实 wxwright 引擎转换成功", step_convert)

            def step_sync_markdown():
                page.click("#syncBtn")
                page.locator("#syncResult").wait_for(state="visible")
                text = page.locator("#syncResult").inner_text()
                assert_in("test-draft-media-id", text, "草稿 ID")
                assert not page.locator("#syncWarnings").is_visible()
                assert_in("本地自动化验收文章", page.locator("#recordRows").inner_text(), "记录表")
                assert page.locator("#publishBtn").is_visible()

            check("同步到草稿箱成功（含真实远程图上传换链）并记录落库", step_sync_markdown)

            def step_publish():
                page.click("#publishBtn")
                page.locator("#confirmBackdrop").wait_for(state="visible")
                modal_w = page.eval_on_selector("#confirmBackdrop .ds-modal", "e => e.getBoundingClientRect().width")
                assert abs(modal_w - 560) < 2, f"unified dialog width expected 560px, got {modal_w}"
                card_w = page.eval_on_selector("#workbench .ds-card", "e => e.getBoundingClientRect().width")
                assert card_w <= 960.5, f"card width should cap at 960px, got {card_w}"
                page.click("#confirmOk")
                page.wait_for_timeout(400)
                assert_in("test-publish-id", page.locator("#syncResult").inner_text(), "发布 ID")
                assert page.locator("#publishStatusBtn").is_visible()

            check("发布按钮与确认弹窗工作，返回 publish_id", step_publish)

            def step_publish_status():
                page.click("#publishStatusBtn")
                page.wait_for_timeout(400)
                text = page.locator("#syncResult").inner_text()
                assert_in("已发布", text, "发布状态")
                assert_in("mp.weixin.qq.com", text, "文章链接")
                assert_in("已发布", page.locator("#recordRows").inner_text(), "记录状态回写")

            check("发布状态轮询显示已发布与文章链接", step_publish_status)

            def step_record_details():
                page.locator("#recordRows button").first.click()
                page.locator("#app[data-details=open]").wait_for()
                body = page.locator("#detailsBody").inner_text()
                assert_in("test-publish-id", body, "详情中的 publishId")
                assert_in("test-draft-media-id", body, "详情中的草稿 ID")
                page.screenshot(path=str(SHOTS / "04_details_record.png"), full_page=True)
                page.click("#detailsClose")
                assert page.locator("#app").get_attribute("data-details") == "closed"

            check("同步记录「查看」打开右侧详情并可关闭", step_record_details)

            def step_html_mode_warnings():
                page.locator(".mode-tab[data-mode=html]").click()
                assert page.locator("#htmlPanel").is_visible()
                page.fill("#syncTitle", "SSRF 与告警验收")
                page.fill(
                    "#syncContent",
                    '<p><img src="http://127.0.0.1/secret.jpg"></p><p>正文</p>',
                )
                page.click("#syncBtn")
                page.locator("#syncWarnings").wait_for(state="visible")
                assert_in("拒绝内网", page.locator("#syncWarnings").inner_text(), "告警内容")
                page.screenshot(path=str(SHOTS / "05_warnings.png"), full_page=True)

            check("HTML 模式同步展示 warnings（内网图片被拒且可见）", step_html_mode_warnings)

            def step_blocking_force():
                page.fill("#syncTitle", "阻塞违规验收")
                page.fill(
                    "#syncContent",
                    '<section style="width:600px"><p>固定宽度正文</p></section>',
                )
                # 第一次：服务端合规校验拒绝（409），前端弹确认框
                page.click("#syncBtn")
                page.locator("#confirmBackdrop").wait_for(state="visible")
                assert_in("阻塞级", page.locator("#confirmMessage").inner_text(), "强制同步确认提示")
                page.click("#confirmCancel")
                page.locator("#syncError").wait_for(state="visible")
                assert_in("阻塞级", page.locator("#syncError").inner_text(), "拒绝提示")
                # 第二次：显式确认后强制同步成功并带 force 提示
                page.click("#syncBtn")
                page.locator("#confirmBackdrop").wait_for(state="visible")
                page.click("#confirmOk")
                page.locator("#syncWarnings").wait_for(state="visible")
                assert_in("强制同步", page.locator("#syncWarnings").inner_text(), "强制同步告警")
                assert "阻塞违规验收" in page.locator("#recordRows").inner_text()

            check("阻塞级违规需显式确认强制同步（409 阻断链路）", step_blocking_force)

            def step_account_details_and_drafts():
                page.locator("#sidebarAccounts .ds-sidebar-row").first.click()
                page.locator("#app[data-details=open]").wait_for()
                page.wait_for_timeout(500)
                assert_in("草稿箱", page.locator("#detailsBody").inner_text(), "详情面板")
                details = page.locator("#detailsBody")
                assert details.locator(".ds-row").count() >= 2, "草稿箱列表为空"
                # Edit first draft title via inline input
                details.locator("button", has_text="编辑").first.click()
                inp = details.locator("input.ds-input")
                inp.wait_for(state="visible")
                inp.fill("已修改的草稿标题")
                details.locator("button", has_text="确认").first.click()
                page.wait_for_timeout(600)
                assert_in("已修改的草稿标题", details.inner_text(), "草稿标题更新")
                page.screenshot(path=str(SHOTS / "06_drafts_details.png"), full_page=True)
                # Delete that draft
                details.locator("button.ds-btn--danger", has_text="删除").first.click()
                page.locator("#confirmBackdrop").wait_for(state="visible")
                page.click("#confirmOk")
                page.wait_for_timeout(600)
                assert "已修改的草稿标题" not in details.inner_text(), "草稿删除未生效"

            check("侧栏公众号详情与草稿箱改标题/删除全链路可用", step_account_details_and_drafts)

            def step_nopublish_48001():
                page.select_option("#syncAppid", "wx-test-nopublish")
                page.fill("#syncTitle", "未认证号发布分支")
                page.fill("#syncContent", "<p>正文</p>")
                page.click("#syncBtn")
                page.locator("#syncResult").wait_for(state="visible")
                page.click("#publishBtn")
                page.locator("#confirmBackdrop").wait_for(state="visible")
                page.click("#confirmOk")
                page.locator("#syncError").wait_for(state="visible")
                assert_in("无发布接口权限", page.locator("#syncError").inner_text(), "48001 中文错误")

            check("未认证号发布返回明确中文无权限提示", step_nopublish_48001)

            def step_unbind():
                # Unbind the nopublish account from the main table
                row = page.locator("#authorizerRows tr", has_text="wx-test-nopublish")
                row.locator("button", has_text="解绑").click()
                page.locator("#confirmBackdrop").wait_for(state="visible")
                page.click("#confirmOk")
                page.wait_for_timeout(500)
                assert page.locator("#authorizerRows tr").count() == 1

            check("解绑按钮与确认弹窗生效", step_unbind)

            def step_logout_login():
                page.click("#logoutBtn")
                page.locator("#loginCard").wait_for(state="visible")
                assert page.locator("#app").get_attribute("data-details") == "closed"
                page.fill("#password", password)
                page.click("#loginForm button[type=submit]")
                page.locator("#workbench").wait_for(state="visible")
                assert page.locator("#authorizerRows tr").count() == 1

            check("退出登录与重新登录恢复状态", step_logout_login)

            def step_responsive_dialog():
                page.set_viewport_size({"width": 480, "height": 900})
                w = page.evaluate("""() => {
                    const d = document.createElement('div');
                    d.className = 'ds-modal';
                    document.body.appendChild(d);
                    const r = d.getBoundingClientRect().width;
                    d.remove();
                    return r;
                }""")
                assert abs(w - 448) < 2, f"480px viewport should yield 448px dialog, got {w}"
                page.set_viewport_size({"width": 1440, "height": 900})

            check("弹窗宽度响应式公式在窄屏自动收窄", step_responsive_dialog)

            def step_no_runtime_errors():
                assert not page_errors, f"page errors: {page_errors}"
                # 401: deliberate bad-password / unauthenticated probe.
                # 403: expected 48001 branch. 409: deliberate blocking-violation probe.
                expected = ("401 (Unauthorized)", "403 (Forbidden)", "409 (Conflict)")
                unexpected = [e for e in console_errors if not any(x in e for x in expected)]
                assert not unexpected, f"unexpected console errors: {unexpected}"

            check("全程无 JS 运行时错误与 console error", step_no_runtime_errors)

            browser.close()
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=8)
        except subprocess.TimeoutExpired:
            proc.kill()

    print(f"\n汇总: PASS {len(passed)} / FAIL {len(failed)}")
    for name, err in failed:
        print(f"  - {name}: {err}")
    print(f"截图: {SHOTS}")
    sys.exit(0 if not failed else 1)


if __name__ == "__main__":
    main()
