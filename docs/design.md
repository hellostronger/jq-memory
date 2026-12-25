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
| `packages/dsh-plugin` | `agent/pre-step` waterfall 召回、`user/message` 事件写入、抽取（规则式 / LLM） | 不做鉴权，身份由 token 决定 |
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

四个来源：REST `POST /v1/facts`、MCP `memory_remember`、dsh 插件的 `user/message` 事件、同步 `POST /v1/sync/push`。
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

### 8.6 最容易踩的坑：`resources` 是合取，一条规则只能写一个 scope

§8.1 已经写了「同一规则内按合取判定」，但这条语义的**后果**值得单独说：

```yaml
# 错：要求同时命中 alpha 和 beta，於是永远不匹配，规则静默失效
- id: owner-read
  effect: allow
  principals: ["role:owner"]
  actions: [recall, history]
  resources: ["scope:project:alpha", "scope:project:beta"]

# 对：一条规则一个 scope
- id: owner-read-alpha
  effect: allow
  principals: ["role:owner"]
  actions: [recall, history]
  resources: ["scope:project:alpha"]
- id: owner-read-beta
  effect: allow
  principals: ["role:owner"]
  actions: [recall, history]
  resources: ["scope:project:beta"]
```

失效是**静默**的：策略能正常加载、能通过 schema 校验，运行时只是这条规则永远不命中，
表现成「该放行的被拒了」，排查时很容易先怀疑引擎而不是策略。
写多作用域规则时记得拆开；`benchmarks/governance/corpus.mjs` 里的策略就是这么拆的。

### 8.7 会话层与属主语义

会话层（`session`）是四层里最窄的一层。它本来就在作用域体系里（§4 的合并优先级 `session > user > project > team`），
但接进 dsh 链路时挖出两个洞，都补上了。

**洞一：`owner` 资源面是死代码。**
`evaluate()` 支持 `owner:xxx` 资源面，但**没有任何调用方把 owner 传进 target**：
写入判定、读侧逐条复核、冲突标注复核，传的都是 `{scope, classification}`。
于是带 `owner:` 的规则永远不匹配 —— 写会话记忆直接 403，读回来被复核剔空。
现在：写入判定带 `owner = principal.id`（写入者就是属主），读侧复核带 `owner = fact.owner`。

**洞二：`scope:session:*` 前缀会跨会话串味。**
会话作用域键是动态的（每个会话一个键），静态策略没法逐个枚举，只能用前缀通配；
但前缀通配对所有主体生效 —— 实测 A 读得到 B 的会话记忆。

补法是给策略语言加一个**动态面** `owner:self`（条目属主 == 当前主体）：

```yaml
- id: session-self-read
  effect: allow
  principals: ["*"]
  actions: [recall, history]
  resources: ["scope:session:*", "owner:self"]
```

一条规则对所有主体生效，靠属主区分 —— 不用给每个主体写一条规则。

**SQL 谓词与逐条复核的分工**（owner 面能用的前提）：

- SQL 谓词只能表达「作用域 → 允许的密级」，表达不了属主这种**逐条属性**；
- **allow** 规则带 owner 面时，scope 部分照常进 SQL（当作超集候选），owner 部分交给逐条复核。
  超集是安全的：SQL 放行是粗筛，逐条复核才是精确的那一步；
- **deny** 规则带 owner 面时，**整条规则不进 SQL**。SQL 谓词是排除性的，
  把「scope 命中 AND 属主是我」拆成「scope 命中」会把别人的条目也拒掉（过度拒绝）；
- 只按 owner 界定的 allow 规则（没有 scope 面），SQL 必须先放行全部密级，
  否则条目在候选集阶段就被挡掉，永远走不到逐条复核。

**会话层的三条语义**：

- 会话层写入**不落待批**（`isSharedScope` 只含 project/team）—— 会话记忆本来就是临时的，审批没意义；
- `owner:self` 约束的是**谁读得到**。写侧不按属主分区：谁都能往某个会话键写，
  但写进去的条目属主是写入者，别人读不到（内容不会流出去，但键会被占用）；
- 会话层条目默认**不过期**，需要的话用 `ttl_ms`（服务端按 `valid_to` 收敛）。

**dsh 链路怎么接**（`packages/dsh-plugin`）：

- 插件配置 `sessionScope: 'session:{sessionId}'`，`{sessionId}` 会被当前 dsh 会话 id 替换；
- 抽取器支持两类会话触发词（`记到本次会话：…`、`本次会话先…`），LLM 抽取也允许模型判 `scope=session`；
- **没配 `sessionScope` 时，会话级内容会被丢弃，而不是落进个人层** ——
  宁可漏记，也不要把「只在本轮有效」的东西永久记下来（这条修掉了一个静默回落的真 bug）。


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

插件只有两个接点：`agent/pre-step`（waterfall）调 `/v1/recall`，`session/event` 里的 `user/message` 调 `/v1/facts`。
其余全部收在服务端，插件不做鉴权判定。

两个接点的确切形状是在 dsh 0.2.2-rc.1 的源码与实跑日志上核实过的（pre-step 必须 `await next()`、
`UserMessage.content` 是块数组、`turn/end` 不带 messages），完整记录见 [docs/dsh-integration.md](dsh-integration.md)。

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