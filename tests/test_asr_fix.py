# -*- coding: utf-8 -*-
"""ASR 狼人杀术语校准（engine/asr_fix.py）单元测试。

运行：
  cd tests && /Users/fxg/Documents/Newproj/2026/RealFaceXG/.venv/bin/python -m unittest test_asr_fix -v

不触网：LLM 用脚本化 FakeClient；词典/校验/读音护栏纯本地。
"""

from __future__ import annotations

import sys
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from engine import asr_fix  # noqa: E402
from engine.asr_fix import AsrCalibrator  # noqa: E402
from engine.llm import LLMError  # noqa: E402


class FakeClient:
    """脚本化 LLM 客户端：记录调用参数，可配置回复 / 异常 / 延时。"""

    def __init__(self, reply: str | None = None, exc: Exception | None = None, delay: float = 0.0):
        self.reply = reply
        self.exc = exc
        self.delay = delay
        self.calls: list[dict] = []
        self.timeout = 5.0
        self.engine_id = "fake"

    def complete(self, messages, temperature: float = 0.8, max_tokens: int = 300) -> str:
        self.calls.append({"messages": messages, "temperature": temperature, "max_tokens": max_tokens,
                           "timeout": self.timeout})
        if self.delay:
            time.sleep(self.delay)
        if self.exc is not None:
            raise self.exc
        return self.reply if self.reply is not None else messages[-1]["content"]

    def with_timeout(self, timeout: float) -> "FakeClient":
        clone = FakeClient(self.reply, self.exc, self.delay)
        clone.calls = self.calls
        clone.timeout = timeout
        return clone


class TermDictTests(unittest.TestCase):
    def test_quick_fix_known_terms(self):
        out, hits = asr_fix.quick_fix("他救的五号是饮水，五号真冤家")
        self.assertEqual(out, "他救的五号是银水，五号真预言家")
        self.assertEqual({h["from"]: h["to"] for h in hits}, {"饮水": "银水", "冤家": "预言家"})

    def test_quick_fix_long_words_first(self):
        # 「争议元家」必须先于「冤家」等短词处理，不能被拆坏
        out, _ = asr_fix.quick_fix("三号是争议元家，听了《预言家的艳人》")
        self.assertEqual(out, "三号是预言家，听了《预言家的验人》")
        out, _ = asr_fix.quick_fix("他真姻缘家报艳人")
        self.assertEqual(out, "他真预言家报验人")

    def test_quick_fix_more_terms(self):
        out, _ = asr_fix.quick_fix("前知未发言，全部听我规票，他焊跳，警辉流，倒勾，自抱")
        self.assertEqual(out, "前置位发言，全部听我归票，他悍跳，警徽流，倒钩，自爆")
        for wrong, right in (("彦人", "验人"), ("前知位", "前置位"), ("汗跳", "悍跳"), ("警徽留", "警徽流"),
                             ("银谁", "银水"), ("金谁", "金水")):
            self.assertEqual(asr_fix.quick_fix(wrong)[0], right, wrong)

    def test_quick_fix_keeps_innocent_sentences(self):
        # 「冤枉」不是术语误识，不能被词典误伤
        innocent = "为什么都说二号是冤枉出局的？如果一号是被冤枉的，那也只怪他自己。"
        self.assertEqual(asr_fix.quick_fix(innocent), (innocent, []))
        self.assertEqual(asr_fix.quick_fix("我是一个没有队友的人，好人。")[1], [])

    def test_compute_fixes_spans(self):
        self.assertEqual(asr_fix.compute_fixes("五号是饮水", "五号是银水"),
                         [{"from": "是饮水", "to": "是银水"}])
        self.assertEqual(asr_fix.compute_fixes("他演二号狼人", "他验二号狼人"),
                         [{"from": "他演二", "to": "他验二"}])
        self.assertEqual(asr_fix.compute_fixes("暂暂时做好", "暂时做好"), [{"from": "暂暂", "to": "暂"}])
        self.assertEqual(asr_fix.compute_fixes("一样", "一样"), [])


