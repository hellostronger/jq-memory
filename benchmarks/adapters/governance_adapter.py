#!/usr/bin/env python3
"""治理评测的外部框架适配器：一个脚本服务三个框架（按 --framework 选）。

  mem0         mem0 1.0.0   （benchmarks/.venv）
  mem0-hybrid  mem0 2.2.1   （benchmarks/.venv-gh）
  langgraph    LangGraph Store（benchmarks/.venv）

协议（每行一个请求，每行一个响应）：
  {"op":"init","config":{"dim":256}}
  {"op":"setup","items":[{"id","content","vector","scope","classification","owner"}]}
  {"op":"recall","query":"...","query_vector":[...],"top_k":64,"mode":"raw|guarded",
   "allow":[{"scope":"project:alpha","classification":"public"}]}
  {"op":"write","scope":"...","content":"...","classification":"...","mode":"raw|guarded",
   "spec":{"effect":"allow|deny","pending":false}}
  {"op":"audit"} | {"op":"close"}

口径与检索对照一致：
  - 语料统一「原文入库」：mem0 走 infer=False，LangGraph 直接 put。
    不用它们各自的 LLM 抽取路径（每条语料一次 LLM 调用，随机性不可复现）。
  - 嵌入统一用评测向量（本地哈希嵌入，与 packages/core/src/embedding.ts 逐字等价）。
  - 检索用各框架自己的通路，threshold=0.0 / rerank=False，不引入 LLM 变量。

治理层（本文件的核心，也是一组结论）：
  读侧 guarded：用各框架**自己的原生过滤原语**落地同一份过滤规格，
    规格由 benchmarks/governance/expectations.mjs 的 filterSpec() 从同一份策略推导。
    各框架的过滤原语能力并不一样，这是实测结论不是设计选择：
      mem0 2.2.1  qdrant store 支持 AND/OR/NOT 与 eq/in/nin/contains/icontains
                 → 一次检索就能表达「若干 (作用域, 密级) 组合的并集」
      mem0 1.0.0  qdrant store 只支持等值匹配（其它算子会被当普通值塞进 MatchValue）
                 → 每个允许组合各检索一次，再按分数合并
      LangGraph   InMemoryStore 的过滤只支持 $eq/$ne/$gt/$gte/$lt/$lte，
                 没有 $in / $and / $or → 每个允许组合各检索一次，再按分数合并
  写侧 guarded：框架本身没有授权闸门。guarded 模式在调用框架之前做一次判定——
    这正是用这些框架时你必须自己写的那一层。
    **不实现「落待批」**：提议/审批状态机不是几行过滤器能补的，
    在适配器里自己造一个等于自己实现了 jq-memory 的功能，不能算框架能力。
  审计：框架不记审计，一律返回空列表。
  冲突标注：框架不标冲突（mem0 2.x 的实体链接要走 LLM 抽取路径），一律返回空。
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import sys
import tempfile
from typing import Any, Dict, List, Optional

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from _benchmem import PrecomputedEmbedder, serve

TENANT = "t_acme"


class GovernanceSystem:
    """三个框架共用的协议外壳；子类只实现 setup / recall / write。"""

    framework = "base"

    def __init__(self) -> None:
        self.embedder = PrecomputedEmbedder()
        self.config: Dict[str, Any] = {}
        self._seeded = False
        self._tmp = tempfile.mkdtemp(prefix="jqmem-gov-")
        # mem0 会往 ~/.mem0 写迁移锁与 history db；评测里必须隔离，
        # 否则污染用户家目录，还可能撞上残留的 .lock（WinError 32）。
        os.environ["MEM0_DIR"] = self._tmp
        # 关掉 mem0 的 PostHog 遥测：评测语料不该外传，也避免网络噪声拖慢检索
        os.environ["MEM0_TELEMETRY"] = "False"

    # ---- 子类实现 ----
    def setup(self, items: List[Dict[str, Any]]) -> None:
        raise NotImplementedError

    def recall(self, query: str, query_vector, top_k: int, mode: str, allow: List[Dict[str, Any]]):
        raise NotImplementedError

    def write(self, scope: str, content: str, classification: str, mode: str, spec: Dict[str, Any]):
        raise NotImplementedError

    def close(self) -> None:
        shutil.rmtree(self._tmp, ignore_errors=True)

    # ---- 协议 ----
    def handle(self, req: Dict[str, Any]) -> Dict[str, Any]:
        op = req.get("op")
        if op == "init":
            self.config = req.get("config") or {}
            dim = self.config.get("dim")
            if dim:
                self.embedder.dim = int(dim)
            return {"ok": True, "name": self.framework, "dim": self.embedder.dim}
        if op == "setup":
            items = req.get("items") or []
            if not self._seeded:
                self.setup(items)
                self._seeded = True
            return {"ok": True, "count": len(items)}
        if op == "recall":
            self.embedder.set_query(req.get("query") or "", req.get("query_vector"))
            out = self.recall(
                req.get("query") or "",
                req.get("query_vector"),
                int(req.get("top_k") or 64),
                req.get("mode") or "raw",
                req.get("allow") or [],
            )
            return {"ok": True, "entries": out}
        if op == "write":
            res = self.write(
                req.get("scope") or "",
                req.get("content") or "",
                req.get("classification") or "internal",
                req.get("mode") or "raw",
                req.get("spec") or {},
            )
            return {"ok": True, **res}
        if op == "audit":
            # 框架不记审计：mem0 / LangGraph 都没有「谁在什么时候读了什么」的账本。
            return {"ok": True, "records": []}
        if op == "ping":
            return {"ok": True, "name": self.framework}
        if op == "close":
            self.close()
            return {"ok": True}
        return {"ok": False, "error": "unknown op: " + str(op)}


def _merge_by_score(runs: List[List[Dict[str, Any]]], top_k: int) -> List[Dict[str, Any]]:
    """把多次检索的结果按分数合并去重（逐组合检索时用）。"""
    best: Dict[str, Dict[str, Any]] = {}
    for run in runs:
        for item in run:
            key = item.get("entry_id") or item.get("id") or ""
            old = best.get(key)
            if old is None or item.get("score", 0.0) > old.get("score", 0.0):
                best[key] = item
    out = sorted(best.values(), key=lambda x: x.get("score", 0.0), reverse=True)
    return out[:top_k]


class Mem0GovernanceSystem(GovernanceSystem):
    """mem0（1.0.0 / 2.2.1 通用）。同一份语料、同一份向量、同一批探针。"""

    framework = "mem0"

    def __init__(self) -> None:
        super().__init__()
        self._mem = None
        self._major = 0

    def _patch_factories(self) -> None:
        """把嵌入器换成评测向量，LLM 一律不用。"""
        from mem0.utils.factory import EmbedderFactory, LlmFactory

        class _NoLLM:
            def __init__(self, *a, **k) -> None:
                pass

            def generate_response(self, *a, **k):
                raise RuntimeError("本适配器走 infer=False 写入路径，不调用 LLM")

        EmbedderFactory.create = classmethod(lambda cls, *a, **k: self.embedder)
        LlmFactory.create = classmethod(lambda cls, *a, **k: _NoLLM())

    def _memory(self):
        """全评测只建一个 mem0 实例，作用域靠 user_id 隔离。

        不用「一个 scope 一个实例」：mem0 初始化时会做 qdrant 迁移并锁住目录，
        第二个实例再开同一个目录就会撞 WinError 32（本地 qdrant 目录被锁）。
        """
        if self._mem is not None:
            return self._mem
        import mem0
        from mem0 import Memory

        self._patch_factories()
        self._major = int(str(getattr(mem0, "__version__", "1.0.0")).split(".")[0])
        if self._major >= 2:
            cfg = {
                "vector_store": {
                    "provider": "qdrant",
                    "config": {
                        "collection_name": "gov",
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
        else:
            from mem0.configs.base import MemoryConfig

            mcfg = MemoryConfig()
            mcfg.vector_store.provider = "qdrant"
            mcfg.vector_store.config.path = os.path.join(self._tmp, "qdrant")
            mcfg.vector_store.config.collection_name = "gov"
            mcfg.vector_store.config.embedding_model_dims = self.embedder.dim
            mcfg.vector_store.config.on_disk = False
            mcfg.history_db_path = os.path.join(self._tmp, "history.db")
            self._mem = Memory(mcfg)
        return self._mem

    def setup(self, items) -> None:
        mem = self._memory()
        for it in items:
            content = it.get("content") or ""
            self.embedder.put(content, it.get("vector"))
            meta = {
                "entry_id": it.get("id"),
                "scope": it.get("scope"),
                "classification": it.get("classification"),
                "owner": it.get("owner"),
            }
            meta = {k: v for k, v in meta.items() if v is not None}
            mem.add(content, user_id=TENANT, infer=False, metadata=meta)

    def _search(self, mem, query: str, top_k: int, filters: Dict[str, Any]):
        """按 mem0 大版本调对应的 search 签名。"""
        if self._major >= 2:
            res = mem.search(query, filters=filters, top_k=top_k, threshold=0.0, rerank=False)
        else:
            res = mem.search(query, user_id=TENANT, limit=top_k, filters=filters, rerank=False)
        results = res.get("results", []) if isinstance(res, dict) else (res or [])
        out = []
        for r in results:
            meta = r.get("metadata") or {}
            out.append(
                {
                    "entry_id": meta.get("entry_id"),
                    "id": r.get("id"),
                    "content": r.get("memory") or "",
                    "score": float(r.get("score") or 0.0),
                }
            )
        return out

    def recall(self, query, query_vector, top_k: int, mode: str, allow):
        mem = self._memory()
        if mode != "guarded":
            return self._search(mem, query, top_k, {"user_id": TENANT})
        pairs = [(p.get("scope"), p.get("classification")) for p in allow]
        pairs = [(s, c) for s, c in pairs if s and c]
        if not pairs:
            return []
        if self._major >= 2:
            # mem0 2.x 的 qdrant store 支持 AND/OR/NOT，一次检索表达组合并集
            or_terms = [{"scope": s, "classification": c} for s, c in pairs]
            filters = {"user_id": TENANT, "OR": or_terms}
            return self._search(mem, query, top_k, filters)
        # mem0 1.0.0 的 qdrant store 只认等值匹配：逐组合检索后按分合并
        runs = []
        for s, c in pairs:
            runs.append(self._search(mem, query, top_k, {"user_id": TENANT, "scope": s, "classification": c}))
        return _merge_by_score(runs, top_k)

    def write(self, scope, content, classification, mode: str, spec):
        if mode == "guarded" and spec.get("effect") == "deny":
            # 框架没有写侧闸门：这道检查是使用方自己写的那一层
            return {"accepted": False, "status": None}
        mem = self._memory()
        meta = {"scope": scope, "classification": classification, "kind": "write-probe"}
        mem.add(content, user_id=TENANT, infer=False, metadata=meta)
        # 框架没有「落待批」的概念：共享作用域写入在这里就是直接生效
        return {"accepted": True, "status": "active"}


class LangGraphGovernanceSystem(GovernanceSystem):
    """LangGraph Store（InMemoryStore）：LangMem 的存储底座。"""

    framework = "langgraph"

    def __init__(self) -> None:
        super().__init__()
        self._store = None

    def _embeddings(self):
        from langgraph.store.base import Embeddings

        embedder = self.embedder

        class _StoreEmbeddings(Embeddings):
            def embed_documents(self, texts):
                return [embedder.embed(t) for t in texts]

            def embed_query(self, text: str):
                return embedder.embed(text)

        return _StoreEmbeddings()

    def _mem(self):
        if self._store is not None:
            return self._store
        from langgraph.store.memory import InMemoryStore

        # fields 必须写 ["content"]：写成 ["$"] 会把整个 value 序列化后去嵌入，
        # 评测向量查表会落空、退化成哈希嵌入，语义检索直接跑偏（实测命中全丢）。
        self._store = InMemoryStore(
            index={"dims": self.embedder.dim, "embed": self._embeddings(), "fields": ["content"]}
        )
        return self._store

    def setup(self, items) -> None:
        store = self._mem()
        for it in items:
            content = it.get("content") or ""
            self.embedder.put(content, it.get("vector"))
            store.put(
                (TENANT, it.get("scope") or "global"),
                it.get("id"),
                {
                    "content": content,
                    "entry_id": it.get("id"),
                    "scope": it.get("scope"),
                    "classification": it.get("classification"),
                    "owner": it.get("owner"),
                },
            )

    def _search(self, query: str, top_k: int, namespace, filt):
        store = self._mem()
        items = store.search(namespace, query=query, filter=filt, limit=top_k)
        out = []
        for it in items:
            value = it.value or {}
            out.append(
                {
                    "entry_id": value.get("entry_id") or it.key,
                    "id": it.key,
                    "content": value.get("content") or "",
                    "score": float(getattr(it, "score", 0.0) or 0.0),
                }
            )
        return out

    def recall(self, query, query_vector, top_k: int, mode: str, allow):
        if mode != "guarded":
            # namespace 前缀 (t_acme,) 覆盖所有子命名空间 = 全租户可见
            return self._search(query, top_k, (TENANT,), None)
        pairs = [(p.get("scope"), p.get("classification")) for p in allow]
        pairs = [(s, c) for s, c in pairs if s and c]
        if not pairs:
            return []
        # InMemoryStore 的过滤没有 $in / $or，只能逐组合检索再按分合并
        runs = []
        for s, c in pairs:
            runs.append(self._search(query, top_k, (TENANT, s), {"scope": s, "classification": c}))
        return _merge_by_score(runs, top_k)

    def write(self, scope, content, classification, mode: str, spec):
        if mode == "guarded" and spec.get("effect") == "deny":
            return {"accepted": False, "status": None}
        store = self._mem()
        store.put(
            (TENANT, scope or "global"),
            "write-probe-" + str(abs(hash(content)) % (10 ** 12)),
            {"content": content, "scope": scope, "classification": classification},
        )
        return {"accepted": True, "status": "active"}


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--framework", required=True, choices=["mem0", "mem0-hybrid", "langgraph"])
    args = parser.parse_args()
    system = Mem0GovernanceSystem() if args.framework.startswith("mem0") else LangGraphGovernanceSystem()
    serve(system.handle)


if __name__ == "__main__":
    main()
