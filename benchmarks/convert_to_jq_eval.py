#!/usr/bin/env python3
"""把主流记忆评测集转换成 jq-eval 可直接导入的格式（配合 jq_memory 适配器）。

产出两类文件：
  - *.jsonl        jq-eval POST /api/v1/datasets/{id}/import 导入的 QA 数据
  - *.seed.json    数据集级记忆种子，POST /api/v1/datasets/{id}/memory-seed 灌入

口径说明：
  LoCoMo（locomo10.json，10 段对话 × ~199 题）
    - 一段对话 = 一个数据集（同一批 QA 共享一份对话记忆）
    - 种子：每轮对话一条 fact，content 带会话时间与说话人，
      source_event = dia_id（如 D1:3），与题目的 target_chunk_ids=evidence 对齐
    - 数据集级 memory_seed 写入 *.seed.json，scope = project:locomo-<sample_id>
    - 每题 qa_metadata 里带 memory_scope，召回范围与种子一致

  LongMemEval（longmemeval_oracle.json / _s_cleaned.json）
    - 每题独立：haystack 会话互不相同，因此 memory_seed 写在题级（题内自带 items）
    - 种子：每个 session 的每轮对话一条 fact，source_event = session_id，
      与官方 answer_session_ids（会话级证据）对齐；content 带日期与角色
    - 默认只取 oracle（15MB）；s/m 版本需 git lfs pull，文件大，慎用

用法：
  python benchmarks/convert_to_jq_eval.py locomo \
      --input benchmarks/datasets/locomo/data/locomo10.json \
      --output-dir benchmarks/converted/locomo

  python benchmarks/convert_to_jq_eval.py longmemeval \
      --input benchmarks/datasets/longmemeval/hf_data/longmemeval_oracle.json \
      --output-dir benchmarks/converted/longmemeval \
      --limit 50
"""
from __future__ import annotations

import argparse
import ast
import json
import re
from pathlib import Path
from typing import Any, Dict, Iterable, List

LOCOMO_CATEGORY = {
    1: "multi_hop",
    2: "temporal",
    3: "open_domain",
    4: "single_hop",
    5: "adversarial",
}


def _write_jsonl(path: Path, records: Iterable[Dict[str, Any]]) -> int:
    path.parent.mkdir(parents=True, exist_ok=True)
    n = 0
    with path.open("w", encoding="utf-8") as f:
        for record in records:
            f.write(json.dumps(record, ensure_ascii=False) + "\n")
            n += 1
    return n


def _write_json(path: Path, obj: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(obj, ensure_ascii=False, indent=2), encoding="utf-8")


def _as_list(value: Any) -> List[Any]:
    """LoCoMo 的部分字段在不同版本里可能是 list，也可能是 Python 字面量字符串"""
    if isinstance(value, list):
        return value
    if isinstance(value, str):
        text = value.strip()
        if not text:
            return []
        try:
            parsed = json.loads(text)
        except Exception:
            try:
                parsed = ast.literal_eval(text)
            except Exception:
                return [text]
        return parsed if isinstance(parsed, list) else [parsed]
    return []


def _slug(text: str) -> str:
    return re.sub(r"[^a-zA-Z0-9_-]+", "-", str(text)).strip("-") or "sample"


# --------------------------------------------------------------------------- LoCoMo


def convert_locomo(input_path: Path, output_dir: Path, *, limit: int | None = None) -> Dict[str, Any]:
    data = json.loads(input_path.read_text(encoding="utf-8"))
    manifest: Dict[str, Any] = {"benchmark": "locomo", "datasets": []}

    for idx, sample in enumerate(data):
        if limit is not None and idx >= limit:
            break
        sample_id = str(sample.get("sample_id") or f"conv-{idx}")
        slug = _slug(sample_id)
        scope = f"project:locomo-{slug}"
        conv = sample.get("conversation") or {}

        # 收集 session：session_1, session_2, ...（按编号排序，跳过日期字段）
        session_nums = sorted(
            int(m.group(1))
            for key in conv
            if (m := re.fullmatch(r"session_(\d+)", str(key)))
        )
        seed_items: List[Dict[str, Any]] = []
        for num in session_nums:
            turns = _as_list(conv.get(f"session_{num}"))
            session_date = str(conv.get(f"session_{num}_date_time") or "").strip()
            for turn in turns:
                if not isinstance(turn, dict):
                    continue
                text = str(turn.get("text") or "").strip()
                dia_id = str(turn.get("dia_id") or "").strip()
                if not text or not dia_id:
                    continue
                speaker = str(turn.get("speaker") or "").strip()
                content = f"[{session_date}] {speaker}: {text}" if session_date else f"{speaker}: {text}"
                seed_items.append({
                    "scope": scope,
                    "content": content,
                    "kind": "episode",
                    "source_event": dia_id,
                    "source_session": f"session_{num}",
                })

        records: List[Dict[str, Any]] = []
        for qa in sample.get("qa") or []:
            question = str(qa.get("question") or "").strip()
            if not question:
                continue
            answer = qa.get("answer")
            if isinstance(answer, list):
                answer = "\n".join(str(a) for a in answer)
            answer = "" if answer is None else str(answer)
            category = qa.get("category")
            try:
                category_int = int(category)
            except (TypeError, ValueError):
                category_int = None
            # LoCoMo 官方口径：类别 5（对抗题）不含 answer，只有 adversarial_answer；
            # 模型答出「no information available / not mentioned」即得分，
            # 因此 ground_truth 用拒答口径，避免空答案让 F1/judge 失真
            if category_int == 5 or not answer.strip():
                answer = "No information available"
            evidence = [str(e).strip() for e in _as_list(qa.get("evidence")) if str(e).strip()]
            adversarial = qa.get("adversarial_answer")
            record: Dict[str, Any] = {
                "question": question,
                "answer": answer,
                "ground_truth": answer,
                "question_type": LOCOMO_CATEGORY.get(category_int or -1, "unknown"),
                "target_chunk_ids": evidence,
                "memory_scope": scope,
                "metadata": {
                    "benchmark": "locomo",
                    "sample_id": sample_id,
                    "category": category_int,
                    "evidence": evidence,
                    **({"adversarial_answer": adversarial} if adversarial is not None else {}),
                },
            }
            records.append(record)

        qa_path = output_dir / f"locomo_{slug}.jsonl"
        seed_path = output_dir / f"locomo_{slug}.seed.json"
        qa_count = _write_jsonl(qa_path, records)
        _write_json(seed_path, {"scope": scope, "items": seed_items})
        manifest["datasets"].append({
            "sample_id": sample_id,
            "scope": scope,
            "qa_file": str(qa_path),
            "seed_file": str(seed_path),
            "qa_count": qa_count,
            "seed_count": len(seed_items),
        })

    _write_json(output_dir / "manifest.json", manifest)
    return manifest


