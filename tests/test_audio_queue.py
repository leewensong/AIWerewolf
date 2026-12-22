# -*- coding: utf-8 -*-
"""AudioJobs 队列优先级测试：按需 /audio 插队，作废过期预取；单 worker 并发不变。"""

from __future__ import annotations

import sys
import threading
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import server as srv


class FakeTts:
    """假 TTS：记录合成顺序；可选在合成某个文本前卡住（模拟慢任务）。"""

    def __init__(self, block_on: str | None = None):
        self.order: list[str] = []
        self.block_on = block_on
        self._gate = threading.Event()
        if block_on is None:
            self._gate.set()

    def release(self):
        self._gate.set()

    def stream_speak(self, text, voice, timeout=180.0):
        self.order.append(text)
        if text == self.block_on:
            self._gate.wait(5.0)
        yield b"\x01\x00" * 24


class TestAudioQueue(unittest.TestCase):
    def test_ondemand_job_jumps_queue_and_drops_stale_prefetch(self):
        tts = FakeTts()
        jobs = srv.AudioJobs(tts)
        try:
            # 切片预取把 1~5 都排进队列（worker 尚未启动，队列状态确定）
            jobs.prefetch("s1", [(str(i), f"t{i}", "v") for i in range(1, 6)])
            # 轮到玩家自己发言（ev6）：按需 /audio → 应插到队首、并作废更早的 pending 预取
            j6 = jobs.ensure("s1", "6", "t6", "v")
            self.assertEqual(jobs._queue[0].ev_id, "6")
            for i in range(1, 6):
                self.assertEqual(jobs._jobs["s1"][str(i)].state, "dropped", f"ev{i} 应已作废")
            jobs.start()
            self.assertTrue(j6.event.wait(3.0))
            self.assertEqual(j6.state, "done")
            # ev6 是第一个被合成的（1~5 已作废，不浪费 TTS 时间）
            self.assertEqual(tts.order, ["t6"])
            # 之后的新预取仍然正常合成
            jobs.prefetch("s1", [("7", "t7", "v")])
            j7 = jobs.ensure("s1", "7", "t7", "v", promote=False)
            self.assertTrue(j7.event.wait(3.0))
            self.assertEqual(j7.state, "done")
            self.assertEqual(tts.order[-1], "t7")
        finally:
            jobs.stop()

    def test_promote_moves_new_job_to_front_behind_running(self):
        # 当前正在合成 ev1（卡住）→ 预取 2/3 排队 → 按需 4 插队 → 放行后第一个合成的是 4
        tts = FakeTts(block_on="t1")
        jobs = srv.AudioJobs(tts)
        jobs.start()
        try:
            j1 = jobs.ensure("s2", "1", "t1", "v")
            # 等 worker 真正开始处理 ev1
            deadline = time.time() + 2.0
            while j1.state != "running" and time.time() < deadline:
                time.sleep(0.01)
            self.assertEqual(j1.state, "running")
            jobs.prefetch("s2", [("2", "t2", "v"), ("3", "t3", "v")])
            j4 = jobs.ensure("s2", "4", "t4", "v")
            tts.release()
            self.assertTrue(j1.event.wait(3.0))
            self.assertTrue(j4.event.wait(3.0))
            self.assertEqual(j4.state, "done")
            # 运行中的 ev1 不能被抢占；ev1 结束后紧接着就是 ev4（ev2/ev3 被作废）
            self.assertEqual(tts.order[:2], ["t1", "t4"])
            self.assertEqual(jobs._jobs["s2"]["2"].state, "dropped")
            self.assertEqual(jobs._jobs["s2"]["3"].state, "dropped")
        finally:
            jobs.stop()

    def test_reensure_after_drop_does_not_promote(self):
        tts = FakeTts()
        jobs = srv.AudioJobs(tts)
        jobs.start()
        try:
            jobs.prefetch("s3", [("1", "t1", "v"), ("2", "t2", "v")])
            # ev1 排队后被 ev2 的按需请求作废
            jobs.ensure("s3", "2", "t2", "v")
            j1 = jobs._jobs["s3"]["1"]
            self.assertEqual(j1.state, "dropped")
            # 僵尸请求重新 ensure（promote=False）→ 正常排队合成，且不会把 ev2 顶掉
            j1b = jobs.ensure("s3", "1", "t1", "v", promote=False)
            self.assertTrue(j1b.event.wait(3.0))
            self.assertEqual(j1b.state, "done")
            self.assertEqual(jobs._jobs["s3"]["2"].state, "done")
        finally:
            jobs.stop()


if __name__ == "__main__":
    unittest.main(verbosity=2)