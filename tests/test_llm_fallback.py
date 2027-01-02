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

    def test_fleet_gateway_defaults(self):
        """默认引擎地址统一为 FleetHarness /v1（不再分别指向 8010 Splash / 11434 Ollama）。"""
        self.assertEqual(llm_mod.fleet_v1_url(), "http://127.0.0.1:8795/v1")
        for sp in llm_mod.engine_specs():
            self.assertEqual(sp["base_url"], llm_mod.fleet_v1_url())
            self.assertIn("FleetHarness", sp["desc"])
        self.assertEqual(llm_mod.get_engine("qwen")["model"], "qwen4:35b-a3b")
        self.assertEqual(llm_mod.get_engine("deepseek")["model"], "deepseek-v4.1-flash:1214-cloud")
        self.assertEqual(llm_mod.LLMClient.for_engine("deepseek")._headers().get("X-FH-App"), "werewolf")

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

class TestEngineFallback(unittest.TestCase):
    """云端 DeepSeek 502/超时时的兜底链路：切本地 Qwen4（保留人设/上下文）并熔断故障引擎。"""

    def setUp(self):
        llm_mod.reset_runtime_state()

    def tearDown(self):
        llm_mod.reset_runtime_state()

    def _client(self):
        primary = llm_mod.LLMClient.for_engine("deepseek").with_effort("high")
        fb = llm_mod.LLMClient.for_engine("qwen")
        return primary.with_fallback(fb)

    def test_failed_primary_falls_back_to_qwen_without_inplace_retry(self):
        import urllib.error
        c = self._client()
        calls = []
        models = []

        def fake_urlopen(req, timeout=None):
            payload = json.loads(req.data.decode("utf-8"))
            calls.append(req.full_url)
            models.append(payload.get("model"))
            if payload.get("model") == llm_mod.DEEPSEEK_MODEL:
                raise urllib.error.HTTPError(req.full_url, 502, "Bad Gateway", {}, None)
            return io.BytesIO(_resp("我是2号，兜底也能有人设地发言。"))

        with mock.patch.object(llm_mod.urllib.request, "urlopen", side_effect=fake_urlopen), \
                mock.patch.object(llm_mod.time, "sleep") as sl:
            out = c.complete([{"role": "user", "content": "hi"}], max_tokens=100)
        self.assertEqual(out, "我是2号，兜底也能有人设地发言。")
        self.assertEqual(len(calls), 2, calls)          # 主引擎 1 次（有兜底时不再原地重试）+ 兜底 1 次
        # 两个引擎统一走 FleetHarness /v1 网关，按模型区分主引擎与兜底引擎
        self.assertTrue(all(u.endswith("/v1/chat/completions") for u in calls), calls)
        self.assertEqual(models, [llm_mod.DEEPSEEK_MODEL, "qwen4:35b-a3b"])
        self.assertFalse(sl.called)
        st = llm_mod.runtime_status()
        self.assertTrue(st["degraded"])
        self.assertIn("deepseek", st["engines"])
        self.assertIn("502", st["engines"]["deepseek"]["reason"])

    def test_breaker_skips_primary_on_subsequent_calls(self):
        c = self._client()
        llm_mod.mark_engine_down("deepseek", "HTTP Error 502: Bad Gateway", 60)
        calls = []

        def fake_urlopen(req, timeout=None):
            payload = json.loads(req.data.decode("utf-8"))
            calls.append(payload.get("model"))
            return io.BytesIO(_resp("兜底直接说话"))

        with mock.patch.object(llm_mod.urllib.request, "urlopen", side_effect=fake_urlopen):
            out = c.complete([{"role": "user", "content": "hi"}], max_tokens=100)
        self.assertEqual(out, "兜底直接说话")
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0], "qwen4:35b-a3b")     # 熔断期内完全不访问 DeepSeek，直接走 Qwen4 兜底

    def test_primary_recovery_clears_down_state(self):
        import time as _time
        c = self._client()
        llm_mod.mark_engine_down("deepseek", "HTTP Error 502: Bad Gateway", 60)
        llm_mod._DOWN["deepseek"]["until"] = _time.time() - 1  # 模拟熔断到期

        def fake_urlopen(req, timeout=None):
            return io.BytesIO(_resp("主引擎恢复"))

        with mock.patch.object(llm_mod.urllib.request, "urlopen", side_effect=fake_urlopen):
            out = c.complete([{"role": "user", "content": "hi"}], max_tokens=100)
        self.assertEqual(out, "主引擎恢复")
        self.assertFalse(llm_mod.runtime_status()["degraded"])

    def test_empty_thinking_result_uses_fallback_without_marking_down(self):
        c = self._client()
        seq = [_resp("", finish="length"), _resp("", finish="length"), _resp("兜底救场")]

        def fake_urlopen(req, timeout=None):
            return io.BytesIO(seq.pop(0))

        with mock.patch.object(llm_mod.urllib.request, "urlopen", side_effect=fake_urlopen):
            out = c.complete([{"role": "user", "content": "hi"}], max_tokens=100)
        self.assertEqual(out, "兜底救场")
        self.assertEqual(seq, [])
        self.assertFalse(llm_mod.runtime_status()["degraded"])

    def test_both_engines_fail_raises_with_both_reasons(self):
        import urllib.error
        c = self._client()

        def always_502(req, timeout=None):
            raise urllib.error.HTTPError(req.full_url, 502, "Bad Gateway", {}, None)

        with mock.patch.object(llm_mod.urllib.request, "urlopen", side_effect=always_502), \
                mock.patch.object(llm_mod.time, "sleep"):
            with self.assertRaises(llm_mod.LLMError) as ctx:
                c.complete([{"role": "user", "content": "hi"}], max_tokens=100)
        self.assertIn("兜底引擎均失败", str(ctx.exception))
        self.assertIn("qwen", str(ctx.exception))

    def test_gamestore_llm_for_attaches_qwen_fallback_and_keeps_thinking(self):
        from server import GameStore
        ds = llm_mod.LLMClient.for_engine("deepseek")
        qw = llm_mod.LLMClient.for_engine("qwen")
        store = GameStore(llm=ds, engines={"deepseek": ds, "qwen": qw})
        c = store.llm_for("deepseek", "max")
        self.assertEqual(c.engine_id, "deepseek")
        self.assertEqual(c.reasoning_effort, "max")
        self.assertEqual([x.engine_id for x in c.fallbacks], ["qwen"])
        self.assertEqual(store.llm_for("deepseek", "high").reasoning_effort, "high")
        q = store.llm_for("qwen", "high")
        self.assertEqual(q.engine_id, "qwen")
        self.assertEqual(q.fallbacks, [])
        self.assertIsNone(GameStore(llm=None).llm_for("deepseek", "high"))

    def test_with_effort_and_timeout_preserve_fallbacks(self):
        c = self._client()
        c2 = c.with_effort("low")
        c3 = c.with_timeout(5)
        self.assertEqual([x.engine_id for x in c2.fallbacks], ["qwen"])
        self.assertEqual([x.engine_id for x in c3.fallbacks], ["qwen"])
        self.assertEqual(c2.reasoning_effort, "low")
        self.assertEqual(c.fallbacks[0].engine_id, "qwen")
        # 兜底链去重且不包含自身引擎
        c4 = c.with_fallback(llm_mod.LLMClient.for_engine("qwen"), llm_mod.LLMClient.for_engine("deepseek"))
        self.assertEqual([x.engine_id for x in c4.fallbacks], ["qwen"])


if __name__ == "__main__":
    unittest.main()
