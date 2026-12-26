"""模型负责理解语义，Python 组织输入、过滤输出。持久化由 Java 的账号域负责。"""
import json
import re
from math import isfinite

TEXT = ("text", "content", "fact", "memory", "item", "point")
WRAPPERS = ("memories", "items", "points", "data", "content", "result")
FENCE = chr(96) * 3


def dialogue(turns):
    return "".join(("用户:" if t["user"] else "助手:") + t["text"] + "\n" for t in turns)


def summarize(data, call):
    body = "【已有摘要】\n" + (data["previous"].strip() or "(还没有)")
    body += "\n\n【这一段新的旧对话】\n" + dialogue(data["turns"])
    return call("chat", body=body)["text"]


def unfence(raw):
    text = raw.strip()
    if text.startswith(FENCE):
        text = text[len(FENCE):].removeprefix("json").removesuffix(FENCE)
    return text.strip()


def flagged(entry, field):
    for key in (field, "explicit" + field, "explicit_" + field, "must" + field, "must_" + field):
        if key in entry:
            return str(entry[key]).strip().lower() in ("true", "1", "yes")
    return False


def records(node, depth=0):
    """兼容字符串数组、包装字段、字符串内嵌 JSON。"""
    if depth > 3:
        return
    if isinstance(node, list):
        for item in node:
            yield from records(item, depth + 1)
        return
    if isinstance(node, str):
        node = {"text": node}
    if not isinstance(node, dict):
        return
    entry = {k.lower(): v for k, v in node.items()}
    text = next((v.strip() for k, v in entry.items()
                 if k in TEXT and isinstance(v, str) and v.strip()), "")
    if not text:
        for key in WRAPPERS:
            if key in entry:
                yield from records(entry[key], depth + 1)
                return
        return
    if text.startswith(("[", "{")):
        yield from records(json.loads(text), depth + 1)
        return
    score = next((v for k, v in entry.items()
                  if k in ("keep", "score", "importance") and type(v) in (int, float)), None)
    yield text, entry, score


def extract(data, call):
    raw = call("chat", body="【待整理的对话】\n" + dialogue(data["turns"]))["text"]
    text = unfence(raw)
    if not text:
        raise ValueError("empty memory result")
    try:
        root = json.loads(text)
    except ValueError:
        # 截断的 JSON 不可当成记忆，交给原有后台重试机制。
        if text.startswith(("[", "{")):
            raise
        lines = [line.strip() for line in text.splitlines() if line.strip()]
        marker = r"^(?:[-*•]|\d+[.、)])\s*"
        if not lines or not all(re.match(marker, line) for line in lines):
            raise
        root = [re.sub(marker, "", line).strip('" ') for line in lines]
    if not isinstance(root, (dict, list, str)):
        raise ValueError("invalid memory result")
    unique = {}
    parsed = False
    for content, entry, score in records(root):
        parsed = True
        forget = flagged(entry, "forget")
        if score is not None and (not isfinite(score) or (not forget and score < data["threshold"])):
            continue
        keep = 0.5 if score is None else min(1, max(0, score))
        content = " ".join(content.split())
        unique.setdefault(content, {"text": content, "keep": keep,
                                    "explicitRemember": keep == 1 or flagged(entry, "remember"),
                                    "explicitForget": forget})
        if len(unique) >= data["maxItems"]:
            break
    if root and not parsed and not (isinstance(root, dict) and any(root.get(k) == [] for k in WRAPPERS)):
        raise ValueError("unrecognized memory response")
    return list(unique.values())


def reconcile(data, call):
    context = []
    if data["core"].strip():
        context.extend(["【核心档案(用户手工维护,不要修改它;只用来判断冲突)】", data["core"].strip(), ""])
    context.append("【候选记忆】")
    for i, item in enumerate(data["items"], 1):
        context.append(f"{i}. {item['text']}")
        context.append("   相似记忆:" + ("" if item["near"] else "（无）"))
        for old in item["near"]:
            context.append(f"   - id={old['id']} | pinned={str(old['pinned']).lower()} | {old['text']}")
    raw = unfence(call("chat", body="\n".join(context) + "\n")["text"])
    parsed = json.loads(raw)
    if isinstance(parsed, dict):
        parsed = next((parsed[k] for k in ("decisions", "items", "results", "data")
                       if isinstance(parsed.get(k), list)), [])
    decisions = {}
    if not isinstance(parsed, list):
        return decisions
    for row in parsed:
        if not isinstance(row, dict) or not str(row.get("index")).isdecimal():
            continue
        i = int(row["index"]) - 1
        if i < 0 or i >= len(data["items"]):
            continue
        op = str(row.get("op") or row.get("operation")).strip().upper()
        if op in ("ADD", "NOOP", "CORE_CONFLICT"):
            decisions[i] = {"op": op}
        elif op in ("UPDATE", "DELETE"):
            target = row.get("targetId") or row.get("target_id")
            if not any(n["id"] == target for n in data["items"][i]["near"]):
                continue
            change = {"op": op, "targetId": target}
            if op == "UPDATE":
                text = row.get("text")
                if not isinstance(text, str) or not text.strip():
                    continue
                change["text"] = text.strip()[:data["maxChars"]]
            decisions[i] = change
    return decisions
