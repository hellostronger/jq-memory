# 接口契约

身份只来自 `Authorization: Bearer <token>`。token 到主体的绑定在服务端 `auth.yaml` 里，请求体出现任何身份字段一律 422。

## REST

### POST /v1/facts

写入一条事实。

| 字段 | 类型 | 说明 |
|---|---|---|
| `scope` | string | `scope_type:scope_id`，如 `project:jq-memory` |
| `content` | string | 给模型看的自然语言 |
| `subject` / `predicate` / `object` | string? | 三元组；给了 subject + predicate 才会走冲突顶替 |
| `kind` | string? | fact / preference / decision / procedure / episode |
| `classification` | string? | public / internal / secret，默认 internal |
| `confidence` / `importance` | number? | 默认 0.6 / 0.5 |
| `source_event` / `source_session` | string? | 溯源用 |
| `ttl_ms` | number? | 到期时间 |

返回 `{id, op, status, scope, classification, superseded_id}`，与其它作用域存在分歧时额外带 `conflicts: [{id, scope, owner, object, content, created_at}]`。`op` 取 `noop`（同值重写）/`add`/`supersede`（顶替旧值）/`pending`（共享层待批）。

校验点：主体对该 scope 有 `write` 权限；共享作用域且主体没有 `publish` 权限时落 `pending`；`decision` / `procedure` 一律待批。写入前拦注入模式、拦脱敏命中。写入时同步计算并存储向量（默认本地哈希嵌入，或服务端配置的嵌入模型）。

### PATCH /v1/facts/{id}

改 `content`/`object`/`confidence`/`importance`/`classification`，或 `invalidate: true` 标失效，或 `approve: true` / `reject: true` 处理共享层提议。改 `content` 时重新计算向量（未配置嵌入器则清理旧向量，召回时惰性补算）。

校验点：同 scope 的 `write` 权限；审批需要 `publish` 权限。旧记录保留。

### DELETE /v1/facts/{id}

软删。校验点：owner 或 admin。写审计，不进任何召回。

### POST /v1/recall

| 字段 | 类型 | 说明 |
|---|---|---|
| `query` | string | 检索词 |
| `scope` | string? | **只是请求**：与主体可读作用域取交集，空集则拒绝并给出轨迹 |
| `top_k` | number? | 默认 16（实测档位，见下） |
| `as_of` | number? | 走历史视图 |
| `budget_tokens` | number? | 默认 2500（实测档位，见下） |
| `min_confidence` | number? | 低于此值不返回 |
| `block_style` | `full`\|`lean`\|`marked`? | 记忆块样式，默认 `full`：`lean` 只给内容（实测 token 少 56%、token-F1 更高），`marked` 标出最相关的一条并给相关度。只影响给模型看的文本，不影响权限过滤与审计 |

> 检索词由服务端拆解：ASCII 取 ≥2 字的整词，中文取 ≥2 字的连续片段（最多 5 个）。
> **单个中文字的查询拆不出检索词，召回会是空的** —— 已知行为，不是故障（单字歧义太大，宁可空召回也不乱召回）。


返回 `{entries, decision_trace, used_tokens, budget_tokens, truncated, candidates, block}`，其中 `block` 是可直接注入的渲染块。每个条目带 `scores: {vector, lexical, decay, importance}` 打分拆解；若同 `subject + predicate` 存在取值不同的其它可见条目，还会带 `conflicts: [{id, scope, owner, object, content, created_at}]`（并列展示，不自动裁决；无权条目不会出现）。

检索是混合召回：向量候选与 FTS/LIKE 候选都在同一条 SQL 的 WHERE 权限过滤后打分。分数是四个分量的加权和 `w.vector×向量 + w.lexical×词面 + w.decay×时间衰减 + w.importance×重要度`，**权重可配置**：服务端 `--weights semantic` 或 `JQ_MEMORY_WEIGHTS`，三个预设 `default` / `lexical` / `semantic`（见 [recall-weights.md](recall-weights.md)）。默认 `default` 是 `0.5/0.25/0.15/0.10`；无向量分支退化为 `0.6×词面 + 0.25×衰减 + 0.15×重要度`。

**召回块给多大（实测）**：`top_k` 与 `budget_tokens` 不是随便填的，它们直接决定「答案在不在块里」。
LoCoMo 上同一套权重与提示词，只动这两个数：

| `top_k` / `budget_tokens` | 块内条目 | 每题 token | 证据进块 | reader 误拒答 | LoCoMo F1 |
|---|---|---|---|---|---|
| 4 / 800 | 4.0 | 562 | 58.6% | 144 | 0.5049 |
| 8 / 1200（旧默认） | 8.0 | 1016 | 65.8% | 120 | 0.5333 |
| 12 / 1600 | 12.0 | 1475 | 72.1% | 99 | 0.5723 |
| 16 / 2500（新默认） | 16.0 | 1924 | 76.5% | 86 | 0.5868 |
| 24 / 4000 | 24.0 | 2841 | 81.5% | 77 | **0.6106** |

块太小 → 证据不在块里 → reader 只能回「No information available」→ 端到端分数被拖垮。
LongMemEval 上同样成立（judge：4/800 → 0.4960，12/1600 → 0.5560，24/8000 → 0.6440）。

两个坑：

