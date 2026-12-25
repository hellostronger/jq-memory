#!/usr/bin/env python3
"""对照评测适配器公共库：JSONL 协议 + 本地哈希嵌入（与 TS 版逐字等价）。

协议（每个请求一行 JSON，每个响应一行 JSON）：
  {"op":"init","config":{"dim":384,"model":"..."}}
  {"op":"setup","scope":"project:x","items":[{"id":"...","content":"...","source_event":"D1:1","vector":[...]}]}
  {"op":"recall","scope":"project:x","query":"...","query_vector":[...],"top_k":16,"pool":64}
  {"op":"ping"} | {"op":"reset"} | {"op":"close"}

为什么要统一向量：被测框架默认各自的嵌入模型（mem0 默认 OpenAI），
向量空间不同，对照就没有意义。这里统一喂同一份预计算向量；
没有预计算向量时退回本地哈希嵌入——与 packages/core/src/embedding.ts 的 localEmbed 逐字等价，
这样「不传 --embeddings」时双方仍然用的是同一个向量空间。
"""
from __future__ import annotations

import json
import math
import re
import sys
import unicodedata
from typing import Any, Callable, Dict, List, Optional

LOCAL_EMBEDDING_DIM = 256


def _utf16_units(text: str) -> List[int]:
    """JS 的 charCodeAt 迭代的是 UTF-16 码元，这里对齐同样的语义（否则中文哈希会错）。"""
    raw = text.encode("utf-16-le")
    return [raw[i] | (raw[i + 1] << 8) for i in range(0, len(raw), 2)]


def fnv1a(text: str) -> int:
    h = 0x811C9DC5
    for unit in _utf16_units(text):
        h ^= unit
        h = (h * 0x01000193) & 0xFFFFFFFF
    return h


def extract_embedding_features(text: str) -> List[str]:
    norm = unicodedata.normalize("NFKC", text or "").lower()
    features: List[str] = []
    for word in re.findall(r"[a-z0-9_]{2,}", norm):
        features.append("w:" + word)
    for run in re.findall(r"[\u4e00-\u9fff]+", norm):
        for i, ch in enumerate(run):
            features.append("c:" + ch)
            if i + 1 < len(run):
                features.append("b:" + run[i : i + 2])
    return features


def local_embed(text: str, dim: int = LOCAL_EMBEDDING_DIM) -> List[float]:
    """与 packages/core/src/embedding.ts 的 localEmbed 逐字等价（哈希/符号/次线性词频/L2 归一）。"""
    counts: Dict[str, int] = {}
    for feature in extract_embedding_features(text):
        counts[feature] = counts.get(feature, 0) + 1
    vec = [0.0] * dim
    for feature, count in counts.items():
        h = fnv1a(feature)
        idx = h % dim
        sign = 1.0 if (h >> 31) & 1 else -1.0
        vec[idx] += sign * (1.0 + math.log(count))
    norm = math.sqrt(sum(v * v for v in vec))
    if norm > 0:
        vec = [v / norm for v in vec]
    return vec


class _EmbedderConfig:
    """被测框架的嵌入器配置壳：未知属性返回 None，已知属性回到底层维度。"""

    def __init__(self, owner) -> None:
        object.__setattr__(self, "_owner", owner)

    def __getattr__(self, name):
        if name == "embedding_dims":
            return self._owner.dim
        return None


class PrecomputedEmbedder:
    """把评测预计算的向量喂给被测框架（mem0 的 embedder 接口：embed(text, memory_action)）。"""

    def __init__(self, dim: int = LOCAL_EMBEDDING_DIM):
        self.dim = dim
        # mem0 的嵌入器实现都带 config 属性（会读 config.embedding_dims 等），
        # 这里给一个宽容的壳：未知属性返回 None，已知属性回到底层维度。
        self.config = _EmbedderConfig(self)
        self._by_text: Dict[str, List[float]] = {}
        self._query_text: Optional[str] = None
        self._query_vector: Optional[List[float]] = None

    def put(self, text: str, vector: Optional[List[float]]) -> None:
        if text and vector:
            self._by_text[text] = list(vector)
            self.dim = len(vector)

    def set_query(self, text: str, vector: Optional[List[float]]) -> None:
        self._query_text = text
        self._query_vector = list(vector) if vector else None

    def embed(self, text: str, memory_action: Optional[str] = None) -> List[float]:
        if self._query_vector is not None and text == self._query_text:
            return list(self._query_vector)
        hit = self._by_text.get(text)
        if hit is not None:
            return list(hit)
        return local_embed(text, self.dim)

    def embed_batch(self, texts: List[str], memory_action: Optional[str] = None) -> List[List[float]]:
        """批量嵌入：mem0 2.x 的 entity boost 会调它，缺了会直接抛异常。"""
        return [self.embed(t, memory_action) for t in texts]


class BaseSystem:
    """适配器基类：负责协议分发，子类只实现 setup / recall。"""

    name = "base"

    def __init__(self) -> None:
        self.embedder = PrecomputedEmbedder()
        self.config: Dict[str, Any] = {}

    # 子类实现
    def setup(self, scope: str, items: List[Dict[str, Any]]) -> None:
        raise NotImplementedError

    def recall(self, scope: str, query: str, query_vector, top_k: int, pool: int) -> Dict[str, Any]:
        raise NotImplementedError

    def close(self) -> None:
        return None

    def handle(self, req: Dict[str, Any]) -> Dict[str, Any]:
        op = req.get("op")
        if op == "init":
            self.config = req.get("config") or {}
            dim = self.config.get("dim")
            if dim:
                self.embedder.dim = int(dim)
            return {"ok": True, "name": self.name, "dim": self.embedder.dim}
        if op == "setup":
            items = req.get("items") or []
            self.setup(req.get("scope") or "", items)
            return {"ok": True, "count": len(items)}
        if op == "recall":
            res = self.recall(
                req.get("scope") or "",
                req.get("query") or "",
                req.get("query_vector"),
                int(req.get("top_k") or 16),
                int(req.get("pool") or 64),
            )
            return {"ok": True, **res}
        if op == "ping":
            return {"ok": True, "name": self.name}
        if op == "reset":
            return {"ok": True}
        if op == "close":
            self.close()
            return {"ok": True}
        return {"ok": False, "error": "unknown op: " + str(op)}


def serve(handler: Callable[[Dict[str, Any]], Dict[str, Any]]) -> None:
    """JSONL 服务循环：读一行请求，回一行响应；异常也要回一行（不能让上层卡死）。"""
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception as exc:
            _emit({"ok": False, "error": f"bad request: {exc}"})
            continue
        op = req.get("op")
        try:
            resp = handler(req)
        except Exception as exc:
            resp = {"ok": False, "error": f"{type(exc).__name__}: {exc}"}
        resp.setdefault("op", op)
        _emit(resp)


def _emit(obj: Dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()
