#!/usr/bin/env python3
"""mem0 适配器：用 mem0 自己的写入与检索通路，喂同一份语料、同一份向量。

关键取舍：写入走 infer=False（mem0 官方支持的「原文直存」路径）。
因为 infer=True 会让 mem0 用 LLM 逐条做 ADD/UPDATE/DELETE 判定——
那既是它的核心卖点，也是本次对照里最大的不可控变量（6000 条语料 = 6000 次 LLM 调用，
且判定带随机性）。本对照要测的是「同一份记忆，不同检索/组装能力」的差距，
所以写入统一为「原文入库」，LLM 准入路径单列说明。
"""
from __future__ import annotations

import os
import re
import shutil
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from _benchmem import BaseSystem, serve


class Mem0System(BaseSystem):
    name = "mem0"

    def __init__(self) -> None:
        super().__init__()
        self._tmp = tempfile.mkdtemp(prefix="jqmem-bench-mem0-")
        # mem0 会往 ~/.mem0 写 qdrant 迁移锁与 history db；评测里必须隔离，
        # 否则会污染用户家目录，还可能撞上残留的 .lock（WinError 32）。
        os.environ["MEM0_DIR"] = self._tmp
        # 关掉 mem0 的 PostHog 遥测：评测语料不该外传，也避免网络噪声拖慢检索
        os.environ["MEM0_TELEMETRY"] = "False"
        self._mem = None

    def _patch_factories(self) -> None:
        """把 mem0 的嵌入器与 LLM 工厂换掉：嵌入用评测的向量，LLM 一律不用。"""
        from mem0.utils.factory import EmbedderFactory, LlmFactory

        class _NoLLM:
            def __init__(self, *a, **k) -> None:
                pass

            def generate_response(self, *a, **k):
                raise RuntimeError("本适配器走 infer=False 写入路径，不调用 LLM")

        EmbedderFactory.create = classmethod(lambda cls, *a, **k: self.embedder)
        LlmFactory.create = classmethod(lambda cls, *a, **k: _NoLLM())

    def _memory(self, scope: str):
        """全评测只建一个 mem0 实例，作用域靠 user_id 隔离。

        为什么不用「一个 scope 一个实例」：mem0 初始化时会做 qdrant 迁移并锁住目录，
        第二个实例再开同一个目录就会撞 WinError 32（本地 qdrant 目录被锁）。
        用 user_id 过滤是 mem0 的原生隔离方式，语义上与 jq-memory 的按 scope 分库等价。
        """
        if self._mem is not None:
            return self._mem
        from mem0 import Memory
        from mem0.configs.base import MemoryConfig

        self._patch_factories()
        cfg = MemoryConfig()
        cfg.vector_store.provider = "qdrant"
        cfg.vector_store.config.path = os.path.join(self._tmp, "qdrant")
        cfg.vector_store.config.collection_name = "bench"
        cfg.vector_store.config.embedding_model_dims = self.embedder.dim
        cfg.vector_store.config.on_disk = False
        cfg.history_db_path = os.path.join(self._tmp, "history.db")
        self._mem = Memory(cfg)
        return self._mem

    def setup(self, scope: str, items) -> None:
        mem = self._memory(scope)
        for it in items:
            content = it.get("content") or ""
            self.embedder.put(content, it.get("vector"))
            meta = {
                "source_event": it.get("source_event"),
                "scope": scope,
                "item_id": it.get("id"),
            }
            meta = {k: v for k, v in meta.items() if v is not None}
            mem.add(content, user_id=scope, infer=False, metadata=meta)

    def recall(self, scope: str, query: str, query_vector, top_k: int, pool: int):
        mem = self._memory(scope)
        self.embedder.set_query(query, query_vector)
        res = mem.search(query, user_id=scope, limit=pool, rerank=False)
        results = res.get("results", []) if isinstance(res, dict) else (res or [])
        out = []
        for r in results:
            meta = r.get("metadata") or {}
            out.append(
                {
                    "id": r.get("id"),
                    "content": r.get("memory") or "",
                    "source_event": meta.get("source_event"),
                    "score": float(r.get("score") or 0.0),
                }
            )
        return {"entries": out[:top_k], "pool": out}

    def close(self) -> None:
        self._stores.clear()
        shutil.rmtree(self._tmp, ignore_errors=True)


if __name__ == "__main__":
    system = Mem0System()
    serve(system.handle)
