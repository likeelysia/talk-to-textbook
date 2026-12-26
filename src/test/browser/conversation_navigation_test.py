"""Headless test against the real study page with synthetic, deliberately reordered responses."""
from pathlib import Path
from urllib.parse import urlsplit
import mimetypes
from playwright.sync_api import sync_playwright, expect

STATIC = Path(__file__).resolve().parents[2] / "main/resources/static"
CONVS = [{"id": k, "title": k, "scopeId": "B" if k == "A" else k} for k in ("default", "A", "B", "C")]


def run(page, mobile):
    pending, writes, errors = [], [], []
    hold = set()
    page.on("pageerror", lambda error: errors.append(str(error)))

    def handle(route):
        req = route.request
        u = urlsplit(req.url)
        path = u.path
        if path in hold:
            pending.append(route)
            return
        if not path.startswith("/api/"):
            file = STATIC / path.lstrip("/")
            if file.is_file() and STATIC in file.resolve().parents:
                route.fulfill(path=file, content_type=mimetypes.guess_type(str(file))[0] or "application/octet-stream")
            else:
                route.fulfill(status=404)
            return
        if req.method != "GET":
            writes.append((path, req.post_data_json if req.post_data else u.query))
        if path == "/api/conversations":
            route.fulfill(json={"conversations": CONVS, "memoryRoots": {"A": "B", "B": "B"}})
        elif path.startswith("/api/conversations/"):
            k = path.split("/")[-1]
            route.fulfill(json={"id": k, "messages": [{"role":"user","content":"latest " + k}]})
        elif path == "/api/agent/stream":
            route.fulfill(content_type="text/event-stream", body='event: done\ndata: {"answer":"ok","trace":[]}\n\n')
        elif path == "/api/auth/me":
            route.fulfill(json={"authenticated":True,"userId":"test"})
        elif path == "/api/memory/group":
            route.fulfill(json={"scopeId":"B", "members":CONVS[1:3], "confirmation":"currentGroup"})
        else:
            route.fulfill(json={"count":0, "savedCount":1})

    page.route("**/*", handle)
    page.goto("http://test.invalid/study.html")
    messages = page.locator("#messages")
    expect(messages).to_have_text("latest default")

    def select(k):
        if mobile and not page.locator("#convList").is_visible():
            page.locator("#mobileMenu").click()
        page.locator(f'.conv-item[data-conversation-id="{k}"] .conv-title').click()

    def check(k):
        expect(messages).to_have_text("latest " + k)
        expect(page.locator(".conv-item.active .conv-title")).to_have_text(k)
        expect(page.locator("#send")).to_be_enabled()

    def wait_for(count):
        for _ in range(100):
            if len(pending) == count:
                return
            page.wait_for_timeout(20)
        raise AssertionError([r.request.url for r in pending])

    # Late list and late thread must not reset an already rendered selection.
    hold.update(["/api/conversations", "/api/conversations/A"])
    select("A")
    wait_for(2)
    expect(page.locator("#send")).to_be_disabled()
    assert "latest default" not in messages.inner_text()
    hold.clear()
    select("B")
    check("B")
    for r in pending:
        r.fulfill(json={"id":"A","messages":[{"role":"user","content":"old A"}],"conversations":CONVS[:2]})
    pending.clear()
    page.wait_for_timeout(100)
    check("B")
    # A -> B -> A. The first A succeeds late, B fails late.
    hold.update(["/api/conversations/A","/api/conversations/B"])
    select("A")
    wait_for(1)
    select("B")
    wait_for(2)
    hold.clear()
    select("A")
    check("A")
    pending[1].fulfill(status=400,json={"error":"会话不存在"})
    pending[0].fulfill(json={"id":"A","messages":[{"role":"user","content":"old A"}]})
    page.wait_for_timeout(100)
    check("A")
    page.locator("#noteBtn").click()
    page.locator(".pick-box").check()
    page.locator("#noteSave").click()
    expect(page.locator(".pick-box")).to_have_count(0)
    assert ("/api/notes", {"conversationId":"A","indexes":[0]}) in writes, writes
    page.locator("#question").fill("draft")
    page.locator("#images").set_input_files({"name":"a.png","mimeType":"image/png",
        "buffer":page.locator("#noteBtn").screenshot()})
    expect(page.locator("#thumbs img").first).to_be_visible()
    page.evaluate("window.dispatchEvent(new Event('focus'))")
    page.wait_for_timeout(120)
    expect(page.locator("#question")).to_have_value("draft")
    expect(page.locator("#thumbs img").first).to_be_visible()
    page.locator("#thumbs button").last.click()
    expect(page.locator("#thumbs img")).to_have_count(0)
    page.locator("#send").click()
    expect(messages).to_contain_text("ok")
    assert any(k == "/api/agent/stream" and body["conversationId"] == "A" for k,body in writes)
    for k in ("A","B"):
        if k == "B":
            select("B")
            check("B")
        if mobile:
            page.locator("#mobileMenu").click()
        page.locator("#openMemory").click()
        expect(page.locator("#memScopeHint")).to_contain_text("「A」、「B」")
        expect(page.locator("#memScope option:checked")).to_contain_text("共用" if k == "A" else "提供共享")
        page.locator("#memForgetAll").click()
        expect(page.locator("#uiText")).to_contain_text("2 个对话")
        page.locator("#uiCancel").click()
        assert not any(p == "/api/memory" for p,_ in writes)
        if k == "B":
            page.locator("#memForgetAll").click()
            page.locator("#uiOk").click()
            expect(page.locator("#memForgetAll")).to_be_enabled()
            assert ("/api/memory","conversationId=B&confirmation=currentGroup") in writes
        page.locator("#closeMemory").click()
    assert not errors, errors
    print("PASS", "mobile" if mobile else "desktop", "A-B, A-B-A, notes, image, send, shared clear and cancel")


if __name__ == "__main__":
    with sync_playwright() as pw:
        edge = Path("C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe")
        browser = pw.chromium.launch(headless=True, executable_path=str(edge) if edge.exists() else None)
        try:
            for mobile in [False, True]:
                ctx = browser.new_context(viewport={"width":390 if mobile else 1440, "height":844 if mobile else 940},
                                          is_mobile=mobile, has_touch=mobile)
                page = ctx.new_page()
                page.set_default_timeout(5000)
                run(page, mobile)
                ctx.close()
        finally:
            browser.close()
