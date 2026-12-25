#!/usr/bin/env python3
"""mem0 2.x 适配器（GitHub main / PyPI 最新 2.2.1）：开箱即用的混合检索。

为什么单独一个适配器：
  mem0 1.0.0（PyPI 正式版）的检索只有向量一路——它的 search() 只调 _search_vector_store，
  没有任何 BM25 / 词面通路。而 mem0 2.2.1 的 _search_vector_store 内部是
  「语义检索 over-fetch → qdrant BM25 稀疏检索 → sigmoid 归一 → 加性打分 → 排序」，
  这是 mem0 现在真正的默认能力。只跟 1.0.0 比，等于只跟对方的简化版比。

这里的取舍和别的适配器一致：
  1) 写入走 infer=False（原文入库），不跑 mem0 的 LLM 抽取/合并链路——那是 6000 次 LLM 调用，
     带随机性，无法做可复现的对照组；
  2) 检索用 mem0 自己的 search()，threshold=0.0（不设语义分门槛，给对方最大自由度），
     rerank=False（rerank 需要 LLM，本对照不引入 LLM 变量）；
  3) 嵌入用评测预计算的同一份向量（和 jq-memory、mem0 1.0.0 同一个向量空间）。

已知偏差（写在报告里）：
  - BM25 走 fastembed 的 Qdrant/bm25 稀疏编码器，需要联网下载该模型；
  - entity boost 需要记忆与实体建立链接，而链接发生在 mem0 的 LLM 抽取路径上，
    本对照用 infer=False 原文入库，因此 entity boost 实际为 0——混合只含「语义 + BM25」；
  - spaCy 未安装时 mem0 的 BM25 分词退化为原文切词（不词形还原），本适配器要求装上 spaCy。
"""
from __future__ import annotations

import os
import shutil
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from _benchmem import BaseSystem, serve


class Mem0HybridSystem(BaseSystem):
    name = "mem0-hybrid"

    def __init__(self) -> None:
        super().__init__()
        self._tmp = tempfile.mkdtemp(prefix="jqmem-bench-mem0h-")
        # mem0 会往 ~/.mem0 写 history db 与迁移锁；评测里必须隔离，
        # 否则污染用户家目录，还可能撞上残留的 .lock（WinError 32）。
        os.environ["MEM0_DIR"] = self._tmp
        # 关掉 mem0 的 PostHog 遥测：评测语料不该外传，也避免网络噪声拖慢检索
        os.environ["MEM0_TELEMETRY"] = "False"
        self._mem = None

    def _patch_factories(self) -> None:
        """把 mem0 的嵌入器与 LLM 工厂换掉：嵌入用评测向量，LLM 一律不用。"""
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

        不用「一个 scope 一个实例」：mem0 初始化时会做 qdrant 迁移并锁住目录，
        第二个实例再开同一个目录就会撞 WinError 32（本地 qdrant 目录被锁）。
        """
        if self._mem is not None:
            return self._mem
        from mem0 import Memory

        self._patch_factories()
        cfg = {
            "vector_store": {
                "provider": "qdrant",
                "config": {
                    "collection_name": "bench",
                    "embedding_model_dims": self.embedder.dim,
                    "path": os.path.join(self._tmp, "qdrant"),
                    "on_disk": False,
                },
            },
            "llm": {"provider": "openai", "config": {"api_key": "bench-no-llm"}},
            "embedder": {
                "provider": "openai",
                "config": {"api_key": "bench-no-llm", "model": "bench-embed"},
            },
            "history_db_path": os.path.join(self._tmp, "history.db"),
        }
        self._mem = Memory.from_config(cfg)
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
        res = mem.search(
            query,
            filters={"user_id": scope},
            top_k=pool,
            threshold=0.0,
            rerank=False,
        )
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
        self._mem = None
        shutil.rmtree(self._tmp, ignore_errors=True)


if __name__ == "__main__":
    system = Mem0HybridSystem()
    serve(system.handle)