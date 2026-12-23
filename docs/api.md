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
| `top_k` | number? | 默认 8 |
| `as_of` | number? | 走历史视图 |
| `budget_tokens` | number? | 默认 1200 |
| `min_confidence` | number? | 低于此值不返回 |

返回 `{entries, decision_trace, used_tokens, budget_tokens, truncated, candidates, block}`，其中 `block` 是可直接注入的渲染块。每个条目带 `scores: {vector, lexical, decay, importance}` 打分拆解；若同 `subject + predicate` 存在取值不同的其它可见条目，还会带 `conflicts: [{id, scope, owner, object, content, created_at}]`（并列展示，不自动裁决；无权条目不会出现）。

检索是混合召回：向量候选与 FTS/LIKE 候选都在同一条 SQL 的 WHERE 权限过滤后打分，权重 `0.5×向量 + 0.25×BM25 + 0.15×时间衰减 + 0.10×重要度`；无向量时退化为 `0.6×BM25 + 0.25×时间衰减 + 0.15×重要度`。

### 嵌入器配置（服务端）

`--embedding local|openai|none`（或环境变量 `JQ_MEMORY_EMBEDDING`，默认 `local`）：
- `local`：本地哈希嵌入，离线可用；
- `openai`：任意 OpenAI 兼容 `/embeddings`，配合 `--embedding-base-url`、`--embedding-api-key`、`--embedding-model`；
- `none`：关闭向量检索，仅词面召回。

嵌入调用失败时自动降级为纯词面检索，不阻塞读写。

### GET /v1/facts/{id}/provenance

回溯到原文与源事件，含顶替链。校验点：该条的 read 权限。

### POST /v1/policy/check

入参 `{action, scope?, classification?}`，返回 `{effect, rule_id, reason}`——**不返回任何内容**。任何已认证主体可用。

### GET /v1/audit

查询参数 `principal`、`action`、`since`、`limit`、`format=json|csv`。校验点：`audit` 角色，只读。

### GET /v1/facts?subject=&predicate=

按主语 + 谓词定位条目，返回 `[{id, scope}]`。校验点：逐条按 recall 权限判定。供 `memory_forget` 使用。

### GET /v1/whoami

返回当前主体的 `principal`、`kind`、`tenant`、`roles`、`readableScopes`、`writableScopes`、`maxClassification`。不返回其他主体的存在。

### GET /v1/health

返回 `{status, policy_rules, embedding}`，`embedding` 是当前嵌入器 id（如 `local-hash-v1`）或 `null`。

## MCP 工具

stdio，进程持一个 token（即一个身份）。

| 工具 | 入参 | 行为 | 刻意不提供 |
|---|---|---|---|
| `memory_recall` | `query`、`as_of?`、`top_k?` | 在主体可见范围内召回，返回带来源的条目 | 不接受指定别人空间 |
| `memory_remember` | `text`、`scope`、`source_event`、`ttl_ms?` | 写入并打上 owner 与密级 | 不接受 `owner`、`tenant_id` |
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
