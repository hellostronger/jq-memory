#!/usr/bin/env python3
"""LangMem / LangGraph Store 适配器。

口径说明（重要，别把它当成 LangMem 全貌）：
  LangMem 的完整链路包含一个 LLM「记忆管理者」，它会从对话里抽取事实、合并旧记忆、
  给结论打置信度。那条链路每条语料都要调一次 LLM（6000 条语料 = 6000 次调用），
  既有成本问题也有随机性问题，无法作为可复现的对照组。
  所以本适配器只接 LangMem 的**存储与检索底座**（LangGraph InMemoryStore 的语义检索），
  喂同一份语料与同一份向量，对比的是「同样的记忆，不同的检索与组装」。
  报告里这一行会标注为「LangGraph Store 语义检索」，不冒充 LangMem 完整链路。
"""
from __future__ import annotations

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from langgraph.store.base import Embeddings

from _benchmem import BaseSystem, serve


class StoreEmbeddings(Embeddings):
    """LangGraph 的 Embeddings 接口：文档批量嵌入 + 查询单条嵌入。

    必须继承 langgraph.store.base.Embeddings（不是 memory 模块里那个同名类），
    否则 ensure_embeddings 会把它当成普通可调用对象，调用时报 "not callable"。
    """

    def __init__(self, embedder) -> None:
        self._embedder = embedder

    def embed_documents(self, texts):
        return [self._embedder.embed(t) for t in texts]

    def embed_query(self, text: str):
        return self._embedder.embed(text)


class LangMemStoreSystem(BaseSystem):
    name = "langmem-store"

    def __init__(self) -> None:
        super().__init__()
        self._stores = {}

    def _store(self, scope: str):
        if scope in self._stores:
            return self._stores[scope]
        from langgraph.store.memory import InMemoryStore

        # fields 必须写 ["content"]：写成 ["$"] 会把整个 value 序列化后去嵌入，
        # 我们的向量查表会落空、退化成哈希嵌入，语义检索直接跑偏（实测命中全丢）。
        store = InMemoryStore(
            index={"dims": self.embedder.dim, "embed": StoreEmbeddings(self.embedder), "fields": ["content"]}
        )
        self._stores[scope] = store
        return store

    def setup(self, scope: str, items) -> None:
        store = self._store(scope)
        for it in items:
            content = it.get("content") or ""
            self.embedder.put(content, it.get("vector"))
            store.put(
                (scope,),
                str(it.get("id") or len(store)),
                {
                    "content": content,
                    "source_event": it.get("source_event"),
                    "scope": scope,
                },
            )

    def recall(self, scope: str, query: str, query_vector, top_k: int, pool: int):
        store = self._store(scope)
        self.embedder.set_query(query, query_vector)
        hits = store.search((scope,), query=query, limit=pool)
        out = []
        for h in hits:
            value = h.value or {}
            out.append(
                {
                    "id": h.key,
                    "content": value.get("content") or "",
                    "source_event": value.get("source_event"),
                    "score": float(h.score) if h.score is not None else 0.0,
                }
            )
        return {"entries": out[:top_k], "pool": out}


if __name__ == "__main__":
    serve(LangMemStoreSystem().handle)
