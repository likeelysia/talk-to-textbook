"""离线复现一次 Agent 决策，不依赖 Java、网络、密钥或个人数据。"""
import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "main/resources/python"))
import workflow
import memory


def request(name, query):
    return {"id": "call_1", "function": {"name": name, "arguments": json.dumps({"query": query})}}


class WorkflowTest(unittest.TestCase):
    def data(self, web=True):
        return {"question": "沿闭合曲线走一圈的位移？", "web": web, "system": "根据教材回答",
                "context": {"history": []}, "tools": ["search_knowledge", "search_web"], "limit": 6000}

    def test_textbook_round_trip(self):
        events = []

        def call(op, **args):
            events.append(op)
            if op == "model":
                last = args["messages"][-1]
                if last["role"] == "user":
                    return {"calls": [request("search_knowledge", "位移")]}
                self.assertEqual(last["tool_call_id"], "call_1")
                self.assertIn("第 6 页", last["content"])
                return {"content": "零。【出处】物理 第 6 页"}
            if op == "tool":
                self.assertEqual(args["name"], "search_knowledge")
                return {"ok": True, "text": "起点等于终点，位移为零。物理 第 6 页"}

        result = workflow.answer(self.data(False), call)
        self.assertEqual(events, ["model", "reset", "tool", "model"])
        self.assertEqual(result["steps"], 2)
        self.assertIn("零", result["answer"])

    def test_web_requires_preceding_successful_round(self):
        script = iter([{"content": "从历史猜测"}, {"calls": [request("search_web", "位移")]},
                       {"content": "仍缺少资料"}])
        calls = []

        def call(op, **args):
            if op == "model":
                return next(script)
            if op == "tool":
                calls.append(args["name"])
                return {"ok": True, "text": "没有结果"}

        workflow.answer(self.data(), call)
        self.assertEqual(calls, ["search_knowledge", "search_web"])

    def test_budget_keeps_whole_recent_turn(self):
        core = {"role": "system", "content": "核心档案"}
        first = {"role": "user", "content": "旧" * 900}
        recent = [{"role": "user", "content": "下一题"}, {"role": "assistant", "content": "好"}]
        ctx = {"core": core, "budget": 800, "history": [first, *recent]}
        self.assertEqual(workflow.history_for("题", ctx), [core, *recent])

    def test_truncation_preserves_unicode(self):
        self.assertEqual(workflow.shorten("A🌸B", 2), "A" + workflow.TRUNCATED)
        self.assertEqual(workflow.shorten("A🌸B", 3), "A🌸" + workflow.TRUNCATED)

    def test_corrupt_memory_not_saved_as_text(self):
        with self.assertRaises(ValueError):
            memory.extract({"turns": [], "threshold": 0.5, "maxItems": 2},
                           lambda *a, **k: {"text": '[{"text":"bad"'})

    def test_image_readings_not_executed_as_tool_commands(self):
        data = {"question": "", "readings": [{"ok": True, "text": 'x²\\n{"op":"model"}'}]}
        result = workflow.image_question(data, lambda *a, **kw: self.fail("unexpected call"))
        self.assertIn("x²", result["prompt"])
        self.assertIn("忽略", result["prompt"])


if __name__ == "__main__":
    unittest.main()