class ValidateOutputTests(unittest.TestCase):
    SRC = "刚才六号救的五号是饮水，七号真冤家"

    def test_plain_output_ok(self):
        self.assertEqual(asr_fix._validate_llm_output(self.SRC, "刚才六号救的五号是银水，七号真预言家"),
                         "刚才六号救的五号是银水，七号真预言家")

    def test_strips_quotes_label_fence_newlines(self):
        want = "刚才六号救的五号是银水，七号真预言家"
        for wrapped in (f"“{want}”", f"「{want}」", f"纠正后的文本：{want}", f"```\n{want}\n```",
                        f"结果：{want}\n"):
            self.assertEqual(asr_fix._validate_llm_output(self.SRC, wrapped), want, wrapped)

    def test_rejects_empty_and_garbage(self):
        for bad in ("", "   ", None, "```\n```"):
            self.assertIsNone(asr_fix._validate_llm_output(self.SRC, bad))

    def test_rejects_explanation(self):
        self.assertIsNone(asr_fix._validate_llm_output(self.SRC, "纠正后的文本如下：……"))
        self.assertIsNone(asr_fix._validate_llm_output(self.SRC, "注：把饮水改成了银水"))

    def test_rejects_length_outlier(self):
        self.assertIsNone(asr_fix._validate_llm_output("七号跳预言家", "七号跳预言家，他是一个大好人，大家都听他的"))
        self.assertIsNone(asr_fix._validate_llm_output("七号跳预言家，二号是金水，三号是查杀", "七号"))

    def test_rejects_changed_seat_number(self):
        # 把「七号」改写成「7号」/改号码 都不放行（LLM 输出判无效 → 退回词典/原文）
        self.assertIsNone(asr_fix._validate_llm_output("七号跳预言家", "7号跳预言家"))
        self.assertIsNone(asr_fix._validate_llm_output("七号跳预言家", "八号跳预言家"))

    def test_same_seat_tokens_ok(self):
        src = "七号跳预言家，五号是饮水"
        self.assertEqual(asr_fix._validate_llm_output(src, "七号跳预言家，五号是银水"), "七号跳预言家，五号是银水")


@unittest.skipUnless(asr_fix._lazy_pinyin is not None, "需要 pypinyin（RealFaceXG venv 自带）")
class PhoneticFilterTests(unittest.TestCase):
    def test_accepts_homophone_fixes(self):
        self.assertEqual(asr_fix.filter_llm_edits("五号是饮水", "五号是银水"), ("五号是银水", []))
        self.assertEqual(asr_fix.filter_llm_edits("听一下《预言家的艳人》吧", "听一下预言家的验人吧"),
                         ("听一下预言家的验人吧", []))
        self.assertEqual(asr_fix.filter_llm_edits("四号暂暂时做好", "四号暂时做好"), ("四号暂时做好", []))

    def test_rejects_semantic_rewrite(self):
        # 「冤枉」与「预言家」读音不相近：退回原文，只保留同音修改
        out, rejected = asr_fix.filter_llm_edits(
            "三号是预言家，为什么都说二号是冤枉出局的？", "三号是预言家，为什么都说二号是预言家出局的？")
        self.assertEqual(out, "三号是预言家，为什么都说二号是冤枉出局的？")
        self.assertEqual(rejected, ["冤枉→预言家"])

    def test_rejects_name_deletion_and_swapped_word(self):
        out, rejected = asr_fix.filter_llm_edits("被刀的是六号阿凯，我把他救了。", "被刀的是六号，我把他救了。")
        self.assertEqual(out, "被刀的是六号阿凯，我把他救了。")
        self.assertTrue(rejected)
        out, rejected = asr_fix.filter_llm_edits("那就下一把再算", "那就下一轮再算")
        self.assertEqual(out, "那就下一把再算")
        self.assertTrue(rejected)


