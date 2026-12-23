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

返回 `{id, op, status, scope, classification, superseded_id}`。`op` 取 `noop`（同值重写）/`add`/`supersede`（顶替旧值）/`pending`（共享层待批）。

校验点：主体对该 scope 有 `write` 权限；共享作用域且主体没有 `publish` 权限时落 `pending`；`decision` / `procedure` 一律待批。写入前拦注入模式、拦脱敏命中。

### PATCH /v1/facts/{id}

改 `content`/`object`/`confidence`/`importance`/`classification`，或 `invalidate: true` 标失效，或 `approve: true` / `reject: true` 处理共享层提议。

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

返回 `{entries, decision_trace, used_tokens, budget_tokens, truncated, candidates, block}`，其中 `block` 是可直接注入的渲染块。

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
