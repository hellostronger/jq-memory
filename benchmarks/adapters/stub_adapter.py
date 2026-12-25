#!/usr/bin/env python3
"""词面基线适配器：没有任何框架依赖，用纯词面重叠排序。

它的作用有两个：
  1) 给整条对照链路提供下限参照（比任何框架都简单）；
  2) 让 harness 本身可以在没有装任何框架、没有 LLM 的情况下跑通（自测用）。
"""
from __future__ import annotations

import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from _benchmem import BaseSystem, serve

WORD_RE = re.compile(r"[a-z0-9_]{2,}|[\u4e00-\u9fff]")


def tokenize(text: str):
    return set(WORD_RE.findall((text or "").lower()))


class LexicalBaseline(BaseSystem):
    name = "lexical-baseline"

    def __init__(self) -> None:
        super().__init__()
        self._items = {}

    def setup(self, scope: str, items) -> None:
        self._items[scope] = list(items)

    def recall(self, scope: str, query: str, query_vector, top_k: int, pool: int):
        items = self._items.get(scope, [])
        q = tokenize(query)
        scored = []
        for it in items:
            t = tokenize(it.get("content") or "")
            inter = len(q & t)
            score = inter / (len(q) ** 0.5) if q else 0.0
            scored.append(
                {
                    "id": it.get("id"),
                    "content": it.get("content") or "",
                    "source_event": it.get("source_event"),
                    "score": score,
                }
            )
        scored.sort(key=lambda x: (-x["score"], x["id"] or ""))
        return {"entries": scored[:top_k], "pool": scored[:pool]}


if __name__ == "__main__":
    serve(LexicalBaseline().handle)