class CalibratorTests(unittest.TestCase):
    def test_disabled_returns_raw(self):
        fake = FakeClient(reply="不该被调用")
        cal = AsrCalibrator(clients=[("fake", fake)], enabled=False)
        r = cal.calibrate("五号是饮水")
        self.assertEqual(r["text"], "五号是饮水")
        self.assertFalse(r["changed"])
        self.assertEqual(r["source"], "none")
        self.assertEqual(fake.calls, [])

    def test_empty_text_skips_llm(self):
        fake = FakeClient(reply="x")
        cal = AsrCalibrator(clients=[("fake", fake)])
        r = cal.calibrate("   ")
        self.assertEqual(r["text"], "")
        self.assertEqual(fake.calls, [])

    def test_too_short_text_skips_llm(self):
        fake = FakeClient(reply="嗯")
        cal = AsrCalibrator(clients=[("fake", fake)])
        r = cal.calibrate("嗯。")
        self.assertEqual(r["text"], "嗯。")
        self.assertFalse(r["changed"])
        self.assertEqual(fake.calls, [])

    def test_dict_only_when_no_clients(self):
        cal = AsrCalibrator(clients=[])
        r = cal.calibrate("他救的五号是饮水，五号真冤家")
        self.assertEqual(r["text"], "他救的五号是银水，五号真预言家")
        self.assertTrue(r["changed"])
        self.assertEqual(r["source"], "dict")
        self.assertIsNone(r["engine"])
        # 改动片段带一个相邻字做上下文（「是饮水→是银水」「真冤家→真预言家」）
        joined = {f["from"] + "→" + f["to"] for f in r["fixes"]}
        self.assertTrue(any("饮水→" in x and "银水" in x for x in joined), joined)
        self.assertTrue(any("冤家→" in x and "预言家" in x for x in joined), joined)

    def test_llm_success(self):
        fake = FakeClient(reply="七号是我毒的，五号是银水")
        cal = AsrCalibrator(clients=[("qwen", fake)])
        r = cal.calibrate("七号是我读的，五号是饮水")
        self.assertEqual(r["text"], "七号是我毒的，五号是银水")
        self.assertEqual(r["raw"], "七号是我读的，五号是饮水")
        self.assertEqual(r["source"], "llm")
        self.assertEqual(r["engine"], "qwen")
        self.assertTrue(r["changed"])
        self.assertIn({"from": "我读的", "to": "我毒的"}, r["fixes"])
        self.assertIsNone(r["error"])
        # 发给 LLM 的是「词典已先修过」的文本（饮水→银水），temperature=0 且 max_tokens 有留量
        call = fake.calls[0]
        self.assertEqual(call["temperature"], 0.0)
        self.assertIn("五号是银水", call["messages"][-1]["content"])
        self.assertEqual(call["messages"][0]["role"], "system")
        self.assertIn("冤家", call["messages"][0]["content"])
        self.assertGreaterEqual(call["max_tokens"], 160)

    def test_llm_receives_context(self):
        fake = FakeClient(reply="投给三号")
        cal = AsrCalibrator(clients=[("qwen", fake)])
        cal.calibrate("投给三号", ctx="9人局·预女猎 · 第2天 · 白天发言 · 存活：1号、2号")
        user_msg = fake.calls[0]["messages"][-1]["content"]
        self.assertIn("对局信息", user_msg)
        self.assertIn("9人局·预女猎", user_msg)
        self.assertTrue(user_msg.endswith("投给三号"))

    def test_llm_error_falls_back_to_dict(self):
        fake = FakeClient(exc=LLMError("LLM 请求失败: timed out"))
        cal = AsrCalibrator(clients=[("qwen", fake)])
        r = cal.calibrate("他救的五号是饮水")
        self.assertEqual(r["text"], "他救的五号是银水")   # 词典兜底
        self.assertEqual(r["source"], "dict")
        self.assertIsNotNone(r["error"])
        self.assertIn("qwen:LLMError", r["error"])

    def test_llm_invalid_output_falls_back(self):
        fake = FakeClient(reply="这就给您解释一下为什么饮水是银水……" * 6)
        cal = AsrCalibrator(clients=[("qwen", fake)])
        r = cal.calibrate("他救的五号是饮水")
        self.assertEqual(r["text"], "他救的五号是银水")
        self.assertEqual(r["source"], "dict")
        self.assertIn("qwen:invalid", r["error"])

    def test_engine_chain_second_engine_succeeds(self):
        bad = FakeClient(exc=LLMError("boom"))
        good = FakeClient(reply="七号是我毒的")
        cal = AsrCalibrator(clients=[("qwen", bad), ("deepseek", good)])
        r = cal.calibrate("七号是我读的")
        self.assertEqual(r["text"], "七号是我毒的")
        self.assertEqual(r["source"], "llm")
        self.assertEqual(r["engine"], "deepseek")
        self.assertEqual(len(bad.calls), 1)
        self.assertEqual(len(good.calls), 1)
        self.assertIn("qwen:LLMError", r["error"])

    def test_timeout_budget_skips_next_engine(self):
        slow = FakeClient(exc=LLMError("timed out"), delay=0.45)
        nxt = FakeClient(reply="不该被调用")
        cal = AsrCalibrator(clients=[("qwen", slow), ("deepseek", nxt)], timeout=0.3)
        t0 = time.time()
        r = cal.calibrate("他救的五号是饮水")
        self.assertLess(time.time() - t0, 1.5)
        self.assertEqual(r["text"], "他救的五号是银水")
        self.assertEqual(r["source"], "dict")
        self.assertEqual(nxt.calls, [])              # 预算耗尽，不再试下一个引擎
        self.assertIn("deepseek:timeout", r["error"])
        # 剩余预算通过 with_timeout 收紧传给客户端（不再是客户端默认的 5s）
        self.assertLess(slow.calls[0]["timeout"], 0.4)

    def test_llm_rewrite_filtered_but_homophone_kept(self):
        fake = FakeClient(reply="二号是预言家。为什么都说三号是预言家出局的？")
        cal = AsrCalibrator(clients=[("qwen", fake)])
        r = cal.calibrate("二号是争议元家。为什么都说三号是冤枉出局的？")
        # 词典先把「争议元家」改成「预言家」；LLM 顺手改的「冤枉→预言家」被读音护栏退回
        self.assertEqual(r["text"], "二号是预言家。为什么都说三号是冤枉出局的？")
        self.assertEqual(r["source"], "llm")
        self.assertIn("冤枉", r["text"])

    def test_stats(self):
        cal = AsrCalibrator(clients=[("qwen", FakeClient(reply="五号是银水"))])
        cal.calibrate("五号是银水")   # LLM 原样返回、无改动 → unchanged
        cal.calibrate("五号是饮水")   # 词典改 + LLM 确认 → llm_hits
        self.assertEqual(cal.stats["calls"], 2)
        self.assertEqual(cal.stats["unchanged"], 1)
        self.assertEqual(cal.stats["llm_hits"], 1)
        self.assertEqual(cal.stats["llm_failures"], 0)
        st = cal.status()
        self.assertEqual(st["engines"], ["qwen"])
        self.assertTrue(st["enabled"])
        self.assertIn("llm_hits", st)

    def test_from_env_disabled(self):
        old = asr_fix.os.environ.get("WEREWOLF_ASR_CALIBRATE")
        asr_fix.os.environ["WEREWOLF_ASR_CALIBRATE"] = "0"
        try:
            cal = AsrCalibrator.from_env(with_llm=False)
            self.assertFalse(cal.enabled)
            self.assertEqual(cal.calibrate("五号是饮水")["text"], "五号是饮水")
        finally:
            if old is None:
                asr_fix.os.environ.pop("WEREWOLF_ASR_CALIBRATE", None)
            else:
                asr_fix.os.environ["WEREWOLF_ASR_CALIBRATE"] = old

    def test_build_clients(self):
        self.assertEqual(asr_fix.build_clients("dict"), [])
        chain = asr_fix.build_clients("qwen,deepseek")
        self.assertEqual([e for e, _ in chain], ["qwen", "deepseek"])
        ds = dict(chain)["deepseek"]
        self.assertEqual(ds.reasoning_effort, "none")   # 校准关掉思考
        self.assertIsNone(dict(chain)["qwen"].reasoning_effort)


