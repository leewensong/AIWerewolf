# -*- coding: utf-8 -*-
"""LLM 客户端兜底与思考档位测试：空返回降档重试、with_effort 克隆、预算计算。

运行：
  cd tests && /Users/fxg/Documents/Newproj/2026/RealFaceXG/.venv/bin/python -m unittest test_llm_fallback -v
"""

from __future__ import annotations

import io
import json
import sys
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from engine import llm as llm_mod


def _resp(content: str, finish: str = "stop", tokens: int = 10) -> bytes:
    return json.dumps({
        "choices": [{"message": {"content": content}, "finish_reason": finish}],
        "usage": {"completion_tokens": tokens},
    }, ensure_ascii=False).encode("utf-8")


class _Recorder:
    """假的 urlopen：按顺序返回响应，并记录每次请求体。"""

    def __init__(self, responses):
        self.responses = list(responses)
        self.payloads: list[dict] = []

    def __call__(self, req, timeout=None):
        self.payloads.append(json.loads(req.data.decode("utf-8")))
        return io.BytesIO(self.responses.pop(0))


class TestThinkingFallback(unittest.TestCase):
    def test_empty_length_retries_with_downgraded_effort(self):
        """思考耗尽预算（finish=length 且正文为空）→ 重试应降一档（max→medium）、预算按新档位重算。"""
        rec = _Recorder([_resp("", finish="length", tokens=3904), _resp("我选3号。", finish="stop", tokens=200)])
        c = llm_mod.LLMClient.for_engine("deepseek").with_effort("max")
        with mock.patch.object(llm_mod.urllib.request, "urlopen", side_effect=rec), \
                mock.patch.object(llm_mod.time, "sleep"):
            out = c.complete([{"role": "user", "content": "hi"}], temperature=0.8, max_tokens=320)
        self.assertEqual(out, "我选3号。")
        self.assertEqual(len(rec.payloads), 2)
        p0, p1 = rec.payloads
        self.assertEqual(p0["reasoning_effort"], "max")
        self.assertEqual(p0["max_tokens"], 320 + llm_mod.THINKING_EXTRA_TOKENS["max"])
        self.assertEqual(p1["reasoning_effort"], "medium")
        self.assertEqual(p1["max_tokens"], 320 + llm_mod.THINKING_EXTRA_TOKENS["medium"])

    def test_default_high_downgrades_to_medium(self):
        """缺省档位 high（高）：空返回后降一档到 medium（高 320+2560=2880 → 中 320+1536=1856）。"""
        rec = _Recorder([_resp("", finish="length", tokens=2880), _resp("我是好人。", finish="stop", tokens=120)])
        c = llm_mod.LLMClient.for_engine("deepseek")
        self.assertEqual(c.reasoning_effort, "high")
        with mock.patch.object(llm_mod.urllib.request, "urlopen", side_effect=rec), \
                mock.patch.object(llm_mod.time, "sleep"):
            out = c.complete([{"role": "user", "content": "hi"}], temperature=0.8, max_tokens=320)
        self.assertEqual(out, "我是好人。")
        p0, p1 = rec.payloads
        self.assertEqual(p0["reasoning_effort"], "high")
        self.assertEqual(p0["max_tokens"], 320 + llm_mod.THINKING_EXTRA_TOKENS["high"])
        self.assertEqual(p1["reasoning_effort"], "medium")
        self.assertEqual(p1["max_tokens"], 320 + llm_mod.THINKING_EXTRA_TOKENS["medium"])

    def test_empty_length_twice_raises(self):
        rec = _Recorder([_resp("", finish="length"), _resp("", finish="length")])
        c = llm_mod.LLMClient.for_engine("deepseek")
        with mock.patch.object(llm_mod.urllib.request, "urlopen", side_effect=rec), \
                mock.patch.object(llm_mod.time, "sleep"):
            with self.assertRaises(llm_mod.LLMError) as ctx:
                c.complete([{"role": "user", "content": "hi"}], temperature=0.8, max_tokens=320)
        self.assertIn("思考耗尽", str(ctx.exception))
        self.assertEqual(len(rec.payloads), 2)
        self.assertEqual(rec.payloads[0]["reasoning_effort"], "high")
        self.assertEqual(rec.payloads[1]["reasoning_effort"], "medium")

    def test_low_keeps_effort_but_adds_budget(self):
        """已是最低档 low 时不再降档，只追加预算重试。"""
        rec = _Recorder([_resp("", finish="length"), _resp("好的", finish="stop")])
        c = llm_mod.LLMClient.for_engine("deepseek").with_effort("low")
        with mock.patch.object(llm_mod.urllib.request, "urlopen", side_effect=rec), \
                mock.patch.object(llm_mod.time, "sleep"):
            out = c.complete([{"role": "user", "content": "hi"}], temperature=0.8, max_tokens=300)
        self.assertEqual(out, "好的")
        p0, p1 = rec.payloads
        self.assertEqual(p0["reasoning_effort"], "low")
        self.assertEqual(p0["max_tokens"], 300 + llm_mod.THINKING_EXTRA_TOKENS["low"])
        self.assertEqual(p1["reasoning_effort"], "low")
        self.assertEqual(p1["max_tokens"], 300 + llm_mod.THINKING_EXTRA_TOKENS["low"] + llm_mod.THINKING_RETRY_EXTRA)

    def test_with_effort_clone_does_not_mutate_original(self):
        base = llm_mod.LLMClient.for_engine("deepseek")
        self.assertEqual(base.reasoning_effort, "high")
        low = base.with_effort("low")
        self.assertEqual(low.reasoning_effort, "low")
        self.assertEqual(low.engine_id, "deepseek")
        self.assertEqual(low.model, base.model)
        self.assertEqual(low.base_url, base.base_url)
        self.assertEqual(base.reasoning_effort, "high")
        p = low._payload([], 0.8, 100)
        self.assertEqual(p["reasoning_effort"], "low")
        self.assertEqual(p["max_tokens"], 100 + llm_mod.THINKING_EXTRA_TOKENS["low"])
        # effort 显式传 None → 不带 reasoning_effort 字段
        p2 = base._payload([], 0.8, 100, effort=None)
        self.assertNotIn("reasoning_effort", p2)
        self.assertEqual(p2["max_tokens"], 100)

    def test_thinking_levels_constants(self):
        self.assertEqual(llm_mod.DEFAULT_THINKING, "high")
        self.assertEqual(llm_mod.THINKING_IDS, ["max", "high", "medium", "low"])
        self.assertEqual(llm_mod.THINKING_DOWNGRADE["max"], "medium")
        self.assertEqual(llm_mod.THINKING_DOWNGRADE["high"], "medium")
        self.assertEqual(llm_mod.THINKING_DOWNGRADE["medium"], "low")
        self.assertEqual(llm_mod.THINKING_LEVELS[1]["id"], "high")
        self.assertTrue(llm_mod.THINKING_LEVELS[1]["desc"].startswith("默认"))
        ds = llm_mod.get_engine("deepseek")
        self.assertTrue(ds["thinking"])
        self.assertFalse(llm_mod.get_engine("qwen")["thinking"])


if __name__ == "__main__":
    unittest.main()