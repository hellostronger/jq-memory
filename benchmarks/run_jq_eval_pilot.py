#!/usr/bin/env python3
"""jq-memory × jq-eval 端到端试点脚本。

一条命令跑通：建数据集 -> 导入 QA -> 灌记忆种子 -> 建 jq_memory 系统 ->
发起调用批次（预灌记忆 + recall + reader 答题）-> 评估（检索 + 端到端）-> 打印结果。

依赖：jq-memory 服务已启动（bench policy/auth）、jq-eval 后端与 Celery worker 已启动。
"""
from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

import httpx


def _check(resp: httpx.Response, step: str) -> dict:
    if resp.status_code >= 400:
        print(f"[FAIL] {step}: HTTP {resp.status_code} {resp.text[:500]}")
        sys.exit(1)
    return resp.json() if resp.content else {}


def _poll(client: httpx.Client, url: str, done: set[str], timeout_s: int, label: str) -> dict:
    deadline = time.time() + timeout_s
    last = None
    while time.time() < deadline:
        try:
            data = client.get(url, timeout=30).json()
        except httpx.HTTPError as e:
            print(f"  [{label}] poll retry: {e}")
            time.sleep(3)
            continue
        status = data.get("status")
        if data != last:
            print(f"  [{label}] status={status} progress={data.get('progress')} "
                  f"completed={data.get('completed_count')}/{data.get('total_count')}", flush=True)
            last = data
        if status in done:
            return data
        time.sleep(5)
    print(f"[TIMEOUT] {label} 超过 {timeout_s}s 未完成，最后状态: {last}")
    sys.exit(1)


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--base", default="http://127.0.0.1:8000/api/v1")
    p.add_argument("--memory-url", default="http://127.0.0.1:8787")
    p.add_argument("--memory-token", default="tok_bench")
    p.add_argument("--dataset-name", required=True)
    p.add_argument("--dataset-id", help="复用已有数据集（跳过建集/导入/种子）")
    p.add_argument("--rag-system-id", help="复用已有被测系统（跳过创建与健康检查）")
    p.add_argument("--qa-file", help="转换后的 QA JSONL")
    p.add_argument("--seed-file", help="数据集级 memory_seed JSON（LoCoMo）")
    p.add_argument("--scope", default="project:jq-memory")
    p.add_argument("--reader-model-id", required=True)
    p.add_argument("--judge-model-id", required=True)
    p.add_argument("--qa-limit", type=int, default=10)
    p.add_argument("--top-k", type=int, default=12)
    p.add_argument("--budget-tokens", type=int, default=1600)
    p.add_argument("--max-tokens", type=int, default=2048)
    p.add_argument("--metrics", default="hit_rate_k,mrr_k,recall_k,locomo_f1,memory_judge")
    p.add_argument("--poll-timeout", type=int, default=1800)
    p.add_argument("--skip-eval", action="store_true")
    args = p.parse_args()

    client = httpx.Client(timeout=120)

    # 0) 健康检查
    mem_health = httpx.get(
        args.memory_url + "/v1/health",
        headers={"authorization": f"Bearer {args.memory_token}"},
        timeout=10,
    ).json()
    print("jq-memory health:", json.dumps(mem_health, ensure_ascii=False))
    _check(client.get(args.base + "/health"), "jq-eval health")

    # 1) 建数据集（复用已有数据集时跳过导入与种子）
    if args.dataset_id:
        dataset_id = args.dataset_id
        print("dataset (reuse):", dataset_id)
    else:
        if not args.qa_file:
            print("[FAIL] 未指定 --dataset-id 时必须提供 --qa-file")
            sys.exit(1)
        ds = _check(client.post(args.base + "/datasets", json={
            "name": args.dataset_name,
            "description": "jq-memory 记忆评测（自动创建）",
        }), "创建数据集")
        dataset_id = ds["id"]
        print("dataset:", dataset_id)

        # 2) 导入 QA
        qa_path = Path(args.qa_file)
        with qa_path.open("rb") as f:
            imp = _check(client.post(
                f"{args.base}/datasets/{dataset_id}/import",
                files={"file": (qa_path.name, f, "application/json")},
            ), "导入 QA")
        print("imported:", imp.get("imported_count"))

        # 3) 数据集级记忆种子（可选）
        if args.seed_file:
            seed = json.loads(Path(args.seed_file).read_text(encoding="utf-8"))
            r = _check(client.post(f"{args.base}/datasets/{dataset_id}/memory-seed", json=seed), "灌入记忆种子")
            print("memory-seed:", r.get("scope"), "count=", r.get("count"))

    # 4) 建 jq_memory 被测系统
    if args.rag_system_id:
        rag_id = args.rag_system_id
        print("rag_system (reuse):", rag_id)
    else:
        rag = _check(client.post(args.base + "/rag-systems", json={
            "name": f"jq-memory-{int(time.time())}",
            "system_type": "jq_memory",
            "description": "jq-memory 记忆网关（自动创建）",
            "connection_config": {
                "api_endpoint": args.memory_url,
                "api_key": args.memory_token,
                "scope": args.scope,
                "top_k": args.top_k,
                "budget_tokens": args.budget_tokens,
                "llm_model_id": args.reader_model_id,
                "temperature": 0,
                "max_tokens": args.max_tokens,
            },
            "llm_config": {},
            "retrieval_config": {},
        }), "创建 jq_memory 系统")
        rag_id = rag["id"]
        print("rag_system:", rag_id)

        # 5) 健康检查（可选，失败不阻塞）
        h = client.post(f"{args.base}/rag-systems/{rag_id}/health", timeout=30)
        print("rag health:", h.status_code, h.text[:200])

    # 6) 调用批次
    batch = _check(client.post(args.base + "/invocations", json={
        "name": f"{args.dataset_name} pilot {args.qa_limit}",
        "dataset_id": dataset_id,
        "rag_system_id": rag_id,
        "qa_limit": args.qa_limit,
    }), "创建调用批次")
    batch_id = batch["id"]
    print("batch:", batch_id, "total=", batch.get("total_count"))
    _check(client.post(f"{args.base}/invocations/{batch_id}/run"), "启动调用批次")
    batch = _poll(client, f"{args.base}/invocations/{batch_id}", {"completed", "failed", "cancelled"},
                  args.poll_timeout, "invocation")
    print("batch done:", batch.get("status"), batch.get("completed_count"), "/", batch.get("total_count"),
          "failed=", batch.get("failed_count"), "error=", batch.get("error"))

    inv = client.get(f"{args.base}/invocations/{batch_id}/results", params={"limit": 50}).json()
    items = inv if isinstance(inv, list) else inv.get("items", inv.get("results", []))
    for it in items[: args.qa_limit]:
        print(f"  Q: {it.get('question','')[:80]}")
        print(f"  A: {str(it.get('answer',''))[:160]}")
        print(f"  retrieval_ids={it.get('retrieval_ids')} status={it.get('status')} error={it.get('error')}")

    if args.skip_eval:
        return

    # 7) 评估
    ev = _check(client.post(args.base + "/evaluations", json={
        "name": f"{args.dataset_name} eval {int(time.time())}",
        "invocation_batch_id": batch_id,
        # 必须复用调用结果：否则评估会拿 QARecord.answer（标准答案）当预测答案，失败也记满分
        "reuse_invocation": True,
        "llm_model_id": args.judge_model_id,
        "metrics": [m.strip() for m in args.metrics.split(",") if m.strip()],
        "batch_size": 5,
    }), "创建评估")
    eval_id = ev["id"]
    print("evaluation:", eval_id)
    _check(client.post(f"{args.base}/evaluations/{eval_id}/run"), "启动评估")
    ev = _poll(client, f"{args.base}/evaluations/{eval_id}", {"completed", "failed", "cancelled"},
               args.poll_timeout, "evaluation")
    print("eval done:", ev.get("status"), "error=", ev.get("error"))
    print("summary:", json.dumps(ev.get("summary"), ensure_ascii=False, indent=2)[:2000])

    res = client.get(f"{args.base}/evaluations/{eval_id}/results", params={"limit": 100}).json()
    rows = res if isinstance(res, list) else res.get("items", res.get("results", []))
    pred_by_qa = {str(it.get("qa_record_id")): it for it in items}
    for r in rows[: args.qa_limit]:
        print("---")
        print("Q:", str(r.get("question", ""))[:100])
        pred = (pred_by_qa.get(str(r.get("qa_record_id")), {}) or {}).get("answer")
        print("pred:", str(pred)[:160], "| gold:", str(r.get("ground_truth", ""))[:100])
        print("scores:", json.dumps(r.get("metric_scores"), ensure_ascii=False)[:300])
        print("attribution:", r.get("attribution"))

    print(f"\nDONE dataset={dataset_id} batch={batch_id} eval={eval_id}")


if __name__ == "__main__":
    main()
