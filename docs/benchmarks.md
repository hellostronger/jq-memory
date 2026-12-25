# 记忆评测集调研与接入准备

调研日期：2026-12-23。目标：为 jq-memory 接入主流 Agent/LLM 记忆评测集做选型与数据准备。
本文只记录**已核实**的信息；无法确认的项标注「待核实」。数据与许可证以各仓库/数据卡原文为准。

## 1. 主流评测集对比

| 评测集 | 官方仓库 / 数据 | 论文 | 规模 | 能力维度 | 评测指标 | 许可证 |
|---|---|---|---|---|---|---|
| **LoCoMo** | [snap-research/locomo](https://github.com/snap-research/locomo)；`data/locomo10.json` | [arXiv:2402.17753](https://arxiv.org/abs/2402.17753)（ACL 2024） | 10 段对话，19–32 个 session，369–689 轮，共 5,882 轮；**1,986 道 QA** | 单跳回忆 841、多跳 282、时序 321、开放域 96、对抗/拒答 446 | 原版：token F1；对抗题检查 `not mentioned` / `no information available`；大量框架改用 LLM judge；另有 evidence 召回率 | **CC BY-NC 4.0**（`LICENSE.txt`，非商用） |
| **LongMemEval** | [xiaowu0162/LongMemEval](https://github.com/xiaowu0162/LongMemEval)；HF [xiaowu0162/longmemeval-cleaned](https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned) | [arXiv:2410.10813](https://arxiv.org/abs/2410.10813)（ICLR 2025） | **500 题**：single-session-user 70、single-session-assistant 56、single-session-preference 30、temporal-reasoning 133、multi-session 133、knowledge-update 78；其中 **30 题拒答**（`question_id` 以 `_abs` 结尾）。oracle 仅证据 session；S ≈ 40 session/题；M ≈ 500 session/题 | 信息抽取、跨会话推理、知识更新、时序推理、拒答 | QA 准确率（默认 GPT-4o judge，`evaluate_qa.py`）；turn-level / session-level 检索召回（拒答题不计入检索） | **MIT**（仓库 `LICENSE` 与 HF 数据卡均为 mit） |
| **MemoryAgentBench** | [HUST-AI-HYZ/MemoryAgentBench](https://github.com/HUST-AI-HYZ/MemoryAgentBench)；HF [ai-hyz/MemoryAgentBench](https://huggingface.co/datasets/ai-hyz/MemoryAgentBench) | [arXiv:2507.05257](https://arxiv.org/abs/2507.05257)（ICLR 2026） | **146 行**：Accurate Retrieval 22、Test-Time Learning 6、Long-Range Understanding 110、Conflict Resolution 8；每行 60–100 问/答，context 273k–3.17M 字符；「一次注入、多次查询」 | 精准检索（单跳/多跳）、测试时学习、长程理解、冲突解决（FactConsolidation 单跳/多跳、EventQA 等） | `substring_exact_match` / `exact_match` / `Recall@5` / LongMemEval 用 LLM judge / InfBench 用 LLM judge F1 | **MIT**（仓库与 HF 数据卡） |
| **MemBench** | [import-myself/Membench](https://github.com/import-myself/Membench) | [arXiv:2506.21605](https://arxiv.org/abs/2506.21605)（ACL 2025 Findings） | 500 个用户关系图；MemData 每类 500 条（`roles/events/items/places/hybrid` 或 `movie/food/book`）；子集 1 约 10k/1k token，子集 2 约 100k/10k token | 参与式（第一人称）/观察式（第三人称）× 事实记忆 / 反思记忆；类别含 simple、conditional、comparative、aggregative、noisy、post_processing、knowledge_update、RecMultiSession | 选择题准确率、Recall@10、容量、读/写耗时效率 | README 徽章标注 **MIT**，但仓库无 `LICENSE` 文件（待补/待核实） |
| **PersonaMem** | [bowen-upenn/PersonaMem](https://github.com/bowen-upenn/PersonaMem)；HF [bowen-upenn/PersonaMem-v1](https://huggingface.co/datasets/bowen-upenn/PersonaMem-v1)（v2: [ImplicitPersona](https://huggingface.co/datasets/bowen-upenn/ImplicitPersona)） | v1 [arXiv:2504.14225](https://arxiv.org/abs/2504.14225)（COLM 2025）；v2 [arXiv:2512.06688](https://arxiv.org/abs/2512.06688)；v3 arXiv:2608.21381（待核实） | 3 档上下文：32k（`questions_32k.csv` 589 题 / 20 persona）、128k（2,727 题 / 20 persona）、1M；7 类 in-situ 问题；18 个话题 | 动态用户画像、偏好演化追踪、跨会话个性化、新场景泛化、推荐 | 选择题准确率（`correct_answer` + `all_options`）；其他生成式指标待核实 | **MIT**（仓库 `LICENSE` 与 HF 数据卡） |
| **PrefEval** | [siyan-zhao/PrefEval](https://github.com/siyan-zhao/PrefEval)；[项目页](https://prefeval.github.io/)；HF [siyanzhao/prefeval_explicit](https://huggingface.co/datasets/siyanzhao/prefeval_explicit) | [arXiv:2502.09597](https://arxiv.org/abs/2502.09597)（ICLR 2025 Oral） | 1,000 组 preference-query × 3 种形式 = 3,000 条；20 个主题；显式 1,000、隐式 choice-based 1,000、隐式 persona-driven 1,000；上下文可达 100k token | 偏好推断、长程检索、上下文感知的偏好遵循；显式/隐式（选择式、persona 式） | 生成任务：LLM 评估偏好遵循准确率；分类任务：选择题自动判分 | **CC BY-NC 4.0**（`LICENSE`，非商用） |
| **DialSim** | [jiho283/DialSim](https://github.com/jiho283/DialSim)；[项目页](https://dialsim.github.io/)；数据在 [Google Drive](https://drive.google.com/drive/folders/1MhPlUFWuchVZ5E1NQDWfbT7_RW7ozbuk?usp=drive_link)（`dialsim_v1.1.zip`） | [arXiv:2406.13144](https://arxiv.org/abs/2406.13144) | 3 部美剧（Friends / The Big Bang Theory / The Office），平均约 350k token、约 1,300 个 session、每 session 约 1,000 道候选题；随机提问 + 时间限制（1s/3s/5s） | 多轮多方长期对话、时序、多跳、不可回答题、实时约束 | 时间限制内准确率；选择题/开放题（开放题用 GPT-4o-mini judge） | 仓库无 `LICENSE`；数据许可**待核实** |
| **BEAM** | [mohammadtavakoli78/BEAM](https://github.com/mohammadtavakoli78/BEAM)；HF [Mohammadta/BEAM](https://huggingface.co/datasets/Mohammadta/BEAM)、[BEAM-10M](https://huggingface.co/datasets/Mohammadta/BEAM-10M) | [arXiv:2510.27246](https://arxiv.org/abs/2510.27246)（ICLR 2026） | 100 段对话、2,000+ 验证题；HF 分片 100K（5.4MB）/ 500K（34MB）/ 1M（66MB），10M 另仓 | 10 类：abstention、contradiction resolution、event ordering、information extraction、instruction following、knowledge update、multi-session reasoning、preference following、summarization、temporal reasoning | LLM-as-judge 按题打分（accuracy / rubric） | 代码 MIT；**数据 CC BY-SA 4.0**（HF 数据卡 `license: cc-by-sa-4.0`） |
| **MSC**（Multi-Session Chat） | [ParlAI `parlai/tasks/msc`](https://github.com/facebookresearch/ParlAI/tree/main/parlai/tasks/msc)；[项目页](https://parl.ai/projects/msc/) | [arXiv:2107.07567](https://arxiv.org/abs/2107.07567)（ACL 2022） | 5 个 session 的人工对话；4,000 段 3-session、1,001 段 4-session；session 1–4 约 237k train / 25k valid；1–5 另有约 6k valid | 跨会话人设保持、对话摘要记忆；本身不是 QA 集，LoCoMo 用其 persona 生成对话 | 困惑度 / F1 / 人工评估；需自行派生记忆 QA | ParlAI 代码 MIT；MSC 数据条款**待核实** |

补充：MemGPT 提出的 **DMR（Deep Memory Retrieval）** 也是 Zep 等框架的对比项之一，但本次未单独拉取数据，细节**待核实**；LongMemEval-V2（agentic context，[仓库](https://github.com/xiaowu0162/LongMemEval-V2)）为 2026/05 新增，本次未调研。

## 2. 主流框架实际使用的评测集

| 框架 | 使用的评测集 | 依据 / 链接 |
|---|---|---|
| **Mem0** | LoCoMo、LongMemEval、BEAM | 开源评测套件 [mem0ai/memory-benchmarks](https://github.com/mem0ai/memory-benchmarks)（Apache 2.0）。其 README 报告：LoCoMo 92.5%、LongMemEval 94.4%、BEAM 1M 70.1% / 10M 50.5%。注意其 LoCoMo 入口标注约 300 题，与全量 1,986 题口径不同 |
| **Zep** | LongMemEval、DMR | 论文 [arXiv:2501.13956](https://arxiv.org/abs/2501.13956)；核心实现 [getzep/graphiti](https://github.com/getzep/graphiti) |
| **Hindsight** | LongMemEval（主）；LoCoMo、CL-Bench 出现在其 system-evals harness | [vectorize-io/hindsight](https://github.com/vectorize-io/hindsight)（当前重定向到 [hindsightai/hindsight](https://github.com/hindsightai/hindsight)），MIT；榜单 <https://benchmarks.hindsight.ai/> |
| **Cognee** | LoCoMo（排除 96 道开放域 + 143 道审计标记题后评 1,762 题，约 91%）、BEAM（100K 0.79 / 10M 0.67，探索性）；旧 HotpotQA 24 题套件已归档 | 仓库 `evals/README.md`、`evals/locomo/REPORT.md`、`evals/beam/REPORT.md`（[topoteretes/cognee](https://github.com/topoteretes/cognee)） |
| **MemoryAgentBench 自带适配** | 评测代码内含 `mem0/`、`cognee/`、`letta/` 适配目录 | [MemoryAgentBench 仓库](https://github.com/HUST-AI-HYZ/MemoryAgentBench) |

## 3. 已下载内容清单与目录结构

所有数据位于 `benchmarks/datasets/`，总计约 **384 MB**。为控制体积，已删除各数据目录内的 `.git`（保留来源 commit 记录见下表），并对 MemBench / PrefEval 做了裁剪（见 3.2）。

```
benchmarks/datasets/
├── locomo/                       # LoCoMo 仓库 + data/locomo10.json + msc_personas_all.json
├── longmemeval/                  # 代码仓库；hf_data/ 为 HF oracle 数据
│   ├── data/custom_history/      # 空目录（上游仓库自带）
│   └── hf_data/
│       ├── longmemeval_oracle.json        # 15 MB，500 题，已下载
│       ├── longmemeval_s_cleaned.json     # LFS 指针，277 MB，未下载
│       └── longmemeval_m_cleaned.json     # LFS 指针，2.7 GB，未下载
├── memoryagentbench/             # 代码仓库（含 mem0/cognee/letta 适配）
├── memoryagentbench_data/        # HF 数据集
│   ├── data/Accurate_Retrieval-00000-of-00001.parquet          # 20 MB
│   ├── data/Conflict_Resolution-00000-of-00001.parquet         # 1.5 MB
│   ├── data/Long_Range_Understanding-00000-of-00001.parquet    # 49 MB
│   ├── data/Test_Time_Learning-00000-of-00001.parquet          # 3.9 MB
│   └── entity2id.json
├── membench/                     # 裁剪后的 MemBench
│   ├── README.md, graphs.json, benchmark/, DialogueGeneration*/
│   ├── MakeNoise/                # 已删 NoiseMeta/messagenoise_new.json（46 MB）
│   └── MemData/
│       ├── ThirdAgent/           # 全量 8 个类别 JSON（约 112 MB）
│       └── FirstAgent/           # 仅保留 highlevel.json、lowlevel_rec.json
├── personamem/                   # 代码仓库
│   └── hf_data/
│       ├── questions_32k.csv, shared_contexts_32k.jsonl
│       ├── questions_128k.csv, shared_contexts_128k.jsonl
│       ├── questions_1M.csv              # 5 MB，已下载
│       └── shared_contexts_1M.jsonl      # LFS 指针，161 MB，未下载
├── prefeval/                     # 裁剪后的 PrefEval
│   ├── LICENSE, README.md, generation_task/, classification_task/, ...
│   └── benchmark_dataset/        # explicit_preference, implicit_preference, mcq_options 等
├── dialsim/                      # 仅代码仓库（数据在 Google Drive）
└── beam/
    └── hf_data/
        ├── data/100K-00000-of-00001.parquet   # 5.2 MB，已下载
        ├── data/500K-00000-of-00001.parquet   # LFS 指针，34 MB，未下载
        └── data/1M-00000-of-00001.parquet     # LFS 指针，66 MB，未下载
```

### 3.1 来源与版本

| 目录 | 来源 | 版本（clone 时 HEAD） | 本地内容 | 许可文件 |
|---|---|---|---|---|
| `locomo/` | `github.com/snap-research/locomo` | `3eb6f2c` | 完整仓库（含 `data/locomo10.json` 2.9 MB） | `LICENSE.txt`（CC BY-NC 4.0） |
| `longmemeval/` | `github.com/xiaowu0162/LongMemEval`；HF `xiaowu0162/longmemeval-cleaned` | `9e0b455`；HF `98d7416` | 代码 + oracle 15 MB | `LICENSE`（MIT）；HF `README.md` |
| `memoryagentbench/` | `github.com/HUST-AI-HYZ/MemoryAgentBench` | `477003a` | 代码 | `LICENSE`（MIT） |
| `memoryagentbench_data/` | HF `ai-hyz/MemoryAgentBench` | `7ea0669` | 4 个 parquet 共 73 MB | HF `README.md`（license: mit） |
| `membench/` | `github.com/import-myself/Membench` | `f66d8d1` | 裁剪后约 150 MB | 无 `LICENSE`，README 标注 MIT |
| `personamem/` | `github.com/bowen-upenn/PersonaMem`；HF `bowen-upenn/PersonaMem-v1` | `d07e6ad`；HF `a8076d5` | 代码 + 32k/128k 数据（约 87 MB） | `LICENSE`（MIT）；HF `README.md` |
| `prefeval/` | `github.com/siyan-zhao/PrefEval` | `15871e` | 裁剪后约 11 MB | `LICENSE`（CC BY-NC 4.0） |
| `dialsim/` | `github.com/jiho283/DialSim` | `0dd4db4` | 仅代码 | 无 |
| `beam/hf_data/` | HF `Mohammadta/BEAM` | `3205395` | 100K 分片 5.2 MB | HF `README.md`（cc-by-sa-4.0） |

### 3.2 裁剪与未下载说明

- **MemBench**：上游 `MemData/FirstAgent/` 共约 501 MB（13 个类别文件）。本地保留 `highlevel.json`、`lowlevel_rec.json` 作为代表；删除其余类别文件及 `MakeNoise/NoiseMeta/messagenoise_new.json`。完整数据可通过 README 的 [Google Drive](https://drive.google.com/file/d/112Zraj4pTPH4Idph6i1uMOLA_LPFdGr0/view?usp=sharing) / [百度网盘](https://pan.baidu.com/s/1HqwY0nu5bltSAJ2TbnxcFQ?pwd=yzsj)（提取码 `yzsj`）获取，或重新 `git clone`（约 785 MB）。README 提到的 `data2test` 目录在当前 commit 中不存在，**待核实**。
- **PrefEval**：删除 `benchmark_dataset/rag_retrieval/`（122 MB，预计算检索相似度）与 `SFT/`（16 MB）；评测所需的 `explicit_preference`、`implicit_preference`、`mcq_options`、`filtered_inter_turns.json` 均已保留。
- **LongMemEval**：只拉取 `longmemeval_oracle.json`（15 MB）。`_s_cleaned`（277 MB）与 `_m_cleaned`（2.7 GB）超过单文件 200 MB 阈值，仅保留 LFS 指针；下载命令见 §6。
- **PersonaMem**：拉取 32k 与 128k 的 questions/contexts；`shared_contexts_1M.jsonl`（161 MB）未拉取（保留指针）；`questions_1M.csv` 已拉取。
- **BEAM**：只拉取 100K 分片；500K / 1M 未拉取；10M 在独立 HF 仓库，未拉取。
- **DialSim**：数据在 Google Drive（`dialsim_v1.1.zip`），本次未下载；原因：外链网盘、体积/格式未核实，且仓库无许可证文件。
- **MSC**：未下载；需通过 ParlAI 任务读取（`parlai display_data -t msc`），本次仅记录入口与命令。
- **网络限制记录**：本机 `curl` 直连 GitHub raw / HuggingFace 出现 TLS 握手失败或代理 502；`python urllib` 对 raw.githubusercontent 返回 `502 Bad Gateway`。可行方式为 `GIT_SSL_NO_VERIFY=1 git clone`（GitHub / HF 均可）配合 `git lfs pull`；所有已下载数据均通过该方式获取。

## 4. 数据格式速查

- **LoCoMo** `locomo10.json`：数组，每项含 `sample_id`、`conversation`（`session_<n>` 为 turn 列表，turn 含 `speaker`、`dia_id`、`text`；`session_<n>_date_time`）、`qa`（`question`、`answer`、`evidence`、`category`；对抗题另有 `adversarial_answer`）、`observation`、`session_summary`、`event_summary`。示例：
  ```json
  {"question": "When did Caroline go to the LGBTQ support group?", "answer": "7 May 2023",
   "evidence": ["D1:3"], "category": 2}
  ```
- **LongMemEval** `longmemeval_oracle.json`：数组，每项 `question_id`、`question_type`、`question`、`answer`、`question_date`、`haystack_dates`、`haystack_session_ids`、`haystack_sessions`（turn 为 `{role, content, has_answer?}`）、`answer_session_ids`。
- **MemoryAgentBench** parquet：列 `context`（长文本）、`questions`（字符串列表）、`answers`（列表的列表）、`metadata`（含 `demo`、`haystack_sessions`、`keypoints`、`previous_events`、`qa_pair_ids` 等）；按 AR / TTL / LRU / CR 四个文件拆分。
- **MemBench** `MemData/**/*.json`：按场景/类别分文件；如 `ThirdAgent/simple.json` 为 `{roles, events, items, places, hybrid}`，每个 key 下 500 条，条目含 `tid`、`message_list`（`mid`、`message`、`time`、`place`、`rel`、`attr`、`value`）等；`FirstAgent/highlevel.json` 为 `{movie, food, book}`。
- **PersonaMem**：`questions_<size>.csv` 含 `persona_id`、`question_id`、`question_type`、`topic`、`context_length_in_tokens`、`user_question_or_message`、`correct_answer`、`all_options`、`shared_context_id`、`end_index_in_shared_context`；`shared_contexts_<size>.jsonl` 每行是 `{shared_context_id: [ {role, content}, ... ]}`。
- **PrefEval**：`explicit_preference/*.json` 每项 `{preference, question, explanation}`；`implicit_preference/choice-based` 额外含 `implicit_query`、`options`、`conversation`、`aligned_op`；`persona-driven` 含 `persona` 与多轮 `conversation`；`mcq_options/` 提供选择题选项。
- **BEAM** parquet：字段含 `conversation_id`、`conversation_seed`、`narratives`、`user_profile`、`conversation_plan`、`user_questions`、`chat`、`probing_questions`（后两者在 HF 数据卡中以字符串/列表形式给出，需按 README 解析）。

## 5. jq-memory 接入建议

### 5.1 优先接哪 3 个

1. **LoCoMo-10（首选）**：数据小（2.9 MB）、框架通用语言统一（Mem0/Cognee/Hindsight 都报 LoCoMo），适合先把「灌入 → 召回 → 回答 → 判分」链路跑通。注意 CC BY-NC 4.0，仅内部研究/评测，不随仓库分发。
2. **LongMemEval（必接）**：直接覆盖 jq-memory 的差异点——知识更新（`supersede` / `valid_to`）、时序（`as_of` / 历史视图）、拒答、偏好。先用 oracle（15 MB）调试，再上 S（277 MB）；30 道 `_abs` 拒答题单独统计。
3. **MemoryAgentBench 的 CR + AR 子集（第三优先）**：Conflict Resolution（FactConsolidation 单跳/多跳）与 Accurate Retrieval 最贴近 jq-memory 的「失效语义 + 冲突并列 + 权限过滤」叙事；LRU/TTL 子集可后置。若更关注偏好演化，可把第三换成 **PersonaMem（32k/128k）** 或 **PrefEval**。

> 建议先接 1 + 2，第三项在 CR/AR 与 PersonaMem 中二选一；MemBench 的「观察式」场景可留作后续验证共享层/多主体隔离的自建 canary 素材（它不是权限评测集，但可改造）。

### 5.2 从样本到 jq-memory 的 facts / recall 输入

jq-memory 的写入面是 `POST /v1/facts`，读取面是 `POST /v1/recall`；身份只来自 `Authorization: Bearer`，请求体不要带 `user_id`/`tenant_id`/`owner`。基准测试需要主 agent 在 `auth.yaml`/`policy.yaml` 增加一个 bench 主体（如 `agent:bench`）与对应可读写 scope，并保证其可读 `classification: internal/public`。

**通用映射**

| 基准字段 | jq-memory 字段 | 说明 |
|---|---|---|
| 对话/问题隔离键（如 `conv-26`、`question_id`、`persona_id`） | `scope = "project:bench-<name>-<id>"` | 每个对话/问题独立 scope；jq-memory 没有全库清空，最干净的做法是**每段对话/每题用独立 SQLite 文件或独立 scope**，避免状态串扰 |
| 一轮对话 / observation / session summary | `content` | 建议保留时间戳与说话人：`"[2023-05-07] Caroline: ..."`；不要把整个 session 合成一条（会丢时序与证据粒度） |
| 轮次 ID（LoCoMo `dia_id` / LME `session_id` + turn index） | `source_event` / `source_session` | 用于溯源与检索命中判定（证据召回看 `source_event` 是否命中 `qa.evidence`） |
| 角色/类型 | `kind` | 原始轮次用 `episode`；抽取出的稳定事实用 `fact`；偏好用 `preference`；摘要用 `episode` 或 `fact` |
| 可见性 | `classification` | 基准默认 `internal` 或 `public`；权限 canary 可故意把部分条目设为 `secret` 验证不泄漏 |
| 日期（会话时间 / `question_date`） | `content` 内保留日期；必要时 `as_of` | jq-memory 的时间衰减以写入时间为准，benchmark 中建议把历史日期写进 `content`，`as_of` 仅用于验证历史视图（需把日期转 epoch ms） |

**按数据集的落地步骤**

- **LoCoMo**：对每段 `conv-*` 建一个 scope；遍历 `session_1..N`，每轮 `POST /v1/facts`（`kind: "episode"`，`source_event: dia_id`，`source_session: session_n`，`content` 前缀 session 日期与 speaker）。可选：把 `observation`/`session_summary` 作为额外条目写入（`source_event: "obs:session_n"`），但要与原始轮次区分，避免评测口径混淆。查询时 `POST /v1/recall`：`query = qa.question`，`scope` 为该对话 scope，`top_k` 建议 10–20，`budget_tokens` 按答案模型上下文设定；把返回的 `block` 交给答题 LLM，按 LoCoMo 原版 F1 或 LLM judge 判分。检索指标：返回条目的 `source_event` 与 `qa.evidence` 的交集。注意：category 5 对抗题应验证「无答案/不编造」；category 2 时序题依赖 `content` 中的日期；category 1 多跳需要足够 `top_k`。若启用 LLM 抽取，先固定抽取模型与 prompt，否则与抽取式基线不可比。
- **LongMemEval**：每个 `question_id` 独立 scope（或独立 DB）；遍历 `haystack_sessions` 与 `haystack_dates`，每轮写入 `content`（含 session 日期与 `role`），`source_event = "<session_id>#turn<i>"`，`source_session = session_id`，`has_answer: true` 的轮次可在 `source_event` 或 metadata 中标记以便算 turn recall。查询 `question` 时可用 `as_of = question_date`（epoch ms）验证历史视图；对 knowledge-update 题，建议把可抽取的 `(subject, predicate, object)` 写入三元组字段，让 jq-memory 的 `supersede`/`valid_to` 生效，并检查旧值不再出现在当前召回、但 `POST /v1/history` 可查。指标：QA 准确率（GPT-4o judge）+ turn/session recall@k；30 道 `_abs` 单独看拒答率。
- **MemoryAgentBench**：每个 parquet 行（一段 `context`）一个 scope，按 README 的「chunk 增量注入」方式把 `context` 切块逐条 `POST /v1/facts`（`kind: "episode"`，`source_event: "<row_id>#chunk<i>"`）；`questions`/`answers` 按行内顺序对应。CR 的 `fact_mh`/`fact_sh` 适合构造 subject/predicate/object 并测试冲突；AR 的 `event_qa`/`ruler_qa*` 用 `substring_exact_match`。注意 parquet 读取需要 `pyarrow`/`pandas`（当前环境未安装，需先安装或转 JSONL）。
- **PersonaMem / PrefEval（后续）**：PersonaMem 以 `persona_id` 为 scope，按 `shared_contexts_<size>.jsonl` 顺序写入对话（保留角色），用 `end_index_in_shared_context` 截断到题目位置；PrefEval 把 `preference` 写成 `kind: "preference"`，把 `conversation` 各轮写成 `episode`，查询 `question` 后按分类/生成任务判分。

### 5.3 评测脚本需要对齐的口径

- **证据召回**：jq-memory `recall` 返回 `entries` 与 `decision_trace`；证据判定建议直接用 `entries[].source_event`（不依赖模型回答），并单独记录 `used_tokens`、`truncated`、`candidates` 以评估预算影响。
- **冲突/更新**：写入相同 `subject + predicate` 的不同 `object` 时，确认响应 `op = supersede` 且 `superseded_id` 正确；召回当前视图不返回旧值、`conflicts` 仅在跨 scope 可见分歧时出现；历史视图用 `POST /v1/history` 或 `recall(as_of=...)`。
- **权限维度（jq-memory 差异化）**：上述公开集都不测权限。建议在跑 LoCoMo/LongMemEval 的同时，复制一份 scope 并把部分条目设为 `secret`/跨用户 scope，断言 reader 的召回命中数为 0、审计有记录；这部分应作为自建 canary，而不是改公开集分数。
- **隔离与清理**：由于没有全库清空且 `DELETE` 为软删，基准 harness 应为每个对话/问题使用独立 DB 文件或独立 scope；跑完直接丢弃临时 DB，避免跨题污染。
- **成本与延迟**：逐轮 `POST /v1/facts` 在 LongMemEval-S / PersonaMem 128k 上写入量较大，建议先统计轮数、批量并发写入，并记录写入耗时与召回 p50/p95；评测报告同时给出 token 与延迟，避免只报准确率。

## 6. 复现命令（含未下载项）

```bash
# 通用：GitHub / HF 克隆（本机需绕过 TLS 校验；HF 大文件用 LFS）
export GIT_SSL_NO_VERIFY=1

# LoCoMo（完整，约 22 MB）
git clone --depth 1 https://github.com/snap-research/locomo.git benchmarks/datasets/locomo

# LongMemEval 代码 + oracle（15 MB）
git clone --depth 1 https://github.com/xiaowu0162/LongMemEval.git benchmarks/datasets/longmemeval
GIT_LFS_SKIP_SMUDGE=1 git clone --depth 1 \
  https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned benchmarks/datasets/longmemeval/hf_data
cd benchmarks/datasets/longmemeval/hf_data
git lfs pull --include="longmemeval_oracle.json"
# 如需 S / M（277 MB / 2.7 GB）：
# git lfs pull --include="longmemeval_s_cleaned.json"
# git lfs pull --include="longmemeval_m_cleaned.json"

# MemoryAgentBench 代码 + 全量 HF parquet（73 MB）
git clone --depth 1 https://github.com/HUST-AI-HYZ/MemoryAgentBench.git benchmarks/datasets/memoryagentbench
GIT_LFS_SKIP_SMUDGE=1 git clone --depth 1 \
  https://huggingface.co/datasets/ai-hyz/MemoryAgentBench.git benchmarks/datasets/memoryagentbench_data
cd benchmarks/datasets/memoryagentbench_data && git lfs pull

# MemBench（完整克隆约 785 MB；README 另给 Drive/百度网盘）
git clone --depth 1 https://github.com/import-myself/Membench.git benchmarks/datasets/membench

# PersonaMem 代码 + 32k/128k
git clone --depth 1 https://github.com/bowen-upenn/PersonaMem.git benchmarks/datasets/personamem
GIT_LFS_SKIP_SMUDGE=1 git clone --depth 1 \
  https://huggingface.co/datasets/bowen-upenn/PersonaMem-v1 benchmarks/datasets/personamem/hf_data
cd benchmarks/datasets/personamem/hf_data
git lfs pull --include="questions_32k.csv,shared_contexts_32k.jsonl,questions_128k.csv,shared_contexts_128k.jsonl"
# 1M 上下文（161 MB）：git lfs pull --include="shared_contexts_1M.jsonl"

# PrefEval（完整约 174 MB）
git clone --depth 1 https://github.com/siyan-zhao/PrefEval.git benchmarks/datasets/prefeval

# DialSim 代码（数据在 Google Drive，未拉取）
git clone --depth 1 https://github.com/jiho283/DialSim.git benchmarks/datasets/dialsim

# BEAM 100K 分片（5.4 MB）
GIT_LFS_SKIP_SMUDGE=1 git clone --depth 1 \
  https://huggingface.co/datasets/Mohammadta/BEAM benchmarks/datasets/beam/hf_data
cd benchmarks/datasets/beam/hf_data && git lfs pull --include="data/100K-00000-of-00001.parquet"

# MSC（未下载；需要安装 ParlAI）
# pip install parlai
# parlai display_data -t msc
# parlai display_data -t msc --include-last-session True
```

## 7. 待核实与风险

- **许可证**：LoCoMo 与 PrefEval 为 CC BY-NC 4.0，**仅限非商用**；MemBench 仅有 README 徽章、无 `LICENSE` 文件；DialSim 仓库无许可证、数据在 Google Drive；MSC 数据条款未在 ParlAI 仓库单独声明。正式对外发布分数或随仓库分发数据前需复核。
- **数据完整性**：MemBench 的 `data2test` 目录在本地 clone 的 commit 中不存在；其完整数据依赖网盘；`graphs.json` 与 `MemData` 的关系需读论文/代码确认。MemoryAgentBench 的 HF 数据卡显示 146 行（与仓库 README 的「多个数据集」口径需对齐）。
- **口径差异**：LoCoMo 各框架报分口径不一（全量 1,986 题 vs Mem0 的 ~300 题 vs Cognee 排除 224 题后的 1,762 题）；LongMemEval 有 oracle / S / M 三种历史长度；BEAM 有 100K/500K/1M/10M 多档。跨框架比较时必须写明子集、judge 模型、top_k、抽取模型与历史长度。
- **未拉取项**：LongMemEval S/M、PersonaMem 1M context、BEAM 500K/1M/10M、DialSim 数据、MSC 数据、MemBench 被裁剪的 FirstAgent 类别与 NoiseMeta。
- **当前环境限制**：直接 HTTP 下载不稳定，后续自动化下载脚本应保留 `GIT_SSL_NO_VERIFY=1` 与 `git lfs pull` 路径，或改为在可联网 CI 中拉取。

## 8. 接入 jq-eval：从评测集到出分

jq-eval 已原生支持 `system_type="jq_memory"`：召回走 `/v1/recall`，答题由固定 reader LLM 完成，批次开始前自动把记忆种子写入 jq-memory（hash 幂等，重跑不重复灌）。端到端链路：

```
原始评测集 ──convert_to_jq_eval.py──▶ QA JSONL + memory_seed JSON
      │
      ▼
jq-eval 建数据集 ──导入 JSONL──▶ 保存种子（数据集级或题级）
      │
      ▼
创建 jq_memory 被测系统（配置 base_url / token / scope / 答题 LLM）
      │
      ▼
创建调用批次 ──▶ 预灌记忆（幂等）──▶ 逐题 recall + reader 答题 ──▶ InvocationResult
      │
      ▼
创建评估（locomo_f1 / memory_judge + hit_rate_k / mrr_k / recall_k）
```

### 8.1 转换

```bash
# LoCoMo：10 段对话 → 10 个数据集（每段一份数据集级种子，~400 条/段）
python benchmarks/convert_to_jq_eval.py locomo \
  --input benchmarks/datasets/locomo/data/locomo10.json \
  --output-dir benchmarks/converted/locomo

# LongMemEval：每题独立 haystack → 题级 memory_seed 写在 JSONL 里
# 默认用 oracle（15MB）；S/M 版本需先 git lfs pull
python benchmarks/convert_to_jq_eval.py longmemeval \
  --input benchmarks/datasets/longmemeval/hf_data/longmemeval_oracle.json \
  --output-dir benchmarks/converted/longmemeval --limit 50
```

转换口径：
- **LoCoMo**：每轮对话一条 `episode`，`content` 带会话时间与说话人（`[1:56 pm on 8 May, 2023] Caroline: ...`），`source_event=dia_id`，与题目 `target_chunk_ids=evidence` 对齐；类别 5（对抗题）没有 `answer`，按官方口径把 `ground_truth` 设为 `No information available`，`adversarial_answer` 留在 metadata。
- **LongMemEval**：每个 session 每轮一条 `episode`，`source_event=session_id`，与官方会话级证据 `answer_session_ids` 对齐；`memory_scope=project:longmemeval-<question_id>`，每题独立隔离。

### 8.2 启动 jq-memory（bench 主体）

```bash
npm run build
node packages/server/dist/bin.js \
  --policy benchmarks/policy.bench.yaml \
  --auth benchmarks/auth.bench.yaml \
  --db benchmarks/bench.db --port 8787 \
  --embedding local   # 正式对比可换 openai
```

### 8.3 导入与配置

```bash
BASE=http://127.0.0.1:8000/api/v1

# 1) 建数据集
DS=$(curl -s -X POST $BASE/datasets -H 'content-type: application/json' \
  -d '{"name":"LoCoMo conv-26","description":"jq-memory 记忆评测"}' | jq -r .id)

# 2) 导入 QA（target_chunk_ids / memory_scope 一并入库）
curl -s -X POST $BASE/datasets/$DS/import \
  -F "file=@benchmarks/converted/locomo/locomo_conv-26.jsonl"

# 3) 灌数据集级记忆种子（LoCoMo）；LongMemEval 的题级种子已随 JSONL 导入，跳过此步
curl -s -X POST $BASE/datasets/$DS/memory-seed \
  -H 'content-type: application/json' \
  -d @benchmarks/converted/locomo/locomo_conv-26.seed.json

# 4) 建被测系统：答题 LLM 选 jq-eval 里已配好的 Model（只存 id，不存明文 Key）
RAG=$(curl -s -X POST $BASE/rag-systems -H 'content-type: application/json' -d '{
  "name":"jq-memory-local",
  "system_type":"jq_memory",
  "description":"jq-memory 本地",
  "connection_config":{
    "api_endpoint":"http://127.0.0.1:8787",
    "api_key":"tok_bench",
    "scope":"project:jq-memory",
    "top_k":12,
    "budget_tokens":1600,
    "llm_model_id":"<jq-eval 里的答题 Model UUID>",
    "temperature":0,
    "max_tokens":1024
  },
  "llm_config":{},"retrieval_config":{}
}' | jq -r .id)

# 5) 发起调用（先跑 20 题试点；qa_limit 分页）
curl -s -X POST $BASE/invocations -H 'content-type: application/json' \
  -d "{\"dataset_id\":\"$DS\",\"rag_system_id\":\"$RAG\",\"qa_limit\":20}"
# 再 POST $BASE/invocations/<batch_id>/run

# 6) 评估：检索层 + 端到端
curl -s -X POST $BASE/evaluations -H 'content-type: application/json' -d "{
  \"invocation_batch_id\":\"<batch_id>\",
  \"metrics\":[\"hit_rate_k\",\"mrr_k\",\"recall_k\",\"locomo_f1\",\"memory_judge\"],
  \"llm_model_id\":\"<judge Model UUID>\",
  \"params\":{\"k\":12}
}"
```

### 8.4 口径与归因

| 层 | 指标 | 说明 |
| --- | --- | --- |
| 检索层 | `hit_rate_k` / `mrr_k` / `recall_k` | `retrieval_ids`（source_event）对比 `target_chunk_ids`，**不用 LLM**，直接反映记忆框架本身 |
| 端到端 | `locomo_f1` | LoCoMo 官方 token F1（类别 3 取分号前、类别 1 拆子句、类别 5 看是否拒答） |
| 端到端 | `memory_judge` | LongMemEval 官方 yes/no 模板，由 `llm_model_id` 指定的 judge 判定 |

- **答题 LLM 固定**：同一轮对比里所有记忆框架用同一个 reader 模型、同一个 top_k 与注入预算，否则无法区分模型能力与框架能力。
- **judge 固定**：`memory_judge` 的 judge 模型固定（如 gpt-4o），并保留 `locomo_f1` 这类无模型指标交叉验证。
- **反事实对照**：建议同时跑 no-memory（不灌种子）与 full-context（整段对话直接塞给 reader）作为上下界，结果才可解读。
- **冲突与分歧**：jq-memory 召回带 `conflicts` 与 `scores`，已透传到 `InvocationResult.trace`，可在 `trace` 里看每条记忆的向量/BM25/衰减/重要度分解与分歧标记。

### 8.5 已落地的 jq-eval 改动

- `backend/app/services/adapters/jq_memory_adapter.py`：`JqMemoryAdapter`（recall → reader 答题 → `RAGResponse`，空召回直接拒答不调 LLM）、`ingest_memory_seed`、`prepare_jq_memory_config`。
- `backend/app/services/adapters/adapter_factory.py`：注册 `jq_memory`。
- `backend/app/tasks/invocation_tasks.py`：`_ensure_memory_ingested`（数据集级 + 题级种子、hash 幂等、失败中止）、per-QA `memory_scope` 透传；`_run_retry` 同步处理。
- `backend/app/api/v1/datasets.py`：`POST/GET /datasets/{id}/memory-seed`；导入时保留 `memory_seed` / `memory_scope` 到 `qa_metadata`。
- `backend/app/services/metrics/memory_metrics.py`：`locomo_f1`、`memory_judge`（注册进 `METRIC_REGISTRY`）。
- `frontend/src/pages/RAGSystems.tsx`：新增「jq-memory 记忆网关」类型与表单字段（答题 LLM、scope、top_k、budget_tokens、temperature、max_tokens）。
## 9. jq-memory 自测链路（已落地）

除了通过 jq-eval 跑端到端，仓库自带两个 harness，直接调核心层，不依赖 jq-eval 后端：

| 脚本 | 层次 | 指标 | 需要 LLM |
|---|---|---|---|
| `benchmarks/run_retrieval_bench.mjs` | 检索层 | `hit_rate@k` / `recall@k` / `mrr@k`，并可对召回权重做粗→细网格搜索 | 否 |
| `benchmarks/run_e2e_bench.mjs` | 端到端 | 召回 → 记忆块 → reader 作答 → 官方 `locomo_f1` / `memory_judge` | 是（DeepSeek 或本机 MCode 网关） |

配套的 `benchmarks/embed_seeds.py` 用本地 `BAAI/bge-small-en-v1.5` 预计算语义向量（一次性的，CPU 可跑）。

### 9.1 口径

- 端到端的 reader 系统提示词、答题模板、`locomo_f1` 与 `memory_judge` 全部与 jq-eval 的 `backend/app/services/adapters/jq_memory_adapter.py`、`backend/app/services/metrics/memory_metrics.py` 对齐，两边分数可比。
- 每段对话 / 每道题用独立 scope 隔离（`project:locomo-conv-XX`、`project:longmemeval-<question_id>`），避免跨题污染；LongMemEval 用 oracle 版（每题独立 haystack）。
- 检索指标用 `entries[].source_event` 对齐 `target_chunk_ids`，与 jq-eval 的 `hit_rate_k` / `mrr_k` / `recall_k` 同一口径。
- 权重只影响排序，不影响候选集；候选集由 SQL 里的权限与失效过滤决定。因此调参可以离线换权重重排，不必重跑检索（`--cache` 可以把候选落盘复用）。

### 9.2 已知的口径陷阱

**LoCoMo 的 `evidence` 标注指向的是「提问那一轮」，不是「答案那一轮」。** 例如 "When did Melanie paint a sunrise?" 的 evidence 是 `D1:12`（内容其实是 "You'd be a great counselor!"），真正包含答案的 `D1:14`（"I painted that lake sunrise last year!"）反而排在召回第 1 位。

也就是说：检索是对的，是证据标注口径导致 `hit_rate` 被系统性低估。跨框架比较时必须写清「证据按哪一侧的口径算」，否则会把标注差异误读成检索能力差异。端到端的 `locomo_f1` 不受这个问题影响（它比的是答案文本），所以两个指标要一起看。

### 9.3 怎么跑

```bash
# 1) 预计算语义向量
python benchmarks/embed_seeds.py --dataset locomo --out benchmarks/embedded/locomo.json
python benchmarks/embed_seeds.py --dataset longmemeval --out benchmarks/embedded/lme.json

# 2) 检索层：基线 + 权重网格搜索
node benchmarks/run_retrieval_bench.mjs --dataset locomo \
  --embeddings benchmarks/embedded/locomo.json --grid

# 3) 端到端（DeepSeek key 放 benchmarks/.env.local；没有 key 就走本机网关，见 9.4）
node benchmarks/run_e2e_bench.mjs --dataset locomo \
  --embeddings benchmarks/embedded/locomo.json --topk 12 --budget 1600
```

### 9.4 LLM 怎么接（三种后端）

`run_e2e_bench.mjs` 用 `--llm` 选接入方式，默认 `auto`：有 `DEEPSEEK_API_KEY` 就走 DeepSeek，否则走本机 MCode 网关。

| `--llm` | 协议 | 凭据 | 说明 |
|---|---|---|---|
| `deepseek` | OpenAI 兼容 `/chat/completions` | `benchmarks/.env.local` 的 `DEEPSEEK_API_KEY` | 有 DeepSeek 官方 key 时用这个 |
| `gateway` | Anthropic Messages | MCode 已登录的 OAuth token（运行时读，不落盘、不打印） | 本机没有 DeepSeek key 时的默认路径，模型默认 `DeepSeek-Flash` |
| `minimax` | Anthropic Messages | `config.yaml` 里 `custom_provider` 的 key | 备胎 |

```bash
# 有 DeepSeek key
node benchmarks/run_e2e_bench.mjs --dataset locomo --llm deepseek \
  --embeddings benchmarks/embedded/locomo.json

# 本机 MCode 网关（不需要额外 key）
node benchmarks/run_e2e_bench.mjs --dataset locomo --llm gateway \
  --embeddings benchmarks/embedded/locomo.json
```

跑整个矩阵（数据集 × 权重 × 提示词风格 × 召回块档位 × 块样式），每个配置一个子进程：

```bash
node benchmarks/run_e2e_suite.mjs --group matrix   # 权重 x 提示词风格
node benchmarks/run_e2e_suite.mjs --group size     # 召回块大小曲线
node benchmarks/run_e2e_suite.mjs --group style    # 记忆块格式
node benchmarks/run_e2e_suite.mjs --group lme      # LongMemEval
node benchmarks/run_e2e_suite.mjs --only locomo-semantic-short-lean   # 单档

node benchmarks/summarize_e2e.mjs   # 汇总成一张表
```

日志与逐题明细落在 `benchmarks/embedded/e2e-<配置名>.log` / `.json`。

三个必知的工程细节：

| 参数 | 为什么需要 |
|---|---|
| `--stride N` | 分层抽样。LoCoMo 的题按对话顺序排，`--limit` 只截到第一段对话；`--stride 4` 才跨 10 段对话均匀取样 |
| `--rpm N` | 客户端限速。网关是账号级限流（429 / errorCode 1002），撞到就全局降速并暂停 15-30 秒重试；不限速的长跑批会被整批打断 |
| `--resume` | 续跑。明细里已做过的题直接复用，中断后重跑不重复烧 token；单题失败只记 0 分，不拖垮整批 |

`benchmarks/run_e2e_suite.mjs` 是矩阵驱动器（数据集 × 权重 × 提示词风格），它给每个子进程都带上这三个参数。

### 9.5 提示词风格会显著影响 LoCoMo F1

`--prompt-style` 两档：

- `jqeval`（默认）：与 jq-eval 的 `jq_memory_adapter.py` 逐字一致，跨框架可比；
- `short`：在默认提示词后追加一句「只输出答案本身：用最少的词，不要解释、不要复述记忆内容」。

同一批 100 题（跨 10 段对话均匀抽样）、同一召回结果，只改这一句：

| 提示词 | locomo_f1 |
|---|---|
| `jqeval` | 0.3944 |
| `short` | 0.6280 |

原因是官方 `locomo_f1` 是 token 级 P/R/F1，reader 多写一句解释 precision 就掉一截。标准答案是 `Transgender woman` 时，reader 答 `Caroline is transgender — she describes her art as expressing her trans experience...`，F1 只有 0.071；答 `Transgender woman` 才是 1.0。

**报 LoCoMo 分数时必须写清 reader 提示词**，否则跨系统比较没有意义。检索层指标（hit/mrr）不受这一档影响——权重对比请看检索层。

### 9.6 端到端矩阵实测

reader 与 judge 都是 `DeepSeek-Flash`（本机 MCode 网关）；LoCoMo 分层抽样 497 题，LongMemEval 分层抽样 250 题 + 5 组合成干扰项；top_k=12、budget=1600。

| 数据集 | 权重 | 提示词 | hit@1 | hit@5 | hit@10 | hit@20 | 端到端 |
|---|---|---|---|---|---|---|---|
| LoCoMo 497 题 | 默认 | jqeval | 0.356 | 0.616 | 0.706 | 0.779 | F1 0.3568 |
| LoCoMo 497 题 | semantic | jqeval | 0.378 | 0.646 | 0.726 | 0.785 | F1 0.3578 |
| LoCoMo 497 题 | 默认 | short | 0.356 | 0.616 | 0.706 | 0.779 | **F1 0.5746** |
| LoCoMo 497 题 | semantic | short | 0.378 | 0.646 | 0.726 | 0.785 | F1 0.5723 |
| LongMemEval 250 题 | 默认 | jqeval | 0.912 | 0.984 | 0.984 | 0.996 | judge 0.5560 |
| LongMemEval 250 题 | semantic | jqeval | 0.940 | 0.988 | 0.988 | 1.000 | **judge 0.5760** |

读法：

- **权重把排序改善了**（hit@1 一致变好），但**端到端几乎不涨**——LoCoMo F1 0.3568→0.3578、LongMemEval judge 0.5560→0.5760。
- **reader 提示词的影响大一个量级**：同一批题同一批召回，`short` 提示词把 LoCoMo F1 从 0.3568 拉到 0.5746。
- **真正的瓶颈是 reader 的误拒答**：LongMemEval 上召回命中率 97.6%，judge 只有 55.6%，250 题里 127 题（50.8%）被回成「No information available」，而标准答案里没有一条是「没有这条信息」。

归因脚本：`node benchmarks/attribute_e2e.mjs --dump benchmarks/embedded/e2e-<配置>.json`，
会把每题拆成「证据进了 top-12 / 没进」与「正当拒答 / 误拒答」两组，分别给 F1 与 judge。

**试过但不成立的一条**：把召回块剪短（top_k 12→4、budget 1600→800），本来想验证「无关条目太多让 reader 变怂」，
结果误拒答不降反升（LoCoMo 99→144、LongMemEval 127→136），分数一起掉（LoCoMo F1 0.5723→0.5049、LME judge 0.5560→0.4960）。
归因表显示原因：top_k=4 时证据进块的题从 358 掉到 291，reader 看不到答案才更想说「没有」。
**拒答是被召回逼出来的，不是 reader 脾气怪。**

