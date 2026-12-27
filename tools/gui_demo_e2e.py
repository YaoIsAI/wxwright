# gui_demo_e2e.py - browser acceptance for the desktop frontend in demo mode.
# Serves gui/ui/ on 127.0.0.1:8742 and drives every major control in Chrome via
# Playwright. Demo mode has no Tauri backend, so AI / push / bind actions are
# expected to show the demo-mode notice; this suite verifies layout, tokens,
# navigation, panels, modal primitives and i18n with zero JS runtime errors.

import subprocess
import sys
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
SHOTS = ROOT / "services" / "wxwright-sync" / "test" / "screenshots"
SHOTS.mkdir(exist_ok=True)
CHROME = r"C:\Program Files\Google\Chrome\Application\chrome.exe"
BASE = "http://127.0.0.1:8742/"

passed = []
failed = []
page_errors = []


def check(name, fn):
    try:
        fn()
        passed.append(name)
        print(f"PASS  {name}", flush=True)
    except Exception as exc:
        failed.append((name, str(exc)))
        print(f"FAIL  {name} - {exc}", flush=True)


def main():
    server = subprocess.Popen(
        [sys.executable, "-m", "http.server", "8742", "--bind", "127.0.0.1", "-d", "gui/ui"],
        cwd=str(ROOT),
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    time.sleep(0.8)
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(
                executable_path=CHROME, headless=False, args=["--no-sandbox", "--disable-gpu"]
            )
            page = browser.new_page(viewport={"width": 1440, "height": 900})
            page.set_default_timeout(10000)
            page.on("pageerror", lambda e: page_errors.append(str(e)))
            page.goto(BASE, wait_until="networkidle")
            page.wait_for_timeout(400)

            def step_tokens():
                links = page.eval_on_selector_all("link[rel=stylesheet]", "e => e.map(x => x.getAttribute('href'))")
                assert any(x.startswith("tokens.css?v=") for x in links), f"tokens.css not loaded: {links}"
                assert any(x.startswith("styles.css?v=") for x in links), f"styles.css not loaded: {links}"
                dialog_w = page.evaluate("getComputedStyle(document.documentElement).getPropertyValue('--ds-dialog-w-responsive').trim()")
                assert dialog_w, "unified responsive dialog width token missing"
                accent = page.evaluate("getComputedStyle(document.documentElement).getPropertyValue('--ds-alias-accent').trim()")
                bridge = page.evaluate("getComputedStyle(document.documentElement).getPropertyValue('--accent').trim()")
                assert accent and accent == bridge, f"token bridge broken: {accent} vs {bridge}"
                assert page.locator(".topbar").is_visible()
                page.screenshot(path=str(SHOTS / "desktop_01_main.png"), full_page=True)

            check("共享 token 载入且旧变量桥接一致", step_tokens)

            def step_platforms():
                page.click("#platform-trigger")
                items = page.locator(".pm-item")
                assert items.count() == 7, f"expected 7 platforms, got {items.count()}"
                items.nth(1).click()  # 小红书
                page.wait_for_timeout(250)
                assert "小红书" in page.locator("#platform-trigger").inner_text()
                page.click("#platform-trigger")
                page.locator(".pm-item").first.click()
                assert "微信公众号" in page.locator("#platform-trigger").inner_text()

            check("平台菜单 7 项切换与回切", step_platforms)

            def step_theme_and_device():
                page.select_option("#theme-select", "techblue")
                page.wait_for_timeout(200)
                assert page.locator("#theme-select").input_value() == "techblue"
                page.select_option("#theme-select", "minimal")
                page.locator(".seg-btn", has_text="Pixel 8").click()
                page.wait_for_timeout(150)
                assert page.locator(".seg-btn.active").inner_text() == "Pixel 8"
                page.locator(".seg-btn", has_text="iPhone 15 Pro").click()
                page.click("#btn-device-dark")
                page.wait_for_timeout(150)

            check("文章主题、设备预览与预览暗色按钮可用", step_theme_and_device)

            def step_sidebar_tabs():
                for label in ["草稿箱", "组件", "文章"]:
                    page.locator(".stab", has_text=label).click()
                    page.wait_for_timeout(150)
                    assert page.locator(".stab.active").inner_text() == label
                page.click("#btn-library")
                page.wait_for_timeout(150)

            check("侧栏文章/草稿箱/组件/文章库切换可用", step_sidebar_tabs)

            def step_validate():
                page.click("#btn-validate")
                page.wait_for_timeout(250)
                assert page.locator("#rule-chip").count() == 1

            check("合规校验按钮可用", step_validate)

            def step_ai_panels():
                page.click("#btn-ai")
                page.wait_for_timeout(200)
                assert page.locator(".chip", has_text="润色当前文章").is_visible()
                assert page.locator("#btn-ai-clear").is_visible()
                page.screenshot(path=str(SHOTS / "desktop_02_ai.png"), full_page=True)
                page.click("#btn-ai-close")
                page.wait_for_timeout(150)
                assert not page.locator(".chip", has_text="润色当前文章").is_visible()

            check("AI 助手面板与快捷组件打开/关闭", step_ai_panels)

            def step_i18n():
                page.click("#btn-lang")
                page.wait_for_timeout(250)
                assert page.locator("#btn-lang").inner_text().strip() == "中文"
                page.click("#btn-lang")
                page.wait_for_timeout(250)
                assert page.locator("#btn-lang").inner_text().strip() == "EN"

            check("中英双语切换双向可用", step_i18n)

            def step_settings_modal():
                page.click("#btn-settings")
                page.wait_for_timeout(250)
                navs = page.locator(".settings-nav-btn")
                assert navs.count() >= 5, f"settings nav count {navs.count()}"
                for label in ["公众号 API", "发布绑定", "ComfyUI", "关于", "AI Providers"]:
                    navs.filter(has_text=label).first.click()
                    page.wait_for_timeout(120)
                    assert "active" in (navs.filter(has_text=label).first.get_attribute("class") or "")
                page.screenshot(path=str(SHOTS / "desktop_03_settings.png"), full_page=True)
                page.locator("#modal-settings .modal-close").first.click()
                page.wait_for_timeout(250)
                assert not page.locator("#modal-settings").is_visible(), "设置弹窗关闭后仍可见"

            check("设置弹窗各分页与关闭按钮可用", step_settings_modal)

            def step_help_modal():
                assert not page.locator("#modal-settings").is_visible(), "设置弹窗未关闭"
                page.click("#btn-help")
                page.wait_for_timeout(250)
                assert page.locator("#modal-help").is_visible()
                assert page.locator("#modal-help .help-link").count() >= 10
                assert page.locator("#modal-help .settings-nav-btn").count() >= 5
                page.locator("#modal-help .modal-close").click()
                page.wait_for_timeout(200)
                page.click("#btn-agent")
                page.wait_for_timeout(250)
                assert page.locator(".mcp-btn:visible").count() >= 4
                page.locator(".modal-overlay:not([hidden]) .modal-close").first.click()
                page.wait_for_timeout(200)

            check("帮助引导与 Agent/MCP 接入弹窗可用", step_help_modal)

            def step_no_errors():
                assert not page_errors, f"JS runtime errors: {page_errors}"

            check("全程无 JS 运行时异常", step_no_errors)
            browser.close()
    finally:
        server.terminate()
        try:
            server.wait(timeout=5)
        except subprocess.TimeoutExpired:
            server.kill()

    print(f"\n汇总: PASS {len(passed)} / FAIL {len(failed)}")
    for name, err in failed:
        print(f"  - {name}: {err}")
    sys.exit(0 if not failed else 1)


if __name__ == "__main__":
    main()
