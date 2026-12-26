"""单次会话 JSON Lines 协议。标准输出只写结构化消息，输入绝不作为代码执行。"""
import json
import sys

import memory
import workflow

ACTIONS = {"answer": workflow.answer, "extract": memory.extract,
           "summarize": memory.summarize, "reconcile": memory.reconcile,
           "images": workflow.image_question, "read": workflow.read_images}
LIMIT = 8 * 1024 * 1024


def receive():
    data = sys.stdin.buffer.readline(LIMIT + 1)
    if len(data) > LIMIT or not data.endswith(b"\n"):
        raise ValueError("invalid frame")
    return json.loads(data)


def send(op, **payload):
    data = json.dumps({"op": op, **payload}, ensure_ascii=False, allow_nan=False,
                      separators=(",", ":")).encode("utf-8")
    if len(data) >= LIMIT:
        raise ValueError("frame too large")
    sys.stdout.buffer.write(data + b"\n")
    sys.stdout.buffer.flush()


def call(op, **payload):
    send(op, **payload)
    return receive()


def main():
    request = receive()
    if request["action"] == "health":
        result = {"protocol": 1, "ready": sys.version_info >= (3, 9)}
    else:
        result = ACTIONS[request["action"]](request["data"], call)
    send("done", result=result)


if __name__ == "__main__":
    try:
        main()
    except Exception:
        # 不把异常中的原始模型消息、用户资料或路径写入 stderr。
        send("error")
        sys.exit(1)
