#!/usr/bin/env python3
"""给基准数据预计算语义向量，输出给检索评测 harness 用。

为什么要这一步：
  jq-memory 默认用本地哈希嵌入（纯词面哈希，没有语义能力）。要让「带权重的召回」
  真正有效，向量那一路必须换成真模型；CPU 上跑得动、又不依赖外部 API 的选择是
  BAAI/bge-small-en-v1.5（384 维，~130MB）。

用法：
  python benchmarks/embed_seeds.py --dataset locomo --out benchmarks/embedded/locomo.json
  python benchmarks/embed_seeds.py --dataset longmemeval --out benchmarks/embedded/lme.json

输出结构（分组按 scope 隔离，items 与种子文件同序，queries 与 QA 文件同序）：
  {"model": "...", "dim": 384, "groups": [
     {"scope": "...", "items": [{"source_event": "...", "vector": [...]}],
      "queries": [{"question": "...", "vector": [...]}]}
  ]}
"""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CONVERTED = ROOT / "benchmarks" / "converted"

# bge 系列的官方检索指令：查询侧加前缀，文档侧不加
QUERY_INSTRUCTION = "Represent this sentence for searching relevant passages: "


def load_locomo():
    manifest = json.loads((CONVERTED / "locomo" / "manifest.json").read_text(encoding="utf-8"))
    groups = []
    for ds in manifest["datasets"]:
        seed = json.loads((ROOT / ds["seed_file"]).read_text(encoding="utf-8"))
        qas = [
            json.loads(line)
            for line in (ROOT / ds["qa_file"]).read_text(encoding="utf-8").splitlines()
            if line.strip()
        ]
        groups.append(
            {
                "scope": ds["scope"],
                "items": [{"source_event": i.get("source_event")} for i in seed["items"]],
                "queries": [{"question": q["question"]} for q in qas],
                "texts": [i["content"] for i in seed["items"]],
                "query_texts": [q["question"] for q in qas],
            }
        )
    return groups


def load_longmemeval():
    path = CONVERTED / "longmemeval" / "longmemeval.jsonl"
    groups = []
    with path.open(encoding="utf-8") as fh:
        for line in fh:
            if not line.strip():
                continue
            qa = json.loads(line)
            seed = qa.get("memory_seed") or {}
            items = seed["items"] if isinstance(seed, dict) else seed
            groups.append(
                {
                    "scope": qa.get("memory_scope"),
                    "items": [{"source_event": i.get("source_event")} for i in items],
                    "queries": [{"question": qa["question"]}],
                    "texts": [i["content"] for i in items],
                    "query_texts": [qa["question"]],
                }
            )
    return groups


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--dataset", default="locomo", choices=["locomo", "longmemeval"])
    ap.add_argument(
        "--model",
        default=str(ROOT / "benchmarks" / "models" / "bge-small-en-v1.5"),
        help="本地模型目录或 HF 模型名",
    )
    ap.add_argument("--out", required=True)
    ap.add_argument("--batch-size", type=int, default=64)
    ap.add_argument("--limit", type=int, default=0, help="只处理前 N 组（调试用）")
    ap.add_argument("--no-instruction", action="store_true", help="查询侧不加 bge 指令前缀")
    args = ap.parse_args()

    from sentence_transformers import SentenceTransformer

    print(f"[embed] 加载模型 {args.model}", flush=True)
    model = SentenceTransformer(args.model, device="cpu")

    groups = load_locomo() if args.dataset == "locomo" else load_longmemeval()
    if args.limit:
        groups = groups[: args.limit]
    print(f"[embed] {args.dataset} 共 {len(groups)} 组", flush=True)

    out_groups = []
    dim = None
    for gi, g in enumerate(groups):
        doc_vecs = model.encode(
            g["texts"], batch_size=args.batch_size, normalize_embeddings=True, show_progress_bar=False
        )
        q_texts = g["query_texts"]
        if not args.no_instruction:
            q_texts = [QUERY_INSTRUCTION + t for t in q_texts]
        q_vecs = model.encode(
            q_texts, batch_size=args.batch_size, normalize_embeddings=True, show_progress_bar=False
        )
        dim = len(doc_vecs[0]) if len(doc_vecs) else dim
        out_groups.append(
            {
                "scope": g["scope"],
                "items": [
                    {"source_event": it["source_event"], "vector": v.tolist()}
                    for it, v in zip(g["items"], doc_vecs)
                ],
                "queries": [
                    {"question": q["question"], "vector": v.tolist()}
                    for q, v in zip(g["queries"], q_vecs)
                ],
            }
        )
        if (gi + 1) % 10 == 0 or gi + 1 == len(groups):
            print(f"[embed] {gi + 1}/{len(groups)}", flush=True)

    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(
        json.dumps({"model": args.model, "dim": dim, "groups": out_groups}, ensure_ascii=False),
        encoding="utf-8",
    )
    print(f"[embed] 写入 {out} ({out.stat().st_size / 1e6:.1f} MB)")


if __name__ == "__main__":
    main()