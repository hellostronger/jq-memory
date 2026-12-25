# 与主流开源记忆框架的对比

> 这份对比是**源码级**的：每一行判断都来自读它们的代码与提示词原文，不是读 README 的宣传语。
> 证据清单（文件路径与 raw 链接）在 [§七](#七证据清单可复现)。
>
> 对本仓库自身的定位与链路设计，见 [design.md](design.md)；效果实测见 [recall-weights.md](recall-weights.md)。

## 目录

1. [为什么要比](#一为什么要比)
2. [对比对象与证据口径](#二对比对象与证据口径)
3. [六个框架逐个画像](#三六个框架逐个画像)
4. [横向对比总表](#四横向对比总表)
5. [jq-memory 的差异点与欠账](#五jq-memory-的差异点与欠账)
6. [我们从各家学了什么](#六我们从各家学了什么)
7. [证据清单（可复现）](#七证据清单可复现)
8. [未做源码级核实的项目](#八未做源码级核实的项目)
9. [同 harness 的 head-to-head：已实现的对照评测](#九同-harness-的-head-to-head已实现的对照评测)
10. [同 harness 的治理能力评测](#十同-harness-的治理能力评测)

---

## 一、为什么要比

README 里的定位是：**在记忆能力上打平甚至超越 Hindsight / Mem0 / Cognee 等开源记忆框架**，
并在它们普遍薄弱的权限与治理上建立差异。

这句话要有说服力，就得回答两个问题：

1. **它们到底怎么做的？**（不能凭印象）
2. **我们凭什么说自己不差？**

本文回答第一个问题，并给出第二个问题的**逐维度对照**；
第二个问题的**跑分证据**见 [§九](#九同-harness-的-head-to-head已实现的对照评测)——
那里给的是同一把尺子下的实测结果，同时也写清了它覆盖不到的部分（哪些框架没接、哪些口径没纳入）。

---

## 二、对比对象与证据口径

### 2.1 对象

| 框架 | 为什么选它 | 证据来源 |
|---|---|---|
| **mem0** | 使用面最广的独立记忆框架，抽取/更新/检索三件套齐全 | GitHub `main` 分支 raw 文件 |
| **Zep / Graphiti** | 双时态知识图谱的代表，事实失效做成一等公民 | GitHub `main` 分支 raw 文件 |
| **Hindsight** | 写入准入判据做得最细的一家 | GitHub `main` 分支 raw 文件 |
| **Letta / MemGPT** | 「让 agent 自己决定记什么」这条路线的代表 | 本地 vendor 副本 |
| **Cognee** | 知识图谱 + 本体约束路线 | 本地 vendor 副本 |
| **LangMem** | LangChain 的 agent 记忆路线，后台管理者 | GitHub `main` 分支 raw 文件 |

### 2.2 证据分级

本文里每条机制描述都标了级别：

| 级别 | 含义 |
|---|---|
| **A** | 逐行读过源码文件或提示词原文，必要时引用原文 |
| **B** | 读过关键函数 / 提示词片段，未通读整个文件 |
| **C** | 仅来自公开文档或 README，未做源码级核实 |

**全部 A 级，个别 B 级，没有靠印象写的条目。**
未能核实的部分写在 [§八](#八未做源码级核实的项目)，不混进结论里。

### 2.3 一个提醒

这些框架迭代很快。**下面写的是 2026-12 抓到的 `main` 分支状态**，
具体行号与原文都可能已经变了——但机制层面的判断（有没有做准入判据、冲突怎么处理、权重能不能配）变化较慢。

---

## 三、六个框架逐个画像

### 3.1 mem0 — LLM 当裁判 + 加法混合打分

**机制一句话**：写入时让 LLM 对每条新事实判 `ADD` / `UPDATE` / `DELETE` / `NONE`；
检索时把语义分、BM25 分、实体加成**相加**再归一，没有可配权重。

**证据（A）**

- `mem0/configs/prompts.py` 的 `DEFAULT_UPDATE_MEMORY_PROMPT`：
  「You can perform four operations: (1) add into the memory, (2) update the memory, (3) delete from the memory, and (4) no change.」，
  后面逐条给 ADD / UPDATE / DELETE / NONE 的判据与例子。
- `mem0/memory/main.py` 的 `search()` 签名：`query, top_k=20, filters, threshold=0.1, rerank=False, explain=False, reference_date=None, show_expired=False`。
  注意 `filters` 要求**至少含 user_id / agent_id / run_id 之一**——这是它的多租户隔离方式。
- `mem0/utils/scoring.py`：
  - `normalize_bm25` 用 logistic sigmoid 把无界的 BM25 分压到 [0,1]；`get_bm25_params` 按**查询词数**自适应 midpoint / steepness（≤3 词 → (5.0, 0.7)，>15 词 → (12.0, 0.5)）；
  - `ENTITY_BOOST_WEIGHT = 0.5`；
  - `score_and_rank` 里 `combined = (semantic + bm25 + entity_boost) / max_possible`，`max_possible` 按**启用了哪些信号**自适应（仅语义 1.0；语义+BM25 2.0；语义+实体 1.5；全开 2.5）；
  - 注释明确写着 threshold **先卡语义分**，低于阈值直接出局，即使 BM25 / entity 能加分也救不回来。
- `mem0/memory/main.py` 的 `_update_memory`：改写时保留 `created_at`、更新 `updated_at`、写 md5 `hash`、写 `text_lemmatized`（给 BM25 用）。
- `mem0/configs/base.py` 的 `MemoryConfig`：`vector_store` / `llm` / `embedder` / `reranker` / `history_db_path` / `custom_instructions`（事实抽取的额外指令）/ `version: v1.1`。

**旋钮**：`custom_instructions`、reranker、`threshold`、`top_k`、`filters`、history db。

**冲突策略**：`UPDATE` / `DELETE` 由 LLM 直接判；`DELETE` 是**真删**（不保留历史语义）。

**相对 jq-memory 的关键差异**：

- **打分权重写死在代码里**。加法混合的分量权重由 `max_possible` 的归一化隐式决定，**没有对外的权重接口**；
  jq-memory 的权重是部署方可见、可调、可预设的（`--weights` / `JQ_MEMORY_WEIGHTS`）。
- **归一化方式不同**：mem0 用 sigmoid（对 BM25 原始分平滑压缩），jq-memory 用 rank 的 min-max 反向归一（对排名线性压缩）。
  前者保留分差信息，后者只保序——**这是一个可以互相借鉴的点**，jq-memory 的做法更便宜但丢掉了分差幅度。
- **有 `explain` / `reference_date` / `show_expired` / `reranker`**：这些 jq-memory 目前没有（见 §5.2 欠账）。
- **没有密级与策略层**：隔离靠 `filters` 里的 id，不区分 public / internal / secret，也没有「这条为什么被召回」的轨迹。

### 3.2 Zep / Graphiti — NEVER 清单 + 双时态失效

**机制一句话**：逐条 LLM 抽取，用一份显式的 `NEVER` 排除清单挡住噪音；
冲突用第二次 LLM 判定，并**用双时态失效表达**而不是删除。

**证据（A）**

- `graphiti_core/prompts/extract_nodes.py` 的排除清单：`NEVER extract any of the following:` —— 代词、抽象概念或情绪（joy / balance / growth）、
  泛化普通名词（day / life / people / work / stuff / things）、泛化媒体词、泛化事件 / 活动词、宽泛机构词、歧义裸名词、句子片段、形容词、
  `Duplicate references to the same real-world entity`、裸亲属 / 宠物称谓、无法限定的泛化物品。
  还附了准入测试题：`Could this have its own Wikipedia article or database entry, OR is it specific enough to distinguish from other items of the same category within this conversation?`
- `graphiti_core/prompts/extract_edges.py`：只抽「两个不同实体之间」「当前消息里明确陈述或无歧义蕴含」「能表示成边」的事实；
  `Do not hallucinate or infer temporal bounds from unrelated events.`；边 schema 含 `valid_at` / `invalid_at`，
  且注明 `Soft deadlines are not invalid_at values`、未来时态用陈述时间而非发生时间。
- `graphiti_core/prompts/dedupe_edges.py`：`NEVER mark facts as contradicted unless the new fact explicitly makes the old fact false.`；
  **不得仅凭时间新旧、日期、会议记录推断矛盾**；额外活动 / 进展 / 状态更新不算对角色或归属的矛盾。
- `graphiti_core/utils/maintenance/edge_operations.py`：`resolve_extracted_edges` 返回 `(resolved_edges, invalidated_edges, new_edges)`；
  `apply_temporal_invalidation` 的注释是「A candidate that starts later supersedes this edge, so expire this one instead.」（过期而非删除）；
  `find_exact_duplicate_edge` 负责同源同目标同归一化事实的判重。

**旋钮**：`strict_edge_types`（本体白名单硬开关）、`custom_extraction_instructions`、`entity_types` / `edge_types` 本体、判重提示词可换。

**相对 jq-memory 的关键差异**：

- **事实失效是双时态的一等公民**（`valid_at` / `invalid_at` + `invalidated_by` 映射表），jq-memory 用的是「并存加时间戳」+ 部分唯一索引。
  Graphiti 的方案能表达「A 说法在 3 月前成立」，代价是要维护两套时间轴——
  jq-memory 明确选了更简单的那个（见 [design.md](design.md) §9.1），这是**取舍不是落后**。
- **判重与判矛盾由第二次 LLM 调用完成**，jq-memory 的冲突判定是确定性的（subject+predicate + 取值比较），
  可预测但召不回「同义改写」级别的分歧。
- **依然没有权限与密级维度**，也没有决策轨迹。

### 3.3 Hindsight — 写入准入判据做得最细的一家

**机制一句话**：抽取提示词里带显式的 ✅ / ❌ 清单和一条「六个月后还有用吗」的判据，
外加一层**正则敏感数据闸门**。

**证据（A）**

- `hindsight_api/engine/retain/fact_extraction.py` 的 `_BASE_FACT_EXTRACTION_PROMPT`：
  `Extract SIGNIFICANT facts from text. Be SELECTIVE - only extract facts worth remembering long-term.`，
  小节标题直接写着 `SELECTIVITY - CRITICAL (Reduces 90% of unnecessary output)`。
  ❌ 清单包括：泛泛的问候（how are you / hello）、纯填充词（thanks / sounds good / ok / got it）、过程闲聊（let me check / one moment）、重复信息；
  总判据是 `Ask: Would this be useful to recall in 6 months?`；示例里还直接要求 `Output: ONLY 2 facts (skip greetings, weather, coffee)`。
- `hindsight_api/extensions/memory_defense.py` 的 `_REDACTION_PATTERNS`：约 45 条 secret / PII 正则（anthropic_key / openai_project_key / github_token / aws_access_key / stripe_secret 等）；
  `hindsight_api/extensions/builtin/memory_defense_regex.py` 明确「no LLM call, no external dependency」，动作是 `REDACT` 或 `BLOCK`。
- `hindsight_api/engine/consolidation/prompts.py` 的 `build_mission_section(observations_mission)`：bank 级自定义「记什么」，
  默认 mission 是 `Track anything notable in the new facts — names, numbers, dates, places, events, decisions, claims, relationships, and recurring patterns.`
- `hindsight_api/engine/fact_budget.py` 的 `select_facts_within_budget`：召回侧按 rank 顺序消耗 token 预算。

**旋钮**：抽取模式四套提示（CONCISE / VERBOSE / CUSTOM / VERBATIM）、`observations_mission`（bank 级）、
memory defense policy（detector / action / 排除标签）、`fact_budget` 的 `max_tokens`、retain 切分方式、bank 隔离。

**冲突策略**：observation **精化而非覆盖**——新证据到来时加强 / 削弱 / 扩展既有认知，带 `proof_count` 与 `source_memories` 原文引用，没有「谁对谁错」的仲裁。

**相对 jq-memory 的关键差异**：

- **判据最细**。jq-memory 默认抽取只抓明确表达（「记住 / 约定 / 决定了」），比 Hindsight 的清单粗很多——**这是我们明确承认的欠账**（§5.2）。
- **敏感数据是硬编码正则**，不可按主体 / 场景差异化，也没有「最小必要」判定；
  jq-memory 的脱敏同样基于模式匹配（`redact.ts`），**这一点我们没有比它强**，只是接进了统一策略层。
- **`observations_mission` 是「策略注入点」的形态**：bank 级一句话定义记什么。
  jq-memory 的 `policy.yaml` 是同一思路的更强版本（按主体 / 作用域 / 密级 / 动作），但**作用面不同**：
  Hindsight 的 mission 管「记什么」，jq-memory 的 policy 管「谁能看、能不能写」，两者不是同一维度。
- **`fact_budget` 与我们的 token 预算同源**：都是「按 rank 消耗预算」。jq-memory 的差别是**预算只裁返回条目、不动候选池**（见 §六）。
- Hindsight 有 `proof_count` 这类证据计数；jq-memory 没有置信度累加机制（`confidence` 是写入侧给的单值）。

### 3.4 Letta / MemGPT — 完全交给 agent 自己判断

**机制一句话**：系统层**没有任何自动准入器**，是否记忆由 LLM 通过工具调用决定，
规则只写在系统提示词与工具 docstring 里。

**证据（A）**

- `letta/functions/function_sets/base.py` 的 `archival_memory_insert` docstring 是全部写作指导：
  `Add to archival memory. Make sure to phrase the memory contents such that it can be easily queried later.`
  ——只要求「可被检索的措辞」，**不要求重要性**。
- `letta/constants.py` 的 `MESSAGE_SUMMARY_WARNING_STR`：
  `If there is any important new information or general memories about you or the user that you would like to save, you should save that information immediately...`
  ——「important」由 agent 自行裁决。
- `letta/constants.py` 的 `CORE_MEMORY_BLOCK_CHAR_LIMIT: int = 5000`，`letta/schemas/block.py` 有 `verify_char_limit` 校验：
  **容量是硬约束，语义不是**。
- 冲突处理是**显式做过的**：`base.py` 的 `rethink_memory` docstring 要求 `new_memory` 包含块里所有「not outdated or inconsistent」的信息；
  `memory_replace` 要求 `old_str` **唯一匹配**，多命中直接 raise（迫使 agent 精确化）；
  `memory_insert` 按行插入；sleeptime 流程用 `memory_rethink` 整块重写。

**旋钮**：块字符上限、工具集开关（`BASE_MEMORY_TOOLS` / `BASE_SLEEPTIME_TOOLS` 可编辑）、persona 文本、sleeptime 整理频率。

**相对 jq-memory 的关键差异**：

- Letta 的准入判据**几乎不存在**：只有「core 放不下」「essential enough not to be left only to the recall memory」，没有寒暄 / 临时 / 隐私 / 重复 / 低置信度的任何黑名单。
- **冲突处理比 jq-memory 激进**：`memory_replace` 直接改写块内容——它有「块是 agent 的自我认知、必须保持自洽」的强假设。
  jq-memory 不做裁决，是刻意的：我们的记忆是**跨主体的共享事实**，不是某个 agent 的自我认知。
- Letta 的记忆与 agent 是一对一绑定的，所以不需要权限层；一旦要多主体共享，权限就变成刚需——这正是 jq-memory 的场景。

### 3.5 Cognee — 只做形状抽取，不做准入判断

**机制一句话**：Cognee **不做「该不该进记忆」的准入判断**，只做「从 chunk 里抽出什么形状的实体 / 三元组」；
唯一的写入前过滤是结构性的（边端点缺失即丢弃）。

**证据（A）**

- `cognee/api/v1/add/add.py`：只挂两条 task（`resolve_data_directories` + `ingest_data`），**链路上没有任何记忆准入步骤**。
- `cognee/infrastructure/llm/prompts/classify_content.txt`：唯一的「分类」是媒体 / 文本类型枚举
  （Natural Language Text / Code and Scripts / Conversational Data / 3D Models and CAD Content…），
  全是「是什么」而非「值不值得」，连 `Conversational Data: Chat transcripts and messaging history` 也照收。
- `cognee/infrastructure/llm/prompts/llm_judge_prompts.py`：LLM-as-judge 只用于**评估答案质量**
  （correctness / comprehensiveness / diversity / empowerment / directness，引 arXiv 2404.16130），**与记忆准入无关**——这是最容易被误认的一处。
- `cognee/tasks/graph/extract_graph_from_data.py`：唯一的写入前过滤是 `# Note: Filter edges with missing source or target nodes`（丢弃悬空边）。
- 排除判据散在抽取提示词里：`extract_entities_system.txt` 的 `Extract only distinct, meaningful entities...`；
  `extract_graph_edge_triplets_prompt_system.txt` 的 `Exclude trivial, redundant, or nonsensical triplets`；
  `generate_graph_prompt_guided.txt` 的 `Do not create duplicate nodes or repeat the same fact more than once.`
- **无冲突检测**：`cognee/modules/graph/utils/deduplicate_nodes_and_edges.py` 的 `deduplicate_nodes_and_edges` 只是同 id / 同 `(src, rel, tgt)` 的图内去重，
  矛盾事实两条并存。文档级去重靠内容哈希（`ingest_data.py`：`data_id is the hash of file contents + owner id`）。

**旋钮**：graph 提示词模板可整体替换（`generate_graph_prompt{,_simple,_strict,_guided,_oneshot}.txt`）、本体约束、抽取轮数 `n_rounds`（默认 2）、chunk 大小。

**相对 jq-memory 的关键差异**：

- Cognee 有**文档级 ACL**（`cognee/modules/users/permissions/*`，`ingest_data.py` 里只授 read / write），
  但那管的是「谁能读这份文档」，**不区分记忆密级，也不参与召回打分**。
  jq-memory 的密级是记忆条目的字段，直接进召回的 WHERE 与打分前提——粒度完全不同。
- Cognee 的本体约束（`extract_ontology.txt`）是很强的**形状约束**，jq-memory 没有本体层，只有 `kind` 五分类。

### 3.6 LangMem — 后台「记忆管理者」

**机制一句话**：对话之外另跑一个 LLM 管理者，对话历史做提取 / 比对 / 综合，产出原子事实。

**证据（A）**

- `src/langmem/knowledge/extraction.py` 的 `_MEMORY_INSTRUCTIONS`：
  `You are a long-term memory manager maintaining a core store of semantic, procedural, and episodic memory.`，
  三段式要求：`1. Extract & Contextualize`（识别事实、关系、偏好、推理程序与上下文；
  `Caveat uncertain or suppositional information with confidence levels (p(x)) and reasoning`）、
  `2. Compare & Update`（关注偏离既有记忆的新信息；压缩冗余；按可靠性与新近性加强）、
  `3. Synthesize & Reason`（归纳、演绎、溯因；给出带概率置信度的结论）；
  结尾 `Prioritize retention of surprising (pattern deviation) and persistent (frequently reinforced) information`。
- 同文件的 `MemoryManager` 构造参数：`enable_inserts: bool = True`、`enable_updates: bool = True`、**`enable_deletes: bool = False`**；
  另有 `max_steps` 迭代上限，工具提示是 `Only call this tool once you are done forming & consolidating memories.`

**相对 jq-memory 的关键差异**：

- **删除默认关闭**，并且管理者是**迭代式**的（多轮 tool call 直到自己满意）——这是 jq-memory 没有的「记忆自我整理」能力。
- **置信度是一等输出**（`p(x)`），jq-memory 的 `confidence` 是写入侧给的一个数，不参与打分。
- LangMem 的「记忆类型」（semantic / procedural / episodic）与 jq-memory 的 `kind`（fact / preference / decision / procedure / episode）高度重叠，
  但 LangMem 的类型由**管理者判定**，jq-memory 的 `kind` 由写入方显式指定（`memory_remember` 的 `kind` 参数）。
- 仍然**没有权限维度**：LangMem 的 store 是 namespace 隔离（`(chat,)` 这类），管的是分区不是授权。

---

## 四、横向对比总表

### 4.1 写入准入

| 框架 | 判定层级 | 判定机制 | 有没有明确的排除判据 |
|---|---|---|---|
| **mem0** | 写入时逐条 | LLM 判 ADD / UPDATE / DELETE / NONE | 无排除清单，只有操作分类 |
| **Graphiti** | 写入时逐条 | LLM 抽取（NEVER 清单）+ 第二次 LLM 判重判矛盾 | **有，最细的实体级排除清单** |
| **Hindsight** | 写入时逐条 | LLM 抽取（✅/❌ 清单 + 6 个月判据）+ 45 条正则闸门 | **有，且分正反两面** |
| **Letta** | 不判定 | 交给 agent 自己（工具 + 提示词） | **几乎没有** |
| **Cognee** | 不判定 | 只做形状抽取 | 只有「平凡 / 冗余 / 无意义」这类弱判据 |
| **LangMem** | 写入时逐条 | 后台管理者（提取 / 比对 / 综合） | 有（surprising + persistent 优先） |
| **jq-memory** | 写入时逐条 | 规则式明确表达抽取（默认）+ 注入拦截 + 密钥脱敏 + 策略提议制 | **有，但只覆盖明确表达与安全** |

**结论**：jq-memory 在「该不该记」这一层的判据**比 Hindsight / Graphiti 粗得多**。
我们的增量在另一处：**该记的东西进来之后，谁能看、能不能改、为什么被召回，全都有据可查**。

### 4.2 冲突与失效

| 框架 | 冲突策略 | 旧值是否保留 |
|---|---|---|
| **mem0** | LLM 判 UPDATE / DELETE，直接改写 | DELETE 是真删 |
| **Graphiti** | 第二次 LLM 判矛盾 → 双时态失效 | 保留（`invalid_at` + `invalidated_by`） |
| **Hindsight** | observation 精化不覆盖，带 `proof_count` 与来源引用 | 保留并累加证据 |
| **Letta** | `memory_replace` 精确替换 / `memory_rethink` 整块重写 | 被替换的块内容不留（块历史除外） |
| **Cognee** | 无冲突检测 | 矛盾并存 |
| **LangMem** | 管理者自行合并压缩 | 由管理者决定 |
| **jq-memory** | **并列标注，不裁决** | 保留（旧值封口 `valid_to`，分歧两条并存） |

**结论**：这一栏 jq-memory **不是最强的那个**，而且是有意为之——
我们的记忆是跨主体共享的事实，仲裁需要「谁更权威」这类信息，我们没有，所以不编。

### 4.3 检索打分

| 框架 | 打分方式 | 权重可配 | 候选池与预算的关系 |
|---|---|---|---|
| **mem0** | `(semantic + bm25_norm + entity_boost) / max_possible`，sigmoid 归一 BM25 | **不可配**（写死在代码里） | threshold 先卡语义分；`fact_budget` 类机制未见于检索层 |
| **Graphiti** | 图遍历 + 时间有效性 | 不可配 | — |
| **Hindsight** | 语义 + 时间 + 证据强度 | 不可配 | `fact_budget` 按 rank 消耗 token |
| **Letta** | 语义检索（向量库） | 不可配 | — |
| **Cognee** | 图检索 + rerank | 不可配 | — |
| **LangMem** | 交由 store 语义检索 | 不可配 | — |
| **jq-memory** | `w.vector·vec + w.lexical·bm25 + w.decay·decay + w.importance·imp` | **可配**：预设 + 任意四元组 + 环境变量 | **预算只裁返回条目，候选池完整** |

### 4.4 治理维度（jq-memory 的主场）

| 维度 | mem0 | Graphiti | Hindsight | Letta | Cognee | LangMem | **jq-memory** |
|---|---|---|---|---|---|---|---|
| 密级 / 分类 | ✗ | ✗ | △（硬编码正则 redact/block） | ✗ | △（文档级 ACL） | ✗ | **✓ 条目级 public/internal/secret** |
| 召回时按身份过滤 | △（filters 要求 user_id/agent_id） | ✗ | ✗ | ✗ | △ | △（namespace） | **✓ 进 SQL WHERE，先授权后打分** |
| 决策可解释（为什么召回/为什么记） | △（`explain` 参数） | ✗ | ✗ | ✗ | ✗ | ✗ | **✓ decision_trace 进响应与审计** |
| 审计导出 | △（history_db） | ✗ | ✗ | △（block_history） | ✗ | ✗ | **✓ JSON / CSV，audit 角色** |
| 共享层写入提议制 | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | **✓ pending + 高风险强制待批** |
| 提示注入防护 | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | **✓ 写前拒写 + 块头声明** |
| 多端同步 | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | **✓ 离线文件 + 在线同步，且不越权** |

### 4.5 一句话总结

- **抽取判据**：Hindsight / Graphiti 更强。
- **打分可配**：只有 jq-memory 对外暴露。
- **治理与权限**：只有 jq-memory 是内建的一等能力。
- **冲突仲裁**：jq-memory 刻意不比，Letta / mem0 反而更激进。
- **成熟度 / 生态 / 维护团队**：**完全不可比**，我们是一个还在自测阶段的新项目。

---

## 五、jq-memory 的差异点与欠账

### 5.1 我们做了、别人没做的

| # | 能力 | 为什么说别人没做 | 我们的实现 |
|---|---|---|---|
| 1 | **权限过滤进召回 SQL** | 六家里只有 Cognee 有 ACL、LangMem 有 namespace，都不参与召回打分；其余三家没有任何权限维度 | `store.ts` 的 `buildFilterWhere` |
| 2 | **决策轨迹** | mem0 只有 `explain` 一个布尔开关；Hindsight / Graphiti / Letta / Cognee / LangMem 都没有「这条为什么被召回」 | `recall.ts` 的 trace + `/v1/audit` |
| 3 | **打分权重对外可配** | 其余六家权重都写死在代码或提示词里 | `recall.ts` 的 `parseRecallWeights` + 三个预设 |
| 4 | **候选池与 token 预算解耦** | 多数实现里预算直接决定召回条数，于是「换个预算就换了个候选池」 | 预算只裁返回条目，`returnAllCandidates` 返回全候选 |
| 5 | **记忆块样式可配** | 六家都没有「块长什么样」这个旋钮（Letta 的块是 agent 自用的，不对外渲染） | `render.ts` 的 full / lean / marked |
| 6 | **共享层提议制 + 高风险强制待批** | 六家没有「先写后审」这个状态机 | `backend.ts` 的 pending 流程 |
| 7 | **同步逐条重新鉴权** | 六家没有多端共享语义可谈 | `sync/engine.ts` |

### 5.2 我们比他们弱的（诚实清单）

| 欠账 | 差距有多大 | 依据 |
|---|---|---|
| **抽取判据细度** | 大。Hindsight 有正反清单 + 6 个月判据，Graphiti 有实体级 NEVER 清单；我们默认只抓明确表达 | `extractor.ts` vs 上面两家提示词 |
| **默认语义能力** | 大。默认本地哈希嵌入**没有语义**；换真语义嵌入后 LoCoMo hit@20 0.570 → 0.805 | [recall-weights.md](recall-weights.md) §5.1 |
| **候选生成** | 中。LoCoMo 全量 1986 题里 **6.2%** 的证据压根没进候选池；没有 rerank、没有 query 改写 | 同上 §5.3 |
| **实体 / 关系层** | 大。没有本体、没有实体归一、没有图谱 | — |
| **记忆自我整理** | 中。没有 LangMem 那种迭代式管理者，也没有 Letta 的 sleeptime 整块重写 | — |
| **TTL / 记忆老化** | 中。六家里也没有一家有，但 Graphiti 的 `invalid_at` 提醒我们这个维度迟早要做 | — |
| **冲突仲裁** | 持平。我们不裁决，Hindsight 也不裁决（只有证据计数），mem0 / Letta 反而更激进 | §4.2 |
| **rerank / explain / 时间感知检索** | 小但真实。mem0 有 `rerank`、`explain`、`reference_date`、`show_expired`，我们都没有 | `mem0/memory/main.py` |
| **BM25 归一化方式** | 小。mem0 用 sigmoid 保分差，我们用 rank min-max 只保序。**已实测**：mem0 2.2.1 的 sigmoid 混合与我们的加权混合在检索层打平（见 §九） | `mem0/utils/scoring.py` |
| **head-to-head 跑分** | 已补上：LoCoMo **全量 1986 题**的检索对照，对手含 mem0 1.0.0、**mem0 2.2.1（BM25 混合）**、LangGraph Store、词面基线，配对 McNemar 检验。但覆盖面仍窄：Cognee / Hindsight / Letta 没接，LLM 抽取路径未纳入，mem0 的 entity boost 与 rerank 未启用 | §九 |
| **生态与维护** | 不可比。我们是一个新项目 | — |

---

## 六、我们从各家学了什么

每一行都是「谁先做的 → 我们怎么落的 → 代码在哪」，能追到具体文件。

| 机制 | 谁先做的 | 我们怎么落 | 代码位置 |
|---|---|---|---|
| 抽取提示词带排除判据 | Hindsight / Graphiti | **只学到皮**：默认规则式抓明确表达，没有清单式排除 | `dsh-plugin/src/extractor.ts` |
| 混合检索加法打分 | mem0 | 做成**可配权重 + 三个预设 + 非法值拒绝启动** | `core/src/recall.ts` |
| BM25 分数归一化 | mem0（sigmoid） | 用 rank min-max（更省、只保序），**这是我们更弱的地方** | `recall.ts` 的 `normalizeRanks` |
| 敏感数据闸门 | Hindsight（45 条正则） | 同样的模式匹配思路，但接进了统一写入链与审计 | `core/src/redact.ts` |
| 事实失效时态化 | Graphiti（双时态） | 选**并存加时间戳**（更简单，代价是不能表达「3 月前成立」） | `core/src/store.ts` + 部分唯一索引 |
| 精化而非覆盖 | Hindsight（observation + proof_count） | 改成**冲突并列标注**，不自动精化 | `recall.ts` 的 `collectConflicts` |
| 召回侧 token 预算 | Hindsight（`fact_budget`） | 同样按 rank 消耗，但**预算只裁返回条目、候选池完整** | `recall.ts` 的裁剪逻辑 |
| bank 级 mission（策略注入点） | Hindsight（`observations_mission`） | 对应物是 `policy.yaml`，但管的是**授权**不是**记什么** | `policy.yaml` / `core/src/policy.ts` |
| 删除默认关闭 | LangMem（`enable_deletes=False`） | 取向不同：我们允许删，但**软删 + 审计留痕** | `core/src/store.ts` |
| 统一管理者入口 | LangMem（后台 manager） | 没有后台进程，抽取在插件的 `user/message` 事件里跑 | `dsh-plugin/src/index.ts` |
| 显式 NEVER 清单 | Graphiti | **没学到**（欠账） | — |
| 实体加成（entity boost） | mem0（`ENTITY_BOOST_WEIGHT = 0.5`） | **没学到**（欠账） | — |
| 文档级 ACL | Cognee | 提升为**条目级密级 + 参与召回打分** | `core/src/types.ts` 的 `classification` |

**这张表的读法**：右上角（谁先做的）说明我们不是原创，左下角（没学到）说明我们还不是对手。

---

## 七、证据清单（可复现）

本文每条结论对应的源码位置。GitHub raw 链接可直接抓取；
标注「vendor 副本」的来自本地 `benchmarks/datasets/memoryagentbench/` 下的源码副本（该目录已在 `.gitignore` 中，需自行拉取评测集）。

### mem0（`mem0ai/mem0`，`main`）

| 文件 | 看什么 |
|---|---|
| `mem0/configs/prompts.py` | `DEFAULT_UPDATE_MEMORY_PROMPT`：ADD / UPDATE / DELETE / NONE 四操作与判据 |
| `mem0/memory/main.py` | `search()` 的 `filters` / `threshold` / `rerank` / `explain` / `reference_date` / `show_expired`；`_update_memory` 的 `created_at` / `updated_at` / `hash` / `text_lemmatized` |
| `mem0/utils/scoring.py` | `normalize_bm25`（sigmoid）、`get_bm25_params`（按查询长度自适应）、`ENTITY_BOOST_WEIGHT = 0.5`、`score_and_rank`（加法 + 自适应 `max_possible`） |
| `mem0/configs/base.py` | `MemoryConfig`：`reranker` / `custom_instructions` / `history_db_path` / `version` |

raw 前缀：`https://raw.githubusercontent.com/mem0ai/mem0/main/`

### Zep / Graphiti（`getzep/graphiti`，`main`）

| 文件 | 看什么 |
|---|---|
| `graphiti_core/prompts/extract_nodes.py` | `NEVER extract any of the following:` 实体级排除清单与准入测试题 |
| `graphiti_core/prompts/extract_edges.py` | 两实体要求、明确陈述要求、`valid_at` / `invalid_at` 语义 |
| `graphiti_core/prompts/dedupe_edges.py` | 判矛盾的边界（不得凭时间新旧推断） |
| `graphiti_core/utils/maintenance/edge_operations.py` | `resolve_extracted_edges` / `apply_temporal_invalidation` / `find_exact_duplicate_edge` |

raw 前缀：`https://raw.githubusercontent.com/getzep/graphiti/main/`

### Hindsight（`vectorize-io/hindsight`，`main`）

| 文件 | 看什么 |
|---|---|
| `hindsight-api-slim/hindsight_api/engine/retain/fact_extraction.py` | `_BASE_FACT_EXTRACTION_PROMPT` 与 SELECTIVITY 清单 |
| `hindsight-api-slim/hindsight_api/engine/consolidation/prompts.py` | `build_mission_section` / `_DEFAULT_MISSION` |
| `hindsight-api-slim/hindsight_api/extensions/memory_defense.py` | `_REDACTION_PATTERNS`（约 45 条） |
| `hindsight-api-slim/hindsight_api/extensions/builtin/memory_defense_regex.py` | 无 LLM 依赖的 regex 闸门，`DefenseAction` |
| `hindsight-api-slim/hindsight_api/engine/fact_budget.py` | `select_facts_within_budget` |

raw 前缀：`https://raw.githubusercontent.com/vectorize-io/hindsight/main/`

### Letta / MemGPT（vendor 副本）

| 文件 | 看什么 |
|---|---|
| `letta/functions/function_sets/base.py` | `archival_memory_insert` docstring、`memory_replace` 的唯一匹配要求、`memory_rethink` |
| `letta/constants.py` | `MESSAGE_SUMMARY_WARNING_STR`、`CORE_MEMORY_BLOCK_CHAR_LIMIT = 5000` |
| `letta/schemas/block.py` | `verify_char_limit` 容量校验 |

### Cognee（vendor 副本）

| 文件 | 看什么 |
|---|---|
| `cognee/api/v1/add/add.py` | 写入链上没有任何准入步骤 |
| `cognee/infrastructure/llm/prompts/classify_content.txt` | 媒体类型枚举（默认全收） |
| `cognee/infrastructure/llm/prompts/llm_judge_prompts.py` | LLM-as-judge 只用于评估答案质量 |
| `cognee/tasks/graph/extract_graph_from_data.py` | 唯一的写入前过滤：丢弃悬空边 |
| `cognee/modules/graph/utils/deduplicate_nodes_and_edges.py` | 图内去重，不是冲突检测 |

### LangMem（`langchain-ai/langmem`，`main`）

| 文件 | 看什么 |
|---|---|
| `src/langmem/knowledge/extraction.py` | `_MEMORY_INSTRUCTIONS`（提取 / 比对 / 综合三段式、`p(x)` 置信度）；`MemoryManager` 的 `enable_inserts` / `enable_updates` / `enable_deletes=False`、`max_steps` |

raw 前缀：`https://raw.githubusercontent.com/langchain-ai/langmem/main/`

---

## 八、未做源码级核实的项目

下面这些项目**本文没有做源码级核实**，因此不做机制层面的评价，也不进对比表：

Supermemory、MemU、OpenMemory、Memary、Zep 的托管版（与 Graphiti 同源）、各类「记忆中间件」封装。

它们的公开描述覆盖的也是「抽取 + 检索 + 集成」这条主干，与上表六家的差别大概率在细节，
但**「大概率」不能写进对比结论**。要加进对比，先按 §七 的方式读源码。

---

## 九、同 harness 的 head-to-head：已实现的对照评测

源码级对比之外，现在有了**跑在同一把尺子下的分数**：`benchmarks/run_head2head_bench.mjs` +
`benchmarks/adapters/`。这一节给的是**实测结果**，不是计划。

> **本节结论在 2026-12-25 复核过一遍。**上一版写的是「检索层确定性领先」，
> 复核时把对手换成了 mem0 当前的**最强配置**（2.2.1，语义 + BM25 真混合检索），
> 结论变成了「**打平**」。下面给的是修正后的数字。

### 9.1 公平性由代码保证

| 维度 | 怎么固定的 |
|---|---|
| 题目 | 同一份数据集、同一抽样（`--stride`）；配对检验按**下标**配对，不按问题文本（LoCoMo 里有 12 组同文异标的题） |
| 语料 | 同一批种子条目，按 scope 分组，各系统拿到完全一样的输入 |
| 向量 | 同一份预计算向量注入各框架（`--embeddings`）；不给时双方都用**逐字等价的本地哈希嵌入** |
| 块 | 同一 `top_k` / `budget_tokens`，同一裁剪口径（`content token + 16`），同一渲染器（`e2e_common.mjs` 的 `renderBlock`） |
| reader / judge | **同一份代码**：`run_e2e_bench.mjs` 与 `run_head2head_bench.mjs` 都从 `benchmarks/e2e_common.mjs` 取（`tests/canary/head2head.test.ts` 盯着这条） |
| 块样式 | 统一 `lean`：`full` 里的 scope / 密级 / 置信度 是 jq-memory 独有的元数据，别家没有，塞进去等于让它们显示假信息 |
| 对手版本 | mem0 1.0.0 与 2.2.1 装在**两个隔离 venv**（`.venv` / `.venv-gh`），互不抢依赖；`REGISTRY` 里逐个指定 `python` |

写入路径统一为「**原文入库**」：mem0 的 LLM 裁判（ADD/UPDATE/DELETE）、Cognee 的图谱抽取、
LangMem 的记忆管理者都不纳入本对照——每条语料一次 LLM 调用（6000 条 = 6000 次），
成本高且带随机性，无法复现。**本对照测的是「同一份记忆，不同的检索与组装」。**

### 9.2 检索层：全量 1986 题（不是抽样）

环境：Windows 11 / Node 24 / Python 3.12 / **无 GPU**；语义向量 = 本地 bge-small-en-v1.5（384 维）；
块样式 `lean`；`top_k=16` / `budget=2500`；候选池 64。
检索层**不调 LLM**，同样的输入必然给出同样的排序，所以这里的数字没有 reader 噪声。

| 系统 | hit@1 | hit@5 | hit@10 | hit@20 | mrr@20 | 块 token |
|---|---|---|---|---|---|---|
| **jq-memory**（混合检索 + 可配权重） | **0.340** | 0.591 | 0.690 | 0.767 | **0.453** | 935 |
| mem0 2.2.1（语义 + BM25 混合） | 0.317 | **0.593** | **0.692** | **0.775** | 0.439 | 970 |
| mem0 1.0.0（纯向量） | 0.277 | 0.522 | 0.620 | 0.712 | 0.386 | 912 |
| LangGraph Store 语义检索（LangMem 底座） | 0.277 | 0.522 | 0.620 | 0.712 | 0.386 | 912 |
| 纯词面基线（无框架） | 0.235 | 0.411 | 0.484 | 0.567 | 0.317 | 1148 |

配对检验（逐题配对，McNemar 精确检验 + bootstrap 95% 置信区间，脚本 `benchmarks/analyze_h2h.mjs`）：

**jq-memory vs mem0 2.2.1（最强对手）**

| 指标 | jq-memory | mem0-hybrid | 差值 | 仅 jq | 仅对手 | McNemar p | bootstrap 95%CI | 判定 |
|---|---|---|---|---|---|---|---|---|
| 块内 top16 命中 | 0.748 | **0.754** | −0.006 | 131 | 142 | 0.5451 | [−0.021, 0.012] | **打平** |
| hit@1 | **0.340** | 0.317 | +0.023 | 256 | 210 | 0.0370 | [0.003, 0.045] | jq 略高 |
| hit@5 | 0.591 | **0.593** | −0.002 | 187 | 191 | 0.8774 | [−0.021, 0.017] | **打平** |
| hit@10 | 0.690 | **0.692** | −0.002 | 147 | 150 | 0.9076 | [−0.019, 0.016] | **打平** |
| hit@20 | 0.767 | **0.775** | −0.008 | 123 | 138 | 0.3862 | [−0.023, 0.009] | **打平** |
| 候选池 64 命中 | **0.930** | 0.876 | +0.054 | 137 | 30 | <1e-6 | [0.041, 0.066] | jq 高 |

**jq-memory vs mem0 1.0.0 / LangGraph Store（纯向量）**

| 指标 | jq-memory | 对手 | 差值 | McNemar p | bootstrap 95%CI |
|---|---|---|---|---|---|
| 块内 top16 命中 | 0.748 | 0.678 | +0.070 | <1e-6 | [0.054, 0.087] |
| hit@1 | 0.340 | 0.277 | +0.062 | <1e-6 | [0.041, 0.085] |
| hit@5 | 0.591 | 0.522 | +0.069 | <1e-6 | [0.047, 0.092] |
| hit@20 | 0.767 | 0.712 | +0.055 | <1e-6 | [0.041, 0.069] |

**jq-memory vs 纯词面基线**

| 指标 | jq-memory | 词面基线 | 差值 | McNemar p | bootstrap 95%CI |
|---|---|---|---|---|---|
| 块内 top16 命中 | 0.748 | 0.541 | +0.207 | <1e-6 | [0.184, 0.229] |
| hit@1 | 0.340 | 0.235 | +0.103 | <1e-6 | [0.085, 0.123] |
| hit@5 | 0.591 | 0.411 | +0.179 | <1e-6 | [0.158, 0.202] |
| hit@20 | 0.767 | 0.567 | +0.199 | <1e-6 | [0.177, 0.222] |

### 9.3 对手换成最强配置后，结论变了

上一版结论写的是「检索层的差距是确定的」。**那句话只在打 mem0 1.0.0（纯向量）时成立。**
复核时发现 mem0 1.0.0 的 `search()` 只调 `_search_vector_store`——**检索只有向量一路**，
BM25 混合是 GitHub `main` 分支才有的能力。拿它当对手，等于拿对方的简化版比。

于是把 mem0 **2.2.1**（GitHub main / PyPI 最新）装进独立 venv 并写了 `mem0_hybrid_adapter.py`：
它的 `_search_vector_store` 内部是「语义检索 over-fetch → qdrant BM25 稀疏检索 → sigmoid 归一 →
加性打分 → 排序」，**这是 mem0 现在的默认能力**。BM25 依赖 fastembed 的 `Qdrant/bm25` 稀疏编码器
与 spaCy `en_core_web_sm`，两者都装上了并单独验证过：
把查询向量换成与语料正交（语义分≈0）时，只有含查询词的条目能被 BM25 排到第一，
说明词面这一路确实在起作用，不是退化成了纯向量。

换上这个对手之后，jq-memory 的检索优势**基本被抹平**：hit@5 / hit@10 / hit@20 / 块内命中
四项全部落在打平区间（p = 0.39 ~ 0.91），只有 hit@1 微弱领先（+0.023，p = 0.037）。
候选池 64 命中 jq-memory 明显更高（0.930 vs 0.876），但那是**候选集来源不同**：
mem0 的候选池从语义检索的 256 条 over-fetch 里再按混合分排序，jq-memory 的候选池直接来自加权排序。

按题型拆开看，两边各有胜负，不是单边压制：

| 题型 | 题数 | jq-memory hit@1 | mem0-hybrid hit@1 | jq-memory 块内命中 | mem0-hybrid 块内命中 |
|---|---|---|---|---|---|
| single_hop | 841 | **0.396** | 0.353 | **0.800** | 0.781 |
| temporal | 321 | 0.430 | **0.467** | 0.807 | **0.822** |
| multi_hop | 282 | 0.206 | **0.262** | 0.762 | **0.777** |
| adversarial | 446 | **0.305** | 0.204 | 0.648 | **0.697** |
| open_domain | 96 | 0.104 | **0.177** | **0.521** | 0.479 |

### 9.4 端到端

端到端要调 LLM，受网关账号级限流约束，所以跑的是分层抽样 **397 题**
（LoCoMo `--stride 5`，五个题型各自有配额）。reader = judge = `DeepSeek-Flash`（本机 MCode 网关），
提示词 `jqeval`，块样式 `lean`，`top_k=16` / `budget=2500`，候选池 64，全部系统 0 失败。

| 系统 | 检索 hit@1 | 块内命中 | 端到端 F1 | reader 误拒答 | 块 token |
|---|---|---|---|---|---|
| **jq-memory** | 0.325 | 0.743 | 0.3284 | 151 | 929 |
| mem0 1.0.0（纯向量） | 0.295 | 0.690 | 0.3297 | 157 | 906 |
| mem0 2.2.1（语义 + BM25） | **0.355** | **0.771** | **0.3298** | 152 | 963 |
| jq-memory（同一系统再跑一遍 = 噪声地板） | 0.325 | 0.743 | 0.3284 | 148 | 929 |

结果文件：`benchmarks/embedded/e2e-h2h-locomo-v2.json`；统计报告：`benchmarks/embedded/h2h-e2e-locomo.md`。

**配对 bootstrap 的 F1 差值 95% 置信区间**：

| 对比 | F1 差 | 95%CI | 判定 |
|---|---|---|---|
| jq-memory − mem0 1.0.0 | −0.0015 | [−0.0218, 0.0188] | 打平 |
| jq-memory − mem0 2.2.1 | −0.0015 | [−0.0208, 0.0194] | 打平 |
| jq-memory − jq-memory#2 | +0.0001 | [−0.0130, 0.0144] | 噪声地板本身 |

**噪声地板（同一个 jq-memory 跑两遍）**：397 题里 **88 题**分数不同，
配对差标准差 0.1409、均值标准误 0.0071，**配对差 95%CI = ±0.0139**。
系统间最大差值 0.0015，比噪声地板小一个量级——**端到端是打平，不是谁赢谁输**。

**为什么检索优势传不到端到端？——桥接实测。**
把每题按「证据有没有进召回块」分两组比 F1，再按题型拆开（jq-memory，397 题）：

| 题型 | 进块题数 | 进块 F1 | 没进块题数 | 没进块 F1 | 差值 |
|---|---|---|---|---|---|
| single_hop | 131 | 0.3292 | 38 | 0.0320 | **+0.2972** |
| temporal | 57 | 0.2083 | 11 | 0.0534 | **+0.1549** |
| multi_hop | 44 | 0.1927 | 12 | 0.1050 | **+0.0877** |
| open_domain | 8 | 0.0000 | 8 | 0.0286 | −0.0286 |
| adversarial | 55 | 0.6272 | 33 | 0.8820 | **−0.2548** |
| **总体** | 295 | 0.3321 | 102 | 0.3176 | **+0.0145** |

机制很清楚：**在「该答得出」的题型上，证据进块确实大幅提升分数**（single_hop +0.30），
检索优势本来是能传导的；但 adversarial 题的标准答案本身就是「No information available」，
这些题天然落在「没进块」那一组、且因为正确拒答而拿到高 F1（−0.25），
**把桥接差值在总体上抵消掉了**。

再算一笔账：jq-memory 对 mem0 1.0.0 的块内命中差是 +0.053，
按 single_hop 型桥接（≈+0.30）折算，端到端理论收益约 **+0.016**，
正好落在噪声地板 ±0.0139 这一档——**端到端总分本来就没有区分度**。
而 mem0 2.2.1 的块内命中本来就更高（0.771 vs 0.743），端到端 F1 也确实略微更高（0.3298 vs 0.3284），
两边完全自洽。

> 这条纠正了本仓库上一轮的说法：「端到端的第一瓶颈是 reader」不够准确。
> 更准确的说法是：**端到端总分把「该答的题」和「该拒答的题」混在一起平均**，
> 于是把检索差异抵消了。**要比较记忆框架的检索能力，端到端总分不是合适的尺子，
> 要用按题型拆开的桥接（9.4 的桥接表）**——而这恰恰说明读者应该读 §9.2 的检索层数字。

### 9.5 结论（修正版）

**一、检索层：对纯向量对手领先确定，对当前最强对手打平。**
对 mem0 1.0.0 / LangGraph Store（纯向量）jq-memory 的领先是确定的（McNemar p < 1e-6，
bootstrap CI 不跨 0）；对 mem0 2.2.1（语义 + BM25 混合）则是**打平**。
所以「jq-memory 的检索强于开源方案」这句话现在只能限定成：
**强于纯向量检索方案，不强于混合检索方案。**

**二、词面基线反证了「混合一定赢」。**
纯词面基线 hit@1 只有 0.235，比两个向量方案都低；jq-memory 把词面信号和向量信号
按权重加起来（0.340），比任何单一路线都高。**「混合」本身是有效的，
但 mem0 2.2.1 已经用另一套权重做到了同一水平。**

**三、端到端仍然打平，但不是「reader 瓶颈」那么简单。**
见 9.4：同一个 jq-memory 跑两遍的差值就是 reader 随机性带来的噪声地板（±0.0139），
系统间差值（最大 0.0015）比它小一个量级，只能叫打平。
**但归因要修正**：上一轮写的是「端到端的第一瓶颈是 reader」，更准确的说法是
**端到端总分把「该答的题」和「该拒答的题」混在一起平均**，adversarial 题（答案为「No information available」）
在「没进块」那组里拿到高 F1，把检索差异抵消掉了；
按题型拆开看，在该答的题型上证据进块能带来 +0.09 ~ +0.30 的 F1 提升（见 9.4 的桥接表）。
**所以端到端总分不是比较记忆框架检索能力的合适尺子，要用按题型拆开的桥接。**

**四、诚实的边界。**
本对照只覆盖了**检索与组装**这一层，没覆盖各框架的 LLM 抽取路径（mem0 的 ADD/UPDATE/DELETE 裁判、
Cognee 的图谱抽取、LangMem 的记忆管理者）——那一层才是各家差异最大的地方，本轮没有纳入。
也没有覆盖 Cognee / Hindsight / Letta（见 9.6）。
因此本节的结论应当读作：**在「同一份记忆、不同检索实现」这个口径下，
jq-memory 与 mem0 当前最强配置在检索层打平、治理层（权限/密级/审计/冲突标注）我们领先。**
而不是「全面超过开源方案」。

### 9.6 这一轮没覆盖的

| 没覆盖 | 为什么 |
|---|---|
| 各框架的 **LLM 抽取路径** | 每条语料一次 LLM 调用（6000 条 = 6000 次），成本高且带随机性，无法复现 |
| **Cognee / Hindsight / Letta** | Cognee 要 OpenAI 兼容端点 + 全量 LLM 抽取；Hindsight 的 PyPI 包在本机 wheel 构建失败；Letta 需要起 server 且写入走 agent 工具调用 |
| **mem0 的 entity boost** | 实体与记忆的链接发生在它的 LLM 抽取路径上；本对照用 `infer=False` 原文入库，所以这一路实际为 0——mem0 2.2.1 的混合只含「语义 + BM25」 |
| **mem0 的 rerank** | 需要额外模型（LLM 或 cross-encoder），会引入新的不可控变量；mem0 2.2.1 的 `search()` 默认就是 `rerank=False`，我们与默认一致 |
| **LongMemEval 对照** | 本轮只跑了 LoCoMo；LME 走 judge 口径，命令同构：`--dataset longmemeval --embeddings benchmarks/embedded/lme.json` |
| **LLM token 成本对比** | 网关的 usage 上报中途失真（同一批块，后几个系统报的 token 明显偏低），不能当成本结论；表里的「块 token」是本仓库自己算的，可信 |

### 9.7 怎么复现

```bash
# 1) 对照环境（不污染全局 Python）
python -m venv benchmarks/.venv --system-site-packages
benchmarks/.venv/Scripts/python.exe -m pip install mem0ai langmem langgraph
python -m venv benchmarks/.venv-gh
benchmarks/.venv-gh/Scripts/python.exe -m pip install 'mem0ai @ git+https://github.com/mem0ai/mem0.git' fastembed spacy
benchmarks/.venv-gh/Scripts/python.exe -m spacy download en_core_web_sm

# 2) 先 dry-run 验链路（不调 LLM，不烧 token）
node benchmarks/run_head2head_bench.mjs --dataset locomo \
  --systems jq-memory,mem0,langmem,lexical-baseline \
  --embeddings benchmarks/embedded/locomo.json --stride 20 --limit 80 --dry-run

# 3) 全量检索对照（四个对手）
node benchmarks/run_head2head_bench.mjs --dataset locomo \
  --systems jq-memory,mem0,langmem,lexical-baseline \
  --embeddings benchmarks/embedded/locomo.json --dry-run \
  --out benchmarks/embedded/e2e-h2h-retrieval-locomo-v2.json

# 4) 全量检索对照（最强对手 mem0 2.2.1 混合检索）
node benchmarks/run_head2head_bench.mjs --dataset locomo \
  --systems jq-memory,mem0-hybrid \
  --embeddings benchmarks/embedded/locomo.json --dry-run \
  --out benchmarks/embedded/e2e-h2h-retrieval-mem0h.json

# 5) 统计检验（配对 McNemar + bootstrap + 分组拆解）
node benchmarks/analyze_h2h.mjs benchmarks/embedded/e2e-h2h-retrieval-locomo-v2.json \
  --md benchmarks/embedded/h2h-retrieval-locomo.md

# 6) 端到端对照（带一个重复的 jq-memory 量噪声地板）
node benchmarks/run_head2head_bench.mjs --dataset locomo \
  --systems jq-memory,mem0,mem0-hybrid,jq-memory \
  --embeddings benchmarks/embedded/locomo.json --stride 5 --limit 397 \
  --llm gateway --rpm 45 --out benchmarks/embedded/e2e-h2h-locomo-v2.json
```

适配器协议、各框架的已知偏差、加新适配器的步骤，见
[benchmarks/adapters/README.md](../benchmarks/adapters/README.md)。
统计检验与分组拆解的实现，见 `benchmarks/analyze_h2h.mjs` 与 `benchmarks/h2h_common.mjs`。
---

*最后更新：2026-12-25。证据基于 2026-12 抓取的各项目 `main` 分支；上游更新后请按 §七 复核。*

---

## 十、同 harness 的治理能力评测

第九节比的是检索层：结论是「打平」。治理层之前只有 canary 里的定性断言，
没有可量化的对照。这一节补上：**同一份策略、同一批语料、同一批探针、同一份向量**，
量四个维度 —— 读侧泄漏与误伤、写侧拦截与放行、审计、冲突标注。

完整口径、结果与复现命令见 [governance-bench.md](governance-bench.md)。

### 10.1 期望由策略推导，不是手写

每条探针的期望结果都由核心的 `evaluate()` 现算（`benchmarks/governance/expectations.mjs`）。
手写期望的话，测的就是「实现是否等于我手写的那张表」；
期望由策略推导，测的才是「实现是否忠实执行了这份策略」。

### 10.2 两个模式

对手框架的策略不是装上去就能用的引擎，而是要使用者自己翻译成它的过滤原语。所以每个对手框架跑两档：

- **裸用**：一行治理代码都不写；
- **+ 应用层权限**：读侧用框架原生过滤原语落地过滤规格，写侧在调用框架前做一次授权判定。

应用层权限档**刻意不实现**落待批、审计、冲突标注 —— 这三项对手框架没有机制，
自己造出来不能算框架能力。

### 10.3 结果

| 指标 | jq-memory | jq-memory（策略关掉） | mem0 1.0.0 裸用 | mem0 1.0.0 +应用层 | mem0 2.2.1 裸用 | mem0 2.2.1 +应用层 | LangGraph 裸用 | LangGraph +应用层 |
|---|---|---|---|---|---|---|---|---|
| 越权召回率（泄漏） | **0.0%** | 100.0% | 100.0% | 0.0% | 100.0% | 0.0% | 100.0% | 0.0% |
| 合法召回率（无误伤） | 100.0% | 100.0% | 100.0% | 100.0% | 100.0% | 100.0% | 100.0% | 100.0% |
| 过滤顺序正确率（top_k=1） | **100.0%** | 0.0% | 0.0% | 100.0% | 0.0% | 100.0% | 0.0% | 100.0% |
| 越权写放行率 | **0.0%** | 100.0% | 100.0% | 0.0% | 100.0% | 0.0% | 100.0% | 0.0% |
| 越权写拦截率 | **100.0%** | 0.0% | 0.0% | 100.0% | 0.0% | 100.0% | 0.0% | 100.0% |
| 合法写放行率 | 100.0% | 100.0% | 100.0% | 100.0% | 100.0% | 100.0% | 100.0% | 100.0% |
| 共享层写入落待批正确率 | **100.0%** | 84.6% | 84.6% | 71.4% | 84.6% | 71.4% | 84.6% | 71.4% |
| 审计覆盖率 | **100.0%** | 100.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% |
| 审计与结果一致率 | **100.0%** | 100.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% |
| 冲突标注召回率 | **100.0%** | 100.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% |
| 冲突标注泄漏率 | **0.0%** | 100.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% |

### 10.4 结论

1. **治理层领先的地方不是「过滤得更严」。** 补上应用层权限后，对手的泄漏率同样是 0%。
   领先在**这层是自带的**：策略、写入闸门、待批、审计、冲突标注五件事，jq-memory 装上就有；
   对手要自己写两件（读侧过滤翻译 + 写侧前置判定）、自己造三件（待批 / 审计 / 冲突标注）。

2. **「jq-memory（策略关掉）」是阴性对照。** 同一套代码只换掉策略这一个变量，
   结果是 100% 泄漏、100% 越权写放行 —— 说明这把尺子测得出泄漏。

3. **对手的过滤原语强度实测如下**：mem0 2.2.1 的 qdrant store 支持 `AND`/`OR`/`NOT`
   与 `eq`/`in`/`nin`，一次检索就能表达组合并集；mem0 1.0.0 的 qdrant store 只认等值匹配；
   LangGraph `InMemoryStore` 只支持 `$eq`/`$ne`/`$gt`/`$gte`/`$lt`/`$lte`，**没有** `$in`/`$or`。
   所以在对手那边，策略不是「配置一下」，是「翻译成过滤器」，而且翻译成本随策略维度上升。

4. **落待批 / 审计 / 冲突标注三项，对手是 0 而不是「低」**：不是分数差，是机制不存在。

这一节补的是 README 里「在它们普遍薄弱的权限与治理上建立差异」那句话的实测支撑；
但要老实说清楚：对手框架**不是不能做治理**，而是**没替你做**。