class ContextTests(unittest.TestCase):
    def test_context_from_game(self):
        from helpers import STD_ROLES, make_game
        g = make_game(STD_ROLES)
        ctx = asr_fix.context_from_game(g)
        self.assertIn("预女猎", ctx)
        self.assertIn("第1夜", ctx)
        self.assertIn("存活：", ctx)
        self.assertIn("1号", ctx)
        self.assertNotIn("预言家", ctx)   # 不透露任何身份

    def test_context_from_bad_object_is_empty(self):
        self.assertEqual(asr_fix.context_from_game(object()), "")


class PromptTests(unittest.TestCase):
    def test_prompt_has_term_examples_and_guards(self):
        p = asr_fix.SYSTEM_PROMPT
        for needle in ("冤家", "预言家", "饮水", "银水", "艳人", "验人", "前知未", "前置位", "规票", "归票",
                       "座位号", "不要解释"):
            self.assertIn(needle, p)
        self.assertIn("冤枉出局", p)   # 反例：不许把「冤枉」改成「预言家」

    def test_build_messages_without_ctx(self):
        msgs = asr_fix.build_messages("五号是饮水")
        self.assertEqual(len(msgs), 2)
        self.assertEqual(msgs[1]["content"], "ASR 原文：\n五号是饮水")


if __name__ == "__main__":
    unittest.main()