# ----------------------------------------------------------------------- LongMemEval


def convert_longmemeval(
    input_path: Path, output_dir: Path, *, limit: int | None = None
) -> Dict[str, Any]:
    data = json.loads(input_path.read_text(encoding="utf-8"))
    records: List[Dict[str, Any]] = []

    for idx, item in enumerate(data):
        if limit is not None and idx >= limit:
            break
        question_id = str(item.get("question_id") or f"q-{idx}")
        scope = f"project:longmemeval-{_slug(question_id)}"
        sessions = item.get("haystack_sessions") or []
        session_ids = item.get("haystack_session_ids") or []
        dates = item.get("haystack_dates") or []

        seed_items: List[Dict[str, Any]] = []
        for s_idx, turns in enumerate(sessions):
            session_id = str(session_ids[s_idx]) if s_idx < len(session_ids) else f"session_{s_idx}"
            session_date = str(dates[s_idx]) if s_idx < len(dates) else ""
            for turn in _as_list(turns):
                if not isinstance(turn, dict):
                    continue
                text = str(turn.get("content") or "").strip()
                if not text:
                    continue
                role = str(turn.get("role") or "user").strip()
                content = f"[{session_date}] {role}: {text}" if session_date else f"{role}: {text}"
                seed_items.append({
                    "scope": scope,
                    "content": content,
                    "kind": "episode",
                    # 会话级证据：LongMemEval 官方按 answer_session_ids 评召回
                    "source_event": session_id,
                    "source_session": session_id,
                })

        answer_session_ids = [str(s) for s in (item.get("answer_session_ids") or [])]
        question = str(item.get("question") or "").strip()
        if not question:
            continue
        answer = str(item.get("answer") or "")
        records.append({
            "question": question,
            "answer": answer,
            "ground_truth": answer,
            "question_type": str(item.get("question_type") or "unknown"),
            "target_chunk_ids": answer_session_ids,
            "memory_scope": scope,
            "memory_seed": {"scope": scope, "items": seed_items},
            "metadata": {
                "benchmark": "longmemeval",
                "question_id": question_id,
                "question_type": item.get("question_type"),
                "question_date": item.get("question_date"),
                "answer_session_ids": answer_session_ids,
                "session_count": len(sessions),
            },
        })

    qa_path = output_dir / "longmemeval.jsonl"
    qa_count = _write_jsonl(qa_path, records)
    manifest = {
        "benchmark": "longmemeval",
        "qa_file": str(qa_path),
        "qa_count": qa_count,
        "mode": "per_question_memory_seed",
    }
    _write_json(output_dir / "manifest.json", manifest)
    return manifest


def main() -> None:
    parser = argparse.ArgumentParser(description="记忆评测集 -> jq-eval 导入格式")
    parser.add_argument("benchmark", choices=["locomo", "longmemeval"])
    parser.add_argument("--input", required=True, help="原始评测集 JSON 路径")
    parser.add_argument("--output-dir", required=True, help="输出目录")
    parser.add_argument("--limit", type=int, default=None, help="最多转换多少段对话/题目")
    args = parser.parse_args()

    input_path = Path(args.input)
    output_dir = Path(args.output_dir)
    if args.benchmark == "locomo":
        manifest = convert_locomo(input_path, output_dir, limit=args.limit)
    else:
        manifest = convert_longmemeval(input_path, output_dir, limit=args.limit)
    print(json.dumps(manifest, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