- **预算不够时 `top_k` 是空转的。** LongMemEval 在 budget=1600 时平均只有 5.5/12 条进块（预算卡死），LoCoMo 则是满的 12 条。先看返回里的 `truncated` 与 `used_tokens`：`truncated=true` 说明该调 `budget_tokens`。
- **成本线性涨。** 每 1000 token 换多少分是递减的（LongMemEval：12/1600 是 0.33 judge/1000 token，24/8000 只有 0.085）。按自己场景量一遍再定档位，别照抄。

**记忆块的样式也在影响分数**（同一套权重与提示词，只换渲染样式）：

| 块样式 | 每题 token | LoCoMo F1 |
|---|---|---|
| `full`（默认）：scope / 密级 / 置信度 / 来源 / 时间 + 内容 | 1928 | 0.5868 |
| `lean`：只给内容（**保留冲突标注**） | **848** | **0.6007** |
| `marked`：来源 / 时间 / 相关度 + 标出最相关的一条 | 1251 | 0.5850 |

元数据对 reader 主要是噪声：它会照抄进答案，token-F1 的 precision 就掉了。
`lean` 不再显示密级标签，但权限过滤没变，需要完整元数据的 agent 读返回里的 `entries`。

完整的实验记录与归因见 [recall-weights.md](recall-weights.md) §7。

### 嵌入器配置（服务端）

`--embedding local|openai|none`（或环境变量 `JQ_MEMORY_EMBEDDING`，默认 `local`）：
- `local`：本地哈希嵌入，离线可用；
- `openai`：任意 OpenAI 兼容 `/embeddings`，配合 `--embedding-base-url`、`--embedding-api-key`、`--embedding-model`；
- `none`：关闭向量检索，仅词面召回。

嵌入调用失败时自动降级为纯词面检索，不阻塞读写。

### GET /v1/facts/{id}/provenance

回溯到原文与源事件，含顶替链。校验点：该条的 read 权限。

### POST /v1/policy/check

入参 `{action, scope?, classification?, owner?}`，返回 `{effect, rule_id, reason}`——**不返回任何内容**。任何已认证主体可用。

`owner` 是条目的属主（写入主体）。策略里的 `owner:self` 表示「属主就是当前主体」——
这是个**动态面**：会话层这类「每个主体一套作用域键」的场景靠它表达，一条规则对所有主体生效，
不用给每个主体写一条（见 [design.md](design.md) §8.7）。

注意 `owner` 由调用方给出，只用于**试算**，不影响任何真实读写：
真实读写的属主取条目自己的 `owner`，调用方伪造不了。

### GET /v1/audit

查询参数 `principal`、`action`、`since`、`limit`、`format=json|csv`。校验点：`audit` 角色，只读。

### GET /v1/facts?subject=&predicate=

按主语 + 谓词定位条目，返回 `[{id, scope}]`。校验点：逐条按 recall 权限判定。供 `memory_forget` 使用。

### GET /v1/whoami

返回当前主体的 `principal`、`kind`、`tenant`、`roles`、`readableScopes`、`writableScopes`、`maxClassification`。不返回其他主体的存在。

### GET /v1/health

返回 `{status, policy_rules, embedding}`，`embedding` 是当前嵌入器 id（如 `local-hash-v1`）或 `null`。

**公开端点**：不需要 `Authorization`，探针与负载均衡可以直接用。

### POST /v1/sync/push

推送一批变更（多端同步的写方向）。

| 字段 | 类型 | 说明 |
|---|---|---|
| `records` | array | 变更记录数组，每条含 `tenantId` / `principal` / `deviceId` / `clock` / `op` / `factId` / `fact` |

返回 `{accepted, rejected, cursor, results}`。每条变更按它自己声明的写入者重新判定写权限：跨租户的拒、推送方冒名代写的拒、写入者没有写权限的拒。合并成功的变更记入服务端变更底账，其它设备才能拉到。

校验点：主体需要 `sync` 动作权限。

### GET /v1/sync/pull

拉取变更（多端同步的读方向）。查询参数 `since`（游标）、`limit`。

返回 `{records, cursor}`。只返回本主体**有权 recall** 的作用域与密级，别的直接不返回——同步不能变成越权读取通道。

校验点：主体需要 `sync` 动作权限。

## MCP 工具

stdio，进程持一个 token（即一个身份）。

| 工具 | 入参 | 行为 | 刻意不提供 |
|---|---|---|---|
| `memory_recall` | `query`、`as_of?`、`top_k?`、`budget_tokens?` | 在主体可见范围内召回，返回带来源的条目；`budget_tokens` 超预算的条目会被裁掉 | 不接受指定别人空间 |
| `memory_remember` | `text`、`scope`、`source_event`、`ttl_ms?`、`kind?`、`subject?`、`predicate?`、`object?` | 写入并打上 owner 与密级；给同一 `subject`+`predicate` 再写会顶替旧值，旧值封口留档 | 不接受 `owner`、`tenant_id` |
| `memory_forget` | `id` 或 `subject`+`predicate` | 软删并留审计 | 不提供全库清空 |
| `memory_history` | `subject`、`predicate`、`as_of?` | 历史视图，回答"当时是什么" | 不返回被删除条目 |
| `memory_whoami` | 无 | 返回主体、可读/可写 scope、密级上限 | 不返回其他主体的存在 |

配置：

```json
{
  "mcpServers": {
    "jq-memory": {
      "command": "node",
      "args": ["packages/mcp/dist/bin.js"],
      "env": {
        "JQ_MEMORY_URL": "http://127.0.0.1:8787",
        "JQ_MEMORY_TOKEN": "tok_agent_coder1"
      }
    }
  }
}
```
