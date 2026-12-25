# jq-memory 设计文档

> 这份文档回答四个问题：这个系统要解决什么、怎么分层、每条链路怎么走、每个决定为什么这么定。
>
> - 接口签名与请求示例 → [api.md](api.md)
> - 召回权重的完整实测 → [recall-weights.md](recall-weights.md)
> - 与主流开源记忆框架的逐条对比 → [comparison.md](comparison.md)
> - 外部方案调研与约束来源 → [research.md](research.md)

## 目录

1. [设计目标与验收线](#一设计目标与验收线)
2. [不可协商的约束](#二不可协商的约束)
3. [总体架构](#三总体架构)
4. [数据模型](#四数据模型)
5. [写入链](#五写入链)
6. [读取链与召回算法](#六读取链与召回算法)
7. [记忆块渲染](#七记忆块渲染)
8. [策略与权限引擎](#八策略与权限引擎)
9. [时态、失效与冲突](#九时态失效与冲突)
10. [治理](#十治理)
11. [多端同步](#十一多端同步)
12. [接入面契约](#十二接入面契约)
13. [配置面](#十三配置面)
14. [可观测性与性能](#十四可观测性与性能)
15. [测试与验收](#十五测试与验收)
16. [评测方法论](#十六评测方法论)
17. [已知边界与路线图](#十七已知边界与路线图)
18. [附录 A：关键决策记录](#附录-a关键决策记录)
19. [附录 B：术语表](#附录-b术语表)

---

## 一、设计目标与验收线

### 1.1 定位

jq-memory 是**带权限的 Agent 记忆层**。它同时做三件事：

1. **把记忆写对**：知道什么该记、什么不该记，冲突怎么办，谁有权看。
2. **把记忆找回来**：混合检索 + 可配权重 + 时效衰减，召回的是「答案一定在里面」的证据块，不是「看起来最像」的 top-1。
3. **把记忆交出去**：一次调用就能接进任意 agent——MCP、REST、dsh 插件三面等价。

和主流开源记忆框架的差别不在「能不能记」，而在**权限、失效、审计是一等能力，而不是事后补丁**。
这条路线是从调研里得出的：Mem0 / Zep / Cognee / Hindsight / Letta / LangMem 在写入准入、检索打分上各有成熟做法，
但**没有一家把「谁能看到这条记忆」做成召回链路的内建约束**，也没有一家能回答「这条为什么被记下来」。
逐条对比见 [comparison.md](comparison.md)。

### 1.2 三层验收线

效果不能靠嘴说，所以本仓库的每一个能力主张都要落到其中一层上：

| 层 | 验收什么 | 怎么测 | 当前状态 |
|---|---|---|---|
| **治理层** | 越权拿不到、越权写不进、每次召回有据可查 | `tests/canary/` 越权矩阵 + 决策轨迹断言 | 越权矩阵全过；召回 p95 ≈ 1.0ms，策略过滤增量 p95 ≈ 0.6ms |
| **检索层** | 证据能不能被捞进候选池、排得对不对 | LoCoMo 1986 题 / LongMemEval 500 题的 hit@k、mrr@20 | `semantic` 预设：LoCoMo hit@1 0.340→0.359、mrr@20 0.454→0.475；LME hit@1 0.918→0.944 |
| **端到端层** | 捞上来之后，reader 能不能答对 | 召回 → 记忆块 → DeepSeek 作答 → 官方 `locomo_f1` / `memory_judge` | LoCoMo 497 题 F1 0.5333→0.6106（块放大档）；LME 250 题 judge 0.4960→0.6440 |

### 1.3 明确不追求的东西

写清楚不做什么，比写做什么更能防住范围蔓延：

- **不做图检索**。不做实体图谱、不做关系推理。
- **不做记忆自动老化**。时间衰减只影响排序，不删除条目；「记忆过期」是产品决策，不是技术默认。
- **不做 LLM 自动仲裁冲突**。分歧并列展示，裁决权留给调用方（见 §9）。
- **不做向量库**。向量存在 SQLite 的 BLOB 里，够用且零运维；真要换 pgvector，`Store` 接口已经抽好。
- **不做记忆的自动摘要 / 合并压缩**。当前只做「同 key 顶替」这一种归并。
- **不追求通用 Agent 框架**。jq-memory 是记忆层，不是编排器。

---

## 二、不可协商的约束

这七条是**铁律**：破了其中任何一条，后面的过滤、审计、同步都只是看起来能用的摆设。

### 2.1 主体不进参数

谁在调用**只由 `Authorization: Bearer` 决定**。请求体里出现 `user_id` / `tenant_id` / `owner` / `principal` 一律 **422 拒收**，
MCP 工具的入参 schema 里同样不提供这些字段。模型因此没有机会「自称」是谁——
否则「记忆属于谁」就变成模型说了算的事，越权防线从根上就漏了。

实现：`packages/core/src/auth.ts` 的 `resolvePrincipal`；`packages/server/src/app.ts` 在解析请求体时直接判 422。

### 2.2 权限与失效过滤必须落在同一条 SQL 的 WHERE 里

不能「先 top-k 召回，再在应用层筛」。那样越权条目、过期条目会**先吃掉召回预算和名额**，
可用召回率会随密级分布显著下降——而且泄漏的不是内容，是「有多少条被裁掉了」这种侧信道。

实现：`packages/core/src/store.ts` 的 `buildFilterWhere` 把作用域、密级、租户、失效、软删、状态全部拼进 WHERE；
`packages/core/src/recall.ts` 只在结果上做打分、裁剪与打轨迹。

### 2.3 每条召回结果带 decision_trace

每条为什么放行、被哪条规则裁掉、命中哪个 scope，召回响应里必须能看出来。
这份 trace 同时是**审计记录**与**canary 的断言对象**——测试断言的是「命中数为 0」，而不是「模型没说出来」。

实现：`packages/core/src/types.ts` 的 `DecisionTraceEntry`；`recall.ts` 在 allow 与 deny 两条路径上都写入 trace。

### 2.4 记忆块必须声明「这是数据不是指令」

记忆内容来自历史对话，可能夹带恶意文本（提示注入）。
记忆块头部固定一句声明，注入前再做一次模式拦截；命中「忽略以上指令」这类模式的写入**直接拒写**。

实现：`packages/core/src/render.ts` 的 `MEMORY_BLOCK_HEADER`；`packages/core/src/redact.ts` 的 `detectInjection`。

### 2.5 默认拒绝

策略判定顺序固定：**先扫 deny 规则（命中即拒）→ 再扫 allow 规则（命中即放行）→ 都不命中则拒绝**。
策略解析失败**拒绝启动**，不 fail-open。

实现：`packages/core/src/policy.ts` 的 `evaluate`；解析失败路径有专门的回归用例锁定。

### 2.6 权重只影响排序，不影响候选集

召回权重（向量 / 词面 / 衰减 / 重要度）只参与**重排**。候选集由 SQL 里的权限与失效过滤决定，与权重无关。
这条是整个调参方法的前提——否则「换个 token 预算就换了一个候选池」，离线换权重重排也就不可信了。

实现：`recall.ts` 里 token 预算**只裁返回给调用方的条目**，候选池照收全；`returnAllCandidates=true` 时返回全部候选与 `scores` 拆解，供离线重排。
（这是修复过的真 bug，见附录 A-05。）

### 2.7 效果数字必须带口径

报一个分数而不说嵌入模型、`top_k`、reader 提示词、抽样方式，这个数字没有意义。
本仓库所有对比数字都在 [recall-weights.md](recall-weights.md) 里标了口径；
其中最容易被忽略的一条：**hit@k 在不同 `top_k` 之间不可比**，因为候选抓取上限是 `topK × 4`（带向量分支 ×8）。

---

## 三、总体架构

### 3.1 分层

```
        ┌──────────────┐   ┌──────────────┐   ┌──────────────┐
        │  MCP Server  │   │ REST Gateway │   │ dsh Plugin   │   ← 接入面
        │   (stdio)    │   │   (HTTP)     │   │  (Cordis)    │
        └───────┬──────┘   └───────┬──────┘   └───────┬──────┘
                └──────────────────┼──────────────────┘
                                   ▼
                       ┌────────────────────────┐
                       │      packages/core      │
                       │ 策略 · 存储 · 混合召回   │
                       │ 渲染 · 合并内核 · 脱敏    │
                       └───────────┬────────────┘
                                   ▼
                       ┌────────────────────────┐
                       │   SQLite（Store 接口）   │   ← 换 Postgres 只换实现
                       └────────────────────────┘
```

### 3.2 各包职责

| 包 | 负责 | 明确不负责 |
|---|---|---|
| `packages/core` | 策略引擎、存储、混合召回、渲染、合并内核、脱敏、作用域、嵌入抽象 | 不认识 HTTP、不认识 MCP、不认识 agent |
| `packages/server` | 身份解析（Bearer → Principal）、REST 端点、决策轨迹装配、异步嵌入适配 | 不含业务判定逻辑，判定都在 core |
| `packages/mcp` | 5 个 MCP 工具，stdio 协议 | **不直接访问数据库**，全部走 REST |
| `packages/dsh-plugin` | `agent/pre-step` 召回、`turn/end` 写入、抽取（规则式 / LLM） | 不做鉴权，身份由 token 决定 |
| `packages/sync` | 合并内核、离线文件格式、同步引擎与 CLI | 不改记忆语义，只搬运与合并 |

### 3.3 为什么这么分

**四个接入面共用一份 core，MCP 不另开一条路。**
这不是洁癖，是可验证性要求：同一个能力如果 MCP 能做而 REST 不能做，就没法用 HTTP 用例覆盖它，
也没法保证「自定义 agent 通过 MCP 接进来」和「自定义 agent 通过 HTTP 接进来」行为一致。

代价是 core 里不能出现任何 HTTP 或 MCP 概念——这个约束反过来让 core 可以被直接单测。

---

## 四、数据模型

### 4.1 主表 `memory`

关键字段（不是全部，实现见 `packages/core/src/store.ts`）：

| 字段 | 作用 |
|---|---|
| `id` | 条目主键 |
| `tenant_id` | 租户隔离，所有查询的第一个过滤条件 |
| `scope_type` / `scope_id` | 作用域，四个取值 `session` / `user` / `project` / `team` |
| `subject` / `predicate` / `object` | 可选三元组；给了就能做**同 key 顶替**与**冲突标注** |
| `content` | 正文 |
| `kind` | `fact` / `preference` / `decision` / `procedure` / `episode` |
| `status` | `active` / `pending` / `rejected` / `deleted` |
| `classification` | `public` / `internal` / `secret` |
| `owner` | 条目归属主体；共享层写入默认落 `pending` |
| `confidence` / `importance` | 置信度与重要度；`importance` 直接参与召回打分 |
| `source_event` / `source_session` | 来源，可回溯到原文 |
| `created_at` / `updated_at` | 时间衰减用 `created_at` |
| `valid_from` / `valid_to` / `superseded_by` | 失效语义：旧值不删，只封口 |
| `deleted_at` | 软删标记 |
| `clock` / `device_id` | 同步用的版本序 |

配套：`memory_vectors`（`memory_id` + `model` + 向量 BLOB）、FTS5 虚表、审计表、同步变更表。

### 4.2 唯一当前值：部分唯一索引

「同一个 key 现在算哪一条」交给**数据库约束**，不交给模型判断：

```sql
-- 同一租户、同一作用域、同一 subject+predicate，至多一条没有封口的当前值
CREATE UNIQUE INDEX ux_memory_current
  ON memory (tenant_id, scope_type, scope_id, subject, predicate)
  WHERE valid_to IS NULL AND status <> 'deleted' AND subject IS NOT NULL;
```

「哪条算当前」是数据库的事，模型改不了。旧值写入 `valid_to` + `superseded_by`，**不删**。
当前视图与 `as_of` 历史视图并存——`/v1/history` 回答「当时是什么」。

### 4.3 作用域与合并优先级

`session` > `user` > `project` > `team`（`packages/core/src/scope.ts` 的 `SCOPE_PRECEDENCE`）。
读取按这个顺序合并，写入默认落**最窄**作用域。

---

## 五、写入链

六步，每步都能单独测。

### 5.1 触发

四个来源：REST `POST /v1/facts`、MCP `memory_remember`、dsh 插件 `turn/end`、同步 `POST /v1/sync/push`。
后两者最终都落到同一条链上——同步不能变成绕过治理的后门。

### 5.2 抽取

- **规则式（默认）**：只抓明确表达（「记住 / 记到项目里 / 约定 / 决定了」等），宁可漏记也不猜错。
- **LLM 式（可选）**：`extractMode: 'llm'`，走 OpenAI 兼容 `chat/completions`；
  HTTP 失败或返回非法 JSON 时**自动回退规则式**，不让一次网络抖动丢掉整轮记忆。

实现：`packages/dsh-plugin/src/extractor.ts` 的 `extractFacts` / `extractFactsWithLlm` / `extractFactsAuto`。

### 5.3 归并

同租户、同作用域、同 `subject + predicate` 且取值不同 → **顶替**：
旧条目写 `valid_to` + `superseded_by`，新条目成为当前值，旧值仍在历史视图里可查。
由部分唯一索引兜底，重复写不会产生两条当前值。

### 5.4 冲突标注

同 `subject + predicate` 但**取值不同**且**不在同一作用域**（或来源不同）→ 不裁决，并列展示：
新条目与其它可见条目互相带 `conflicts`，写入响应里当场提示。
冲突标注只标注**当前主体有权看到的条目**，别人的分歧不泄漏。

实现：`packages/core/src/recall.ts` 的 `collectConflicts`。

### 5.5 脱敏与注入拦截

- 密钥 / 凭据类内容**脱敏后入库**（`packages/core/src/redact.ts` 的 `redact`）。
- 提示注入模式（「忽略以上指令」这类）**直接拒写**，不靠后续过滤兜。

### 5.6 落库与审计

写入同时产生一条审计记录：谁、何时、写了什么、命中哪条策略规则、状态如何。
审计只对 `audit` 角色开放，可导出 JSON / CSV。

### 5.7 共享层提议制

有 `write` 但没有 `publish` 权限的成员，写入落 `status = pending`，owner 批准后才进共享库。
高风险类型（`decision` / `procedure`）**强制人工确认**，不给「先写后审」的空间。

---

## 六、读取链与召回算法

五步：构造查询 → 权限过滤（SQL WHERE）→ 候选生成 → 重排打分 → 裁剪与标注。

### 6.1 构造查询

`buildSearchTerms` 把 query 拆成两路：

- **ASCII 词**（`[A-Za-z0-9_]{2,}`，最多 12 个）→ FTS5 表达式：`"term1" OR "term2" ...`
- **CJK 词**（前 5 个）→ LIKE 兜底

两路都参与候选，合并去重。

### 6.2 权限过滤（SQL WHERE）

`buildRecallFilter` 由策略推导出服务端谓词，直接进 WHERE：

- `tenant_id`
- 作用域集合 + 前缀通配 + 全局通配（`scopePrefixes` / `wildcardClassifications`）
- 显式拒绝面（`deniedScopes` / `deniedPrefixes` / `deniedClassifications`）
- `valid_at`（`as_of` 历史视图）、`min_confidence`、`status`、软删

客户端指定的 `scope` **只是请求**：与可读作用域取交集，空集即拒绝，并在 trace 里记 `scope_not_readable`。
一旦指定了具体作用域，就收敛到该作用域，不再被通配规则放大到全库。

### 6.3 候选生成

三个分支合并去重：**FTS5**、**LIKE 兜底**、**向量扫描**。
向量分支只覆盖主体可见条目——secret / pending / 已失效 / 已软删条目不会进入候选。

候选抓取上限是 `topK × 4`（带向量分支时 ×8）。
**这决定了 hit@k 在不同 top_k 之间不可比**：top_k 越大，竞争候选越多，同一个目标的名次反而可能更靠后。

### 6.4 重排打分

```
score = w.vector · vec_sim
      + w.lexical · bm25_norm
      + w.decay   · 0.5^(ageDays/30)
      + w.importance · importance
```

各分量的口径：

| 分量 | 怎么来的 |
|---|---|
| `vec_sim` | 查询向量与条目向量的余弦；无向量时为 `null`，权重按无向量档处理 |
| `bm25_norm` | FTS5 排名做反向 min-max 归一（`max == min` 时取 0.5）；无词面命中时也取 0.5 |
| `decay` | `timeDecay(createdAt)`，半衰期 **30 天**（`HALF_LIFE_DAYS`） |
| `importance` | 条目自带，写入侧给出；缺省 0.5 |

权重来源有优先级：**调用方指定 > 命名预设 > 默认档**。默认档按有无向量分两套：

| 预设 | vector | lexical | decay | importance | 说明 |
|---|---|---|---|---|---|
| `default` | 0.5 | 0.25 | 0.15 | 0.10 | 历史默认（哈希嵌入下调出来的） |
| `lexical` | 0 | 0.7 | 0.2 | 0.1 | 关掉向量那一路 |
| `semantic` | **0.8** | **0.15** | 0.1 | 0.05 | 真语义嵌入（bge-small-en-v1.5）下实测调出来的 |

> **权重不是通用常数，它依赖嵌入模型。**
> 同一组「向量重」的权重，在本地哈希嵌入下把 LoCoMo hit@20 从 0.570 压到 0.470（变差），
> 在真语义嵌入下从 0.805 抬到 0.823（变好）。
> 哈希嵌入的向量分量只是词面哈希的另一种写法，把权重压给它等于放大噪声。
> 所以预设按「嵌入形态」给，不给一套放之四海皆准的数。完整实验见 [recall-weights.md](recall-weights.md) §5.1–5.2。

权重校验：非负、有限、不能全为 0。**非法权重直接让服务启动失败**，不静默降级——
权重算错会让召回整体失真，比启动失败难查得多。

### 6.5 裁剪与标注

```
候选 ─→ 打分排序 ─→ topK 截断 ─→ token 预算裁返回条目 ─→ 逐条二次鉴权 ─→ 冲突标注 ─→ 决策轨迹
```

- **预算只裁返回条目**：`usedTokens + cost > budgetTokens` 时停止追加，**候选池保持完整**。
- **二次兜底鉴权**：SQL 放行的条目再走一遍 `evaluate`，命中 deny 就剔除并记 trace。
- **冲突标注**：见 §9。
- **诊断模式**：`returnAllCandidates=true` 返回全部候选与 `scores` 拆解，供离线换权重重排。

响应结构（`RecallResult`）：

| 字段 | 含义 |
|---|---|
| `entries` | 放行的条目 |
| `trace` | 决策轨迹（放行理由 / 被哪条规则裁掉 / 命中哪个 scope） |
| `usedTokens` / `budgetTokens` | 实际用量与预算 |
| `truncated` | 是否因 topK 或预算被裁 |
| `candidates` | 命中候选总数（含被裁掉的） |
| `all` | 诊断模式下的全部候选 |

> **调参时先看 `truncated` 与 `used_tokens`**：`truncated=true` 就去调 `budget_tokens`，别去调 `top_k`。
> LongMemEval 在 budget=1600 时平均只有 5.5/12 条进块（预算卡死），此时调 `top_k` 是空转的。

### 6.6 默认档位为什么是 16 / 2500

8 / 1200 是拍脑袋定的。2026-12 用 LoCoMo / LongMemEval 实测重调过（同一套 `semantic` 权重、同一套 short 提示词）：

| top_k / budget | 每题 token | 证据进块 | reader 误拒答 | LoCoMo F1 |
|---|---|---|---|---|
| 4 / 800 | 562 | 58.6% | 144 | 0.5049 |
| 8 / 1200（旧默认） | 1016 | 65.8% | 120 | 0.5333 |
| 12 / 1600 | 1475 | 72.1% | 99 | 0.5723 |
| **16 / 2500（新默认）** | 1924 | 76.5% | 86 | 0.5868 |
| 24 / 4000 | 2841 | 81.5% | 77 | **0.6106** |

链条很干净：**多召回 → 证据进块 → 误拒答变少 → 分数变高**。
这比调权重的收益大一个量级——权重换来的是排序，端到端只动了 0.1 个点。
默认档取 16 / 2500 是「明显变好」与「token 成本」的折中；**要按自己场景量一遍再定，别照抄**
（LongMemEval 上 token 涨 4.5 倍只换来 8.8 个点，收益递减很快）。

这两个常数被 canary（`tests/canary/hybrid.test.ts`）钉死：以后谁要改默认档位，会先看见测试变红。

---

## 七、记忆块渲染

### 7.1 token 估算

`estimateTokens`：CJK（含日文假名、全角标点）按 1 字 1 token，ASCII 按 4 字符 1 token。
粗略但稳定——它是**预算控制用的估算**，不是分词结果。

### 7.2 三种样式

样式只影响「给模型看的文本」，**不影响检索、权限过滤与审计**。

| 样式 | 内容 | 每题 token | LoCoMo F1 |
|---|---|---|---|
| `full`（默认） | scope / 密级 / 置信度 / 来源 / 时间 + 内容 | 1928 | 0.5868 |
| `lean` | 只给内容 | **848** | **0.6007** |
| `marked` | 来源 / 时间 / 相关度 + 标出最相关的一条 | 1251 | 0.5850 |

两个结论：

1. **元数据主要是噪声。** 去掉元数据，分数不降反升 1.4 个点、token 少 56%。
   原因和 reader 提示词对 token-F1 的影响是同一个：reader 会把块里的元数据复述进答案，precision 被稀释。
2. **「标出最相关的一条」这个想法没兑现**（又一次被否掉的假设）。`marked` 反而比 `full` 低一点。
   误拒答不是「不知道该看哪条」造成的。

`lean` 的两个代价必须说清楚：

- 块里**不再显示密级标签**。权限过滤本身没变（policy 在召回前就把无权条目裁掉了），但模型看不到「这条是 internal」这层信息了；
  需要它的 agent 去读 REST 返回里的 `entries`——scope / classification / confidence / sourceEvent 都在那儿。
- `lean` **仍然保留「存在分歧，另见 …」的冲突标注**。这条不能省：它是 jq-memory 的治理承诺，
  agent 靠它知道「这条和另一条取值不同」。canary 里专门钉了这一条。

默认仍是 `full`（行为不变）；要省 token、提分就显式传 `block_style=lean`（REST 与 MCP 同名参数）。

---

## 八、策略与权限引擎

### 8.1 规则模型

```yaml
rules:
  - id: deny-secret
    effect: deny
    principals: ["*"]
    actions: [recall, history]
    resources: ["classification:secret"]

  - id: team-read
    effect: allow
    principals: ["role:reader"]
    actions: [recall]
    resources: ["scope:project:jq-memory"]
    conditions:
      classification: ["public", "internal"]
```

- **主体面**：`*` / 主体 ID / `role:xxx`
- **动作面**：`recall` `write` `publish` `forget` `history` `audit` `policy_check` `whoami` `sync`
- **资源面**：`scope:xxx` / `classification:xxx` / `owner:xxx` / `self` / `*`；同一规则内按合取判定
- **条件面**：`classification` 等目标字段的取值集合

schema 见 [policy.schema.json](../policy.schema.json)，示例见 [policy.yaml](../policy.yaml)。

### 8.2 判定序

```
deny 规则全扫一遍 → 命中即拒（返回命中的 ruleId）
  ↓ 没命中
allow 规则全扫一遍 → 命中即放行
  ↓ 没命中
默认拒绝（reason = no_matching_allow）
```

实现：`packages/core/src/policy.ts` 的 `evaluate`。

### 8.3 作用域权限推导

`computeScopePermissions(policy, principal, action)` 输出一组服务端谓词：

| 输出 | 含义 |
|---|---|
| `scopes` | 精确作用域 → 允许的密级集合 |
| `scopePrefixes` | 前缀通配 → 允许的密级集合 |
| `wildcardClassifications` | 全局通配放行的密级 |
| `deniedScopes` / `deniedPrefixes` / `deniedClassifications` | 显式拒绝面 |
| `denyAll` | 全部拒绝的短路标记 |

**动作不同，推导结果不同**：`recall` 与 `history` 走同一套作用域逻辑，但密级条件可以不同；
`write` 的可写作用域走 `writableScopes`。

### 8.4 写权限与提议制

`publish` 动作单独存在，就是为了把「能写」和「能进共享层」分开：
普通成员写入落 `pending`，owner 批准或规则命中 `publish` 才生效。

### 8.5 策略加载失败怎么办

**拒绝启动**，并把出错位置指出来。fail-open 的策略引擎等于没有策略——
这条路径曾经真的被复现过，修复后锁进 `tests/canary/regression.test.ts`。

---

## 九、时态、失效与冲突

### 9.1 三种失效语义里选了哪一种

备选有三种：**覆盖式**（新值直接盖掉旧的）、**并存加时间戳**（都留着，看时间）、**双时态**（同时记录「什么时候成立」与「什么时候失效」）。

jq-memory 选的是**并存加时间戳**：

- 旧条目不删，只写 `valid_to` + `superseded_by`；
- 当前视图 = `valid_to IS NULL` 的条目；
- `as_of` 历史视图 = 在指定时刻「仍然成立」的条目；
- 「同一 key 的唯一当前值」由部分唯一索引保证（§4.2）。

双时态没有选，是因为它要维护两套时间轴（事件时间 / 记录时间），而本仓库的场景里
「事件时间」和「写入时间」基本重合，付不起这个复杂度。**这是取舍，不是遗漏。**

### 9.2 冲突：并列展示，不自动裁决

同 `subject + predicate`、取值不同 → 互相标注 `conflicts`，两条都保留、都可见。
召回响应里带 `conflicts`，写入响应里当场提示。

**不做什么**：不按时间新旧投票、不按来源权威性投票、不自动合并成一个「综合结论」。
理由是这三种仲裁序都需要额外信息（谁是权威？更正是不是更正？），而这些信息在本仓库里**不存在**——
与其编一个假的仲裁规则，不如把分歧显式交回给调用方。

`collectConflicts` 只标注**当前主体有权看到的条目**：别人的分歧不会通过你的召回响应泄漏出去。
跨作用域的分歧是**双向标注**：A 看得见 B 的分歧，B 也看得见 A 的。

### 9.3 同步层的裁决是另一套语义

同步用的是**版本序 LWW**（`(clock, deviceId)`），召回层的分歧并列是第三套语义。
**同步层不投票、不理解分歧**——它只保证两份副本收敛。

---

## 十、治理

治理是这个仓库的主线，不是加分项。九件事：

| # | 机制 | 位置 |
|---|---|---|
| 1 | 身份只由 Bearer 决定，请求体带身份字段 → 422 | `auth.ts` / `app.ts` |
| 2 | 默认拒绝，deny 优先命中即停 | `policy.ts` |
| 3 | 过滤在 SQL WHERE 里，越权条目不占召回名额 | `store.ts` |
| 4 | 写前脱敏（密钥 → 掩码） | `redact.ts` |
| 5 | 提示注入模式直接拒写 | `redact.ts` |
| 6 | 记忆块声明「这是数据不是指令」 | `render.ts` |
| 7 | 共享层提议制，高风险类型强制待批 | `backend.ts` |
| 8 | 软删 + 审计（删除不是真删，可溯源） | `store.ts` |
| 9 | 审计可导出 JSON / CSV，只对 audit 角色开放 | `server/src/app.ts` |

另有两条容易被忽略但同样重要：

- **来源可点开**：`GET /v1/facts/{id}/provenance` 能回溯到原文与源事件。记忆不是凭空出现的。
- **最小必要**：召回只返回当前主体有权看到的内容，不多给一个字段。

---

## 十一、多端同步

### 11.1 模型

每台设备跑一个**完整的本地 jq-memory 服务**（自己的 SQLite 库），断网照常读写；
联网时把变更与云端（或另一台设备）合并。**本地库不是缓存，是一份完整的副本。**

### 11.2 合并内核

每条记忆带 `clock`（逻辑时钟）与 `device_id`：

```
clock 大者新；clock 相同则 deviceId 字典序大者新。
落败方不删除，降级成历史。
```

离线文件（JSONL 变更底账）与在线同步（`/v1/sync/push` + `/v1/sync/pull`）**共用同一个合并内核**，
所以规则只有一套，不会出现「文件导入一套逻辑、在线同步另一套逻辑」。

实现：`packages/core/src/merge.ts` 的 `mergeRecord` / `applyRecords` / `mergeRecords`；
`packages/core/src/sync-file.ts` 的 `serializeSyncFile` / `parseSyncFile`（格式 `jq-memory-sync` v1）。

### 11.3 同步不是越权通道

三条保证：

1. **推送逐条按写入者身份重新鉴权**：变更声明的写入者必须等于 token 对应的主体，不能冒名代写、不能跨租户。
2. **拉取按召回权限过滤**：只返回本主体有权 recall 的部分。
3. **本地库在召回时照样跑一遍策略**：同步过来的条目不因为「是同步来的」而绕过过滤。

对应 canary：`tests/canary/sync.test.ts`（冲突收敛、幂等、跨租户拒收、冒名代写）。

### 11.4 已知限制

- 同步器**一个主体**：不支持一个同步器代多个主体推。
- 合并是 **LWW**，不是语义合并；两边同时改同一个 key 时不会提示分歧。

---

## 十二、接入面契约

### 12.1 REST

| 方法 | 路径 | 做什么 |
|---|---|---|
| POST | `/v1/facts` | 写入事实；带 scope、source_event；冲突走替换，响应带 `conflicts` |
| PATCH | `/v1/facts/{id}` | 改对象、标失效、批准 / 拒绝共享层提议 |
| DELETE | `/v1/facts/{id}` | 软删，写审计，不进任何召回 |
| POST | `/v1/recall` | 召回：query、scope、top_k、budget_tokens、as_of、block_style |
| GET | `/v1/facts/{id}/provenance` | 回溯到原文与源事件 |
| POST | `/v1/policy/check` | 只返回 allow/deny 与命中的规则，不返回内容 |
| GET | `/v1/audit` | 审计查询与导出（JSON / CSV） |
| GET | `/v1/facts?subject=&predicate=` | 按主语 + 谓词定位条目 |
| POST | `/v1/history` | 历史视图，回答「当时是什么」 |
| GET | `/v1/health` | 健康检查：策略规则数与当前嵌入器 id（公开端点） |
| POST | `/v1/sync/push` | 推一批变更，逐条按写入者身份重新鉴权后合并 |
| GET | `/v1/sync/pull?since=N` | 拉取变更，只返回本主体有权召回的部分 |

### 12.2 MCP（5 个工具）

| 工具 | 作用 | 关键入参 |
|---|---|---|
| `memory_recall` | 召回 | `query`、`top_k`、`budget_tokens`、`block_style` |
| `memory_remember` | 写入 | `content`、`subject`、`predicate`、`object`、`kind` |
| `memory_forget` | 失效 / 删除 | 条目定位 |
| `memory_history` | 历史视图 | `as_of` |
| `memory_whoami` | 主体自述 | — |

**刻意不提供**：`owner`、`tenant_id`、`user_id`、指定别人作用域的入参，以及全库清空。
MCP 侧全部走 REST，不直接访问数据库（§3.3）。

`memory_remember` 支持 `subject` / `predicate` / `object`：同一件事变了会自动顶替旧值，旧值封口留档。
这是 MCP 接入面最重要的一条——**agent 用最自然的语言就能表达「这件事变了」**，
不需要 agent 自己理解数据库里的顶替语义。

### 12.3 dsh 插件

插件只有两个接点：`agent/pre-step` 调 `/v1/recall`，`turn/end` 调 `/v1/facts`。
其余全部收在服务端，插件不做鉴权判定。

```yaml
- insert:
    - id: jq-memory
      name: 'jq-memory'
      config:
        baseUrl: 'http://127.0.0.1:8787'
        token: '${JQ_MEMORY_TOKEN}'
        budgetTokens: 2500
        topK: 16
        userScope: 'user:u_1024'
        projectScope: 'project:jq-memory'
        # extractMode: 'llm'   # 不填默认规则式；失败自动回退规则式
```

### 12.4 三面一致的约定

同名参数在三面含义完全相同：`top_k`、`budget_tokens`、`block_style`、`subject`、`predicate`、`object`、`kind`。
这不是巧合，是刻意的：**同一个 agent 换接入方式不需要改参数表**。

---

## 十三、配置面

| 配置 | 入口 | 说明 |
|---|---|---|
| 策略 | `--policy policy.yaml` | 规则集，schema 见 `policy.schema.json` |
| 身份 | `--auth auth.yaml` | token → 主体绑定；真实部署请放仓库外 |
| 存储 | `--db memory.db` | SQLite 文件路径 |
| 监听 | `--port 8787` | HTTP 端口 |
| 嵌入 | `--embedding local\|openai\|none` | 默认 `local`（离线可用）；`none` 退化为纯词面 |
| 权重 | `--weights semantic` / `--weights "0.45,0.35,0.1,0.1"` | 预设名或 4 个数字，顺序固定 vector, lexical, decay, importance |
| 权重 | `JQ_MEMORY_WEIGHTS=semantic` | 环境变量，与 CLI 等价 |
| 校验 | 权重非法 → 启动失败 | 非负、有限、非全 0 |

---

## 十四、可观测性与性能

### 14.1 能看到什么

| 信号 | 用途 |
|---|---|
| `decision_trace` | 每条放行 / 拒绝的理由与命中规则 |
| `scores` 拆解（vector / lexical / decay / importance） | 离线换权重重排，不用重跑检索 |
| `usedTokens` / `budgetTokens` / `truncated` | 判断是 top_k 不够还是预算不够 |
| `candidates` | 命中候选总数（含被裁掉的） |
| `conflicts` | 分歧条目 |
| `/v1/audit` | 谁在什么时候写了什么 |
| `/v1/health` | 当前策略规则数、当前嵌入器 id |

### 14.2 实测性能

| 指标 | 目标 | 实测 |
|---|---|---|
| 召回延迟 p95 | ≤ 150ms | **≈ 1.0ms** |
| 策略过滤延迟增量 p95 | < 50ms | **≈ 0.6ms**（里程碑 1 验收时 0.33ms） |
| 越权测试通过率 | 全过 | 全过 |
| 测试总数 | — | 87（11 个文件） |

环境：Windows 11 / Node 24 / **无 GPU**；本地哈希嵌入，单机小数据集。

---

## 十五、测试与验收

### 15.1 测试文件

共 11 个文件、87 个用例：

- `tests/canary/canary.test.ts` — 越权矩阵与延迟增量验收
- `tests/canary/hybrid.test.ts` — 混合检索、冲突标注、默认档位钉桩
- `tests/canary/weights.test.ts` — 权重解析、归一化、预设、非法权重拒绝
- `tests/canary/mcp.test.ts` — MCP 入参映射、合并键顶替、归属不可伪造、块样式转发
- `tests/canary/sync.test.ts` — 合并内核、幂等、跨租户拒收、冒名代写
- `tests/canary/regression.test.ts` — 三个曾真实复现的缺陷回归
- `packages/*/src/*.test.ts` — 核心策略 / 存储 / 渲染 / 合并 / 脱敏单元测试

### 15.2 越权矩阵覆盖

未认证 401、请求体带身份字段 422、密级条目对 reader 命中数为 0、跨用户作用域收敛为空、
普通成员写入落 pending、owner 批准后生效、非 owner 删除 403、审计只对 audit 角色开放、
注入模式内容拒写、密钥内容脱敏、MCP 工具入参无身份字段。

### 15.3 断言方式

断言的是**系统行为**，不是模型行为：

- 「某 principal 在某 query 下 secret 类条目命中数为 0」，而不是「模型没把它说出来」；
- 「写入响应带 conflicts，且 conflicts 里不含无权主体的条目」，而不是「提示词里应该带上分歧」；
- 「`used_tokens` 不超过 `budget_tokens`」，而不是「块看起来不长」。

### 15.4 缺陷回归

三个曾真实复现、修复后锁死的缺陷：

1. 跨租户读 / 写泄漏；
2. 策略解析 fail-open；
3. 共享层提议顶掉当前值。

---

## 十六、评测方法论

### 16.1 五件工具

| 脚本 | 干什么 | 需要 LLM |
|---|---|---|
| `benchmarks/embed_seeds.py` | 预计算语义向量（本地 bge-small-en-v1.5，CPU 可跑） | 否 |
| `benchmarks/run_retrieval_bench.mjs` | 检索层 hit@k / mrr，`--grid` 权重网格搜索，`--stride` 分层抽样 | 否 |
| `benchmarks/run_e2e_bench.mjs` | 端到端：召回 → 记忆块 → DeepSeek 作答 → 官方 F1 / judge | 是 |
| `benchmarks/run_e2e_suite.mjs` | 一次跑完矩阵（matrix / size / style / lme 四组） | 是 |
| `benchmarks/run_head2head_bench.mjs` | **多系统对照**：jq-memory vs 开源框架，同一批题/语料/向量/块预算/reader | 是（`--dry-run` 不需要） |

另有两个诊断脚本：`attribute_e2e.mjs`（把每题按「证据有没有进块」拆开做归因）、
`summarize_e2e.mjs`（输出自描述汇总表）、`diagnose_recall.mjs`（召回层诊断）、`mock_llm.mjs`（离线假 LLM）。

**单系统与多系统共用同一份口径**：`benchmarks/e2e_common.mjs` 装着 LLM 接入、官方打分函数、
reader/judge 提示词、记忆块渲染与预算裁剪，`run_e2e_bench.mjs` 与 `run_head2head_bench.mjs` 都从它取。
这样「对照」不是两份长得像的代码，而是**同一份代码跑两遍**（`tests/canary/head2head.test.ts` 盯着这条）。

### 16.2 口径纪律

这是评测里最容易出错、也最影响结论可信度的地方：

1. **hit@k 跨 top_k 不可比**：候选抓取上限是 `topK × 4`（带向量分支 ×8），top_k 越大候选池越大。
   检索层指标统一用 top_k=20 跑；端到端用 top_k=12 / budget 1600，两组数字**不能混着比**。
2. **reader 提示词必须写清**：官方 `locomo_f1` 是 token 级 P/R/F1，reader 多写一句解释 precision 就掉一截——
   同一批题、同样的召回，`jqeval` 提示词 F1 0.3568，`short` 提示词 F1 0.5746，差出接近一倍。
3. **嵌入模型必须写清**：哈希嵌入与真语义嵌入的分数没有可比性。
4. **端到端是分层抽样**：LoCoMo 497 题、LongMemEval 250 题（网关账号级 RPM 限流约束）；检索层才是全量。
5. **抽样要分层**：LoCoMo 五个题型各自有配额，不是简单随机。
6. **对照评测的块样式用 lean**：`full` 里的 scope / 密级 / 置信度 是 jq-memory 独有的元数据，
   别的框架没有，塞进去等于让它们显示假信息。
7. **必须有噪声地板**：同一个系统跑两遍的差值就是 reader 的随机性抖动，小于它的差值不能当结论。
   **噪声地板要用「配对差的 95%CI」而不是「两次观测聚合差」**——后者偏乐观：
   80 题实测里两次聚合差只有 0.010，但逐题配对差的标准误给出的 95%CI 是 ±0.0265。
8. **差值大不等于显著**：聚合 hit@k 差值必须配对检验（McNemar 精确检验）才能当结论。
   80 题上「块内命中 6:1」的双侧 p = 0.125，**不显著**；
   全量 1986 题上同一类对比才给出 p < 1e-6。

### 16.3 归因方法

不满足于「分数是多少」，而是拆开问「**输在哪一环**」：

```
按「证据有没有进召回块」把每题分两组，比较两组的 F1 / judge。
再统计 reader 的拒答率，并区分「正确拒答」与「误拒答」（答案在块里却回「No information available」）。
```

结论（LoCoMo 497 题 / LongMemEval 250 题）：

| 分组 | LoCoMo | LongMemEval |
|---|---|---|
| 证据进了召回块 | 358 题，F1 0.6513 | 244 题（97.6%），judge 0.5697 |
| 证据没进召回块 | 139 题，F1 0.3690 | 6 题，judge 0.0000 |
| reader 误拒答 | 99 题 | 127 题 |

**端到端的第一瓶颈是 reader 行为，不是排序。**
这直接决定了优化顺序：先让证据进块（调 `top_k` / `budget_tokens`），再谈重排。

### 16.4 反证实验

每个「有效」的结论都配一个「本来以为有效但被实测否掉」的对照：

| 假设 | 实测 | 结论 |
|---|---|---|
| 剪短召回块能让 reader 更敢答 | top_k 12→4，误拒答 99→144，F1 0.5723→0.5049 | **否**：拒答是被「答案没在块里」逼出来的 |
| 标出最相关的一条能减少误拒答 | `marked` 0.5850 < `full` 0.5868 | **否**：误拒答不是「不知道看哪条」造成的 |
| 权重调好端到端就涨 | hit@1 0.356→0.378，F1 只从 0.3568 到 0.3578 | **部分否**：权重改善排序，不改善 reader |
| 加大块一定更好 | LongMemEval 1600→8000 token 涨 4.5 倍只换来 8.8 个点 | **部分否**：收益递减很快，要按场景量 |

---

## 十七、已知边界与路线图

诚实说明当前版本**没做**什么，以及为什么。

### 17.1 效果瓶颈（按收益排序）

| 优先级 | 事项 | 依据 |
|---|---|---|
| 1 | **换真语义嵌入** | 本地哈希嵌入下 LoCoMo hit@20 0.570；换 bge-small-en-v1.5 后 0.805。**这是当前第一瓶颈** |
| 2 | **修候选生成** | 权重全置零时，LoCoMo 全量 1986 题里 **93.8%** 的证据进了候选池——候选生成丢了 **6.2%**。该做 rerank / query 改写，不是继续调权重 |
| 3 | **压 reader 误拒答** | LongMemEval 证据进块率 97.6%，judge 只有 0.556。召回层再准也没用，要改作答策略 |
| 4 | 重排（rerank） | 排序空间还有 16 个点（hit@20 0.781 → 上限 0.938） |

### 17.2 架构上的边界

- **存储是单机 SQLite**。多端共享已支持（本地服务 + 离线文件 / 在线同步），但多实例高可用与水平扩展要接 Postgres + pgvector；`Store` 接口已抽好，换实现不动策略与审计。
- **冲突只做到「标注并并列展示」**，不自动裁决（§9.2）。
- **MCP 进程持一个 token**，即一个身份；同一进程服务多个主体需要按会话切 token，尚未支持。
- **dsh 插件的事件名**按当前 `SessionEvent` 类型推断。dsh 仍在 developer preview，升级前请先跑一遍创建会话、发消息、召回、写入的冒烟测试。
- **抽取默认规则式**，只抓明确表达；LLM 抽取是可选路径，失败回退规则式。宁可漏记也不猜错。

### 17.3 对照评测的边界

多系统对照（`run_head2head_bench.mjs` + `benchmarks/adapters/`）已经能跑，
但覆盖与口径都有明确边界，见 [comparison.md](comparison.md) §九：

- **写入路径统一为「原文入库」**：各框架的 LLM 抽取（mem0 的 ADD/UPDATE/DELETE 裁判、Cognee 的图谱抽取、
  LangMem 的记忆管理者）成本高且带随机性，本对照不纳入——测的是「同一份记忆，不同的检索与组装」。
- **已接**：mem0 **2.2.1**（语义 + BM25 混合检索，当前最强对手）、mem0 1.0.0（纯向量）、
  LangGraph Store 语义检索、纯词面基线。
- **未接**：Cognee（需要 OpenAI 兼容端点 + 每条语料一次 LLM 抽取）、Hindsight（PyPI 包在本机构建失败）、
  Letta（需要起 server，且写入走 agent 工具调用）。
- **样本量**：**检索层对照已跑全量 LoCoMo 1986 题**——检索是确定性的、不调 LLM，全量没有成本问题。
  端到端（要调 LLM）跑的是分层抽样 397 题，因为网关是账号级限流。
- **结论边界**：对 mem0 2.2.1 混合检索，jq-memory 的检索层是**打平**（不是领先）；对纯向量对手才领先。
  详见 [comparison.md](comparison.md) §九。

---

## 附录 A：关键决策记录

每条记三件事：背景、决定、代价。**代价不写的决策不算决定。**

### A-01 主体不进参数

- **背景**：记忆系统里「这条是谁的」如果由调用方填，就等于模型可以自称任何人。
- **决定**：身份只由 `Authorization: Bearer` 决定；请求体出现身份字段一律 422；MCP schema 里不提供这些字段。
- **代价**：多主体场景要靠 token 切换，MCP 进程目前只持一个身份。

### A-02 权限过滤落在 SQL WHERE 里

- **背景**：先 top-k 再应用层筛，会让越权条目占掉召回名额与预算。
- **决定**：作用域 / 密级 / 租户 / 失效 / 软删全部进 WHERE，应用层只做打分与裁剪。
- **代价**：查询构造变复杂，权限模型改动时要同步改 SQL 生成逻辑（`buildFilterWhere`）。

### A-03 「唯一当前值」交给数据库约束

- **背景**：让模型判断「哪条算当前」不可靠。
- **决定**：部分唯一索引 `WHERE valid_to IS NULL` 保证一个 key 至多一条当前值。
- **代价**：没有 subject/predicate 的条目不享受这个约束（只能按内容去重）。

### A-04 每条召回结果带决策轨迹

- **背景**：不能回答「这条为什么被召回」的记忆系统，出了问题无法定位。
- **决定**：`decision_trace` 进响应、进审计、进 canary 断言。
- **代价**：响应体变大；轨迹里不能带内容，只能带 id / scope / classification / 规则 id。

### A-05 候选池与 token 预算解耦（修复的真 bug）

- **背景**：`returnAllCandidates` 模式下候选池曾被 token 预算截断，导致「换权重重排」拿到的是另一个池子。
- **决定**：预算只裁返回给调用方的条目，候选池照收全。
- **代价**：无。改完后 canary 专门钉了这一条。

### A-06 默认档位按实测改

- **背景**：8 / 1200 是拍脑袋定的。
- **决定**：按 LoCoMo / LongMemEval 实测改为 16 / 2500，并用 canary 钉死。
- **代价**：默认 token 成本比原来高（1924 vs 1016 每题）。

### A-07 权重默认值一字未动

- **背景**：实测调出了 `semantic` 预设，很容易顺手把默认也换掉。
- **决定**：`DEFAULT_RECALL_WEIGHTS` 保持 0.5/0.25/0.15/0.10 不变，新预设作为可选项提供。
- **代价**：默认档在真语义嵌入下不是最优（LoCoMo hit@1 0.340 vs 0.359）。**这是刻意的：
换默认会改变既有部署的行为，而行为变更应该由部署方主动选。

### A-08 块样式默认仍是 full

- **背景**：实测 `lean` 又便宜又好（token 少 56%、F1 更高）。
- **决定**：默认仍是 `full`（行为不变），`lean` 作为可选参数。
- **代价**：默认仍浪费 token。要省 token 需要部署方显式传 `block_style=lean`。

### A-09 冲突并列展示，不自动裁决

- **背景**：自动裁决需要「谁更权威」的信息，本仓库没有。
- **决定**：只标注分歧，裁决权交回调用方。
- **代价**：调用方要自己处理分歧（或者忽略它）。

### A-10 合并用版本序裁决，落败方降级为历史

- **背景**：离线文件与在线同步必须是同一件事，否则两套逻辑必然漂移。
- **决定**：共用 `merge.ts` 的合并内核，`(clock, deviceId)` 大者胜，落败方降级为历史不删除。
- **代价**：语义冲突不会被提示，只是静默收敛到一边。

### A-11 存储抽 Store 接口

- **背景**：多端共享 + 未来换 Postgres。
- **决定**：`MemoryBackend` 依赖 `Store` 接口而非 SQLite 具体类。
- **代价**：接口面变大，换实现时要重新验证 SQL 语义（尤其 FTS5 与向量扫描）。

### A-12 MCP 不另开一条路

- **背景**：同一个能力两条实现，行为必然漂移。
- **决定**：MCP 工具全部走 REST，core 里不出现 HTTP / MCP 概念。
- **代价**：多一跳网络（MCP → REST → core）。

### A-13 同步逐条重新鉴权

- **背景**：同步是最容易变成越权通道的入口。
- **决定**：推送逐条按写入者身份鉴权，拉取按召回权限过滤，本地召回照常跑策略。
- **代价**：同步吞吐受鉴权开销限制。

### A-14 抽取失败回退规则式

- **背景**：LLM 抽取会因网络或格式失败。
- **决定**：非法 JSON / HTTP 失败 → 自动回退规则式抽取，不丢整轮记忆。
- **代价**：回退后的召回率低于 LLM 抽取（规则式只抓明确表达）。

### A-15 非法权重直接启动失败

- **背景**：静默降级会让召回整体失真，比启动失败难查得多。
- **决定**：权重非负、有限、非全 0，否则拒绝启动。
- **代价**：配置错误从「效果变差」变成「起不来」——这是故意的。

---

## 附录 B：术语表

| 术语 | 含义 |
|---|---|
| **作用域 scope** | `session` / `user` / `project` / `team` 四级，读取按此顺序合并，写入落最窄 |
| **密级 classification** | `public` / `internal` / `secret`，参与授权与渲染 |
| **决策轨迹 decision_trace** | 每条召回结果为什么放行 / 被哪条规则裁掉的记录 |
| **提议 pending** | 有写权限但无 publish 权限的写入，先落待批 |
| **顶替** | 同 key 取值变化时旧条目封口（`valid_to`），不删除 |
| **冲突 conflicts** | 同 subject+predicate 取值不同的其它可见条目 |
| **候选池** | 权限过滤后、排序前的全部命中条目；与 top_k、token 预算无关 |
| **证据进块率** | 答案条目进入了最终记忆块的比例（端到端归因的核心指标） |
| **误拒答** | 答案就在召回块里，reader 却回答「没有这条信息」 |
| **版本序** | `(clock, deviceId)`，同步合并的裁决键 |
| **记忆块 memory block** | 召回结果渲染成的、注入给模型的一段文本 |
| **块样式 block_style** | `full` / `lean` / `marked`，只影响给模型看的文本 |

---

*最后更新：2026-12-25。设计变更请同步更新本文档与 `docs/recall-weights.md` 的实测口径。*
