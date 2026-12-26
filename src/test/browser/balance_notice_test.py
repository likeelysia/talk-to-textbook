"""Exercise both roles and recovery with deterministic, local-only browser responses."""
from pathlib import Path
from urllib.parse import urlsplit
from playwright.sync_api import sync_playwright, expect
import mimetypes

STATIC = Path(__file__).resolve().parents[2] / "main/resources/static"


def check(page, width):
    errors, queries = [], []
    role, state = "USER", "low"
    page.on("pageerror", lambda error: errors.append(str(error)))

    def respond(route):
        url = urlsplit(route.request.url)
        path = url.path
        if not path.startswith("/api/"):
            file = (STATIC / path.lstrip("/")).resolve()
            if STATIC in file.parents and file.is_file():
                route.fulfill(path=file, content_type=mimetypes.guess_type(str(file))[0] or "application/octet-stream")
            else:
                route.fulfill(status=404)
        elif path == "/api/auth/me":
            route.fulfill(json={"authenticated": True, "userId": "one", "role": role})
        elif path == "/api/admin/accounts/balance":
            queries.append((role, url.query))
            route.fulfill(json={"state": state, "checkedAt": 1800000000000, "amounts": {"CNY": "3.78"}})
        elif path == "/api/conversations":
            route.fulfill(json={"conversations": [{"id":"default", "title":"测试"}]})
        elif path == "/api/agent/stream":
            route.fulfill(content_type="text/event-stream", body='event: error\ndata: {"message":"AI 服务额度已用完，请联系管理员补充余额后重试。"}\n\n')
        else:
            route.fulfill(json={"count":0, "accounts":[], "messages":[], "id":"default"})

    page.route("**/*", respond)
    for role in ["USER", "ADMIN"]:
        page.goto("http://test.invalid/study.html")
        notice = page.locator("#balanceNotice")
        expect(page.locator("#send")).to_be_enabled()
        if role == "USER":
            expect(notice).to_be_hidden()
            page.goto("http://test.invalid/admin.html")
            expect(page.locator("#denied")).to_be_visible()
            assert not queries
            continue
        expect(notice).to_contain_text("余额偏低")
        assert "3.78" not in notice.inner_text()
        state = "empty"
        page.locator("#question").fill("测试问题")
        page.locator("#send").click()
        expect(page.locator(".bubble.error").last).to_contain_text("补充余额")
        expect(notice).to_contain_text("余额不足")
        page.locator("#balanceLink").click()
        expect(page.locator("#balanceStatus")).to_contain_text("余额不足")
        for state, expected in [("unknown","暂时查不到"),("low","¥3.78"),("normal","余额充足")]:
            page.locator("#refreshBalance").click()
            expect(page.locator("#balanceStatus")).to_contain_text(expected)
            assert queries[-1] == ("ADMIN","refresh=true")
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        assert not errors, errors
        print("PASS", width, "roles, low, 402, unknown, refresh and recovery")


if __name__ == "__main__":
    with sync_playwright() as pw:
        edge = Path("C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe")
        browser = pw.chromium.launch(headless=True, executable_path=str(edge) if edge.exists() else None)
        for width in [390, 1440]:
            ctx = browser.new_context(viewport={"width": width, "height": 844}, is_mobile=width < 500)
            check(ctx.new_page(), width)
            ctx.close()
        browser.close()
