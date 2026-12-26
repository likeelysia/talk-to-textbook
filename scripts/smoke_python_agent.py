"""Run a disposable Spring Boot application and a loopback model. No real credentials or data."""
import http.client
import http.server
import json
import os
from pathlib import Path
import secrets
import socket
import subprocess
import sys
import tempfile
import threading
import time
from http.cookies import SimpleCookie
from urllib.parse import urlencode


def encode(value):
    return json.dumps(value, ensure_ascii=False).encode()


class Model(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b'{"status":"UP"}')

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        last = body["messages"][-1]
        if "simulate-402" in str(last.get("content")):
            self.send_response(402)
            self.end_headers()
            self.wfile.write(encode({"error":{"message":"private-trace-sentinel","code":"insufficient_balance_error"}}))
            return
        if last["role"] == "tool":
            assert last.get("tool_call_id") == "c1" and "42" in last["content"]
            message = {"content": "结果是42"}
        else:
            assert "calculator" in [d["function"]["name"] for d in body["tools"]]
            message = {"content": "计算中", "tool_calls": [
                {"id": "c1", "type": "function", "function": {
                    "name": "calculator", "arguments": '{"expression":"6*7"}'}}]}
        self.send_response(200)
        if body.get("stream"):
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            if "tool_calls" in message:
                message["tool_calls"][0]["index"] = 0
            self.wfile.write(b'data: ' + encode({"choices": [{"delta": message}]}) + b'\n\ndata: [DONE]\n\n')
        else:
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(encode({"choices": [{"message": message}]}))


def smoke(jar):
    with tempfile.TemporaryDirectory() as temp, http.server.ThreadingHTTPServer(("127.0.0.1", 0), Model) as model:
        threading.Thread(target=model.serve_forever, daemon=True).start()
        model_url = f"http://127.0.0.1:{model.server_port}"
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        password = secrets.token_urlsafe(24)
        env = {k: v for k, v in os.environ.items() if k.upper() in (
            "SYSTEMROOT", "PATH", "TEMP", "TMP", "JAVA_HOME", "LANG", "WINDIR", "FA_AGENT_PYTHON")}
        env.update(FA_AUTH_USERNAME="localcheck", FA_AUTH_PASSWORD=password,
                   FA_DEEPSEEK_API_KEY="test", FA_DEEPSEEK_URL=model_url + "/completions",
                   FA_EMBEDDING_URL=model_url, FA_MEMORY_LONG_TERM="false")
        log = Path(temp) / "smoke.log"
        cookies = {}
        csrf = {}

        def request(path, data=None, form=False, method=None, expected=200):
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=25)
            headers = {"Cookie": "; ".join(f"{k}={v}" for k, v in cookies.items()), **csrf}
            payload = None
            if data is not None:
                if form:
                    payload = urlencode(data)
                    headers["Content-Type"] = "application/x-www-form-urlencoded"
                else:
                    payload = encode(data)
                    headers["Content-Type"] = "application/json"
            conn.request(method or ("GET" if data is None else "POST"), path, payload, headers)
            response = conn.getresponse()
            for k, header in response.getheaders():
                if k.lower() == "set-cookie":
                    for name, item in SimpleCookie(header).items():
                        cookies[name] = item.value
            result = response.read().decode()
            conn.close()
            if form:
                assert response.status == 302 and "error" not in response.headers["Location"], "login"
                return
            assert response.status == expected, (path, response.status)
            return result if path.endswith("/stream") else json.loads(result)

        def token():
            value = request("/api/auth/csrf")
            csrf[value["headerName"]] = value["token"]

        with log.open("wb") as out:
            process = subprocess.Popen(["java", "-Xmx200m", "-XX:ActiveProcessorCount=2",
                "-Dfile.encoding=UTF-8", "-jar", str(jar.resolve()), "--server.address=127.0.0.1",
                f"--server.port={port}"], cwd=temp, env=env, stdout=out, stderr=subprocess.STDOUT)
            try:
                for i in range(160):
                    if process.poll() is not None:
                        raise RuntimeError("Spring Boot exited")
                    try:
                        status = request("/api/health")
                        break
                    except OSError:
                        time.sleep(.5)
                else:
                    raise RuntimeError("startup timeout")
                assert status["agentEngine"] == "python" and status["knowledgeCount"] == 0
                token()
                request("/login", {"username": "localcheck", "password": password}, True)
                token()
                csrf["X-Expected-User-Id"] = request("/api/auth/me")["userId"]
                turn = {"question": "计算 6*7", "conversationId": "default"}
                reply = request("/api/agent", turn)
                assert reply["answer"] == "结果是42" and reply["steps"] == 2
                stream = request("/api/agent/stream", turn)
                events = [line[6:].strip() for line in stream.splitlines() if line.startswith("event:")]
                assert events == ["meta", "delta", "reset", "status", "delta", "done"], events
                assert "结果是42" in stream
                saved = request("/api/conversations/default")["messages"]
                assert len(saved) == 4 and saved[-1]["content"] == reply["answer"]
                a, b, c = [request("/api/conversations", {"title": title})["id"] for title in ("A", "B", "C")]
                def share(source, target):
                    request("/api/conversations/" + source + "/memory-scope", {"scopeId": target}, method="PUT")

                def group(conv):
                    return request("/api/memory/group?conversationId=" + conv)

                share(a, b)
                assert request("/api/conversations")["memoryRoots"][a] == b
                assert {m["title"] for m in group(b)["members"]} == {"A", "B"}
                clear = "/api/memory?conversationId=" + b
                request(clear, method="DELETE", expected=400)
                previous = group(b)["confirmation"]
                share(c, b)
                request(clear + "&confirmation=" + previous, method="DELETE", expected=400)
                assert request(clear + "&confirmation=" + group(b)["confirmation"], method="DELETE")["forgotten"]
                balance_url = "/api/admin/accounts/balance"
                assert request(balance_url)["state"] == "unsupported"
                empty = {"question":"simulate-402", "conversationId":"default"}
                normal = request("/api/agent", empty, expected=400)["error"]
                streamed = request("/api/agent/stream", empty)
                for text in [normal, streamed]:
                    assert "补充余额" in text and "private-trace" not in text and "DeepSeek" not in text
                assert "event:error" in streamed.replace(" ", "")
                user_password = secrets.token_urlsafe(24)
                request("/api/admin/accounts", {"username":"viewer1", "password":user_password, "role":"USER"})
                cookies.clear()
                csrf.clear()
                token()
                request("/login", {"username":"viewer1", "password":user_password}, True)
                request(balance_url, expected=403)
                print("PASS admin-only balance, sanitized HTTP and streaming 402", flush=True)
                print("PASS shared scope, unconfirmed and stale requests rejected, current group accepted", flush=True)
                print("PASS login + CSRF, Python Agent, model -> calculator -> model, SSE", events,
                      "two answers stored once each", flush=True)
            except Exception:
                for line in log.read_text(encoding="utf-8", errors="replace").splitlines():
                    if "Caused by:" in line or " ERROR " in line or "Python Agent" in line:
                        print(line.replace(password, "***")[:210])
                raise
            finally:
                process.terminate()
                try:
                    process.wait(12)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()
                model.shutdown()


if __name__ == "__main__":
    smoke(Path(sys.argv[1]))
