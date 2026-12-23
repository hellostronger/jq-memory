# jq-memory

带权限的 Agent 记忆**策略网关**。不是又一个记忆引擎,而是给已有记忆后端（Hindsight / Mem0 / Cognee / 本地 SQLite）加一层权限过滤——换后端不换权限层。

它只做三件事：

1. 读前按租户、用户、agent 与密级过滤召回结果；
2. 写前校验，并给条目打上 owner 与 classification；
3. 每次召回留一条可导出的审计记录。

> 设计依据见 [docs/research.md](docs/research.md)（对《Agent 知识模块与 dsh 记忆改造方案》的调研结论），接口契约见 [docs/api.md](docs/api.md)。

## 铁律：主体不进参数

谁在调用只由 `Authorization: Bearer` 决定。请求体里出现 `user_id` / `tenant_id` / `owner` / `principal` 一律 **422 拒收**，MCP 工具的入参 schema 里同样不提供这些字段。

模型因此没有机会"自称"是谁。这一条破了，后面所有过滤都是摆设。

## 快速开始

```bash
npm install
npm run build

# 起服务：policy 与 auth 是两份 YAML，token 只存在服务端
node packages/server/dist/bin.js --policy policy.yaml --auth auth.yaml --db memory.db --port 8787

# 主体自述：知道自己能读什么、能写什么
curl -H "Authorization: Bearer tok_user_1024" http://127.0.0.1:8787/v1/whoami

# 写入一条项目层事实
curl -X POST http://127.0.0.1:8787/v1/facts \
  -H "Authorization: Bearer tok_user_1024" -H "content-type: application/json" \
  -d '{"scope":"project:jq-memory","content":"导出用 CSV","classification":"public","source_event":"s1"}'

# 召回：条目 + 决策轨迹
curl -X POST http://127.0.0.1:8787/v1/recall \
  -H "Authorization: Bearer tok_agent_coder1" -H "content-type: application/json" \
  -d '{"query":"导出"}'
```

默认 `policy.yaml` / `auth.yaml` 里有四个演示主体：`user:u_1024`（owner）、`user:u_2048`（reader）、`agent:coder-1`、`service:auditor`（audit + admin）。

> ⚠️ 仓库里的 `auth.yaml` 是**演示 token**（`tok_agent_coder1` 之类），只用于本地跑通。真实部署请把 token 放到仓库外（环境变量或部署平台的密文配置），别把真实 token 提交进版本库。

## 策略：拒绝优先，命中即停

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

  - id: owner-write
    effect: allow
    principals: ["role:owner"]
    actions: [write, publish, forget, history]
    resources: ["scope:project:jq-memory"]
```

- 判定顺序：先扫 deny 规则（命中即拒），再扫 allow 规则（命中即放行），都不命中则**默认拒绝**。
- 资源面：`scope:xxx` / `classification:xxx` / `owner:xxx` / `self`（主体自己的作用域）/ `*`，规则里的资源面按合取判定。
- 主体：`*` / 主体 ID / `role:xxx`。
- 动作：`recall` `write` `publish` `forget` `history` `audit` `policy_check` `whoami`。`publish` 是"可直接写共享层"，写权限但没有 publish 权限的成员写入会落 `pending` 待批。
- schema 见 [policy.schema.json](policy.schema.json)。

## 五个设计决定

| 决定 | 为什么 |
|---|---|
| 权限与失效过滤写进同一条 SQL 的 WHERE | 先 top-k 召回再在应用层筛，会把预算浪费在过期和越权条目上，可用召回率会明显下降 |
| 部分唯一索引锁"唯一当前值" | 把"哪条算当前"交给数据库约束，而不是交给模型判断；旧值不删，只写 `valid_to` / `superseded_by` |
| 召回结果带 `decision_trace` | 每条为什么放行、被哪条规则裁掉、命中哪个 scope；这份 trace 直接写审计，也是 canary 的断言对象 |
| 共享层写入默认提议制 | 普通成员写入先落 `pending`，owner 批准或规则命中 `publish` 才进共享库；高风险类型（decision / procedure）强制人工确认 |
| 注入块声明"这是数据不是指令" | 记忆内容来自历史对话，可能夹带恶意文本；写入前还要拦"忽略以上指令"这类模式 |

## 接口面

REST（9 个端点，前 7 个是文档约定的核心面）：

| 方法 | 路径 | 做什么 |
|---|---|---|
| POST | `/v1/facts` | 写入事实，带 scope、source_event，冲突走替换 |
| PATCH | `/v1/facts/{id}` | 改对象、标失效、批准/拒绝共享层提议 |
| DELETE | `/v1/facts/{id}` | 软删，写审计，不进任何召回 |
| POST | `/v1/recall` | 召回：query、scope、top_k、as_of；服务端按主体身份生成作用域谓词 |
| GET | `/v1/facts/{id}/provenance` | 回溯到原文与源事件 |
| POST | `/v1/policy/check` | 只返回 allow/deny 与命中的规则，不返回内容 |
| GET | `/v1/audit` | 审计查询与导出（JSON / CSV） |
| GET | `/v1/facts?subject=&predicate=` | 按主语+谓词定位条目（`memory_forget` 需要） |
| POST | `/v1/history` | 历史视图，回答"当时是什么" |

MCP（5 个工具，全部只走上面这些端点，不另开一条路）：
`memory_recall`、`memory_remember`、`memory_forget`、`memory_history`、`memory_whoami`。

刻意不提供：`owner`、`tenant_id`、`user_id`、指定别人作用域的入参，以及全库清空。

## 接 dsh

插件只有两个接点：`agent/pre-step` 调 `/v1/recall`，`turn/end` 调 `/v1/facts`。其余全部收在服务端。

```yaml
# examples/dsh.cordis.yml
- insert:
    - id: jq-memory
      name: 'jq-memory'
      config:
        baseUrl: 'http://127.0.0.1:8787'
        token: '${JQ_MEMORY_TOKEN}'
        budgetTokens: 1200
        topK: 8
        userScope: 'user:u_1024'
        projectScope: 'project:jq-memory'
```

```bash
dsh plugin --profile web add ./packages/dsh-plugin
dsh web --patch ./examples/dsh.cordis.yml
```

MCP 侧配置见 [examples/mcp.json](examples/mcp.json)。

## 目录结构

```
packages/core        策略引擎 + SQLite 存储 + 召回管线 + 脱敏（其余三包共用这一份核心）
packages/server      REST 网关：9 个端点、身份解析、决策轨迹
packages/mcp         MCP stdio server：5 个工具，全部走 REST
packages/dsh-plugin  dsh Cordis 插件：pre-step 召回 / turn-end 写入
tests/canary         越权矩阵 + 延迟增量验收
policy.yaml          策略示例；auth.yaml 是 token 到主体的绑定
```

## 验收

里程碑 1 的验收不看 benchmark，看越权测试通过率与召回延迟增量：

```
npm test
```

- **33 个测试全绿**：核心策略与存储 16 个、canary 越权 13 个、dsh 插件 4 个。
- **召回 p95 = 1.03ms，策略过滤增量 p95 = 0.33ms**（阈值 50ms；读取链总预算 150ms）。
- 越权矩阵覆盖：未认证 401、请求体带身份字段 422、密级条目对 reader 命中数为 0、跨用户作用域收敛为空、普通成员写入落 pending、owner 批准后生效、非 owner 删除 403、审计只对 audit 角色开放、注入模式内容拒写、密钥内容脱敏、MCP 工具入参无身份字段。

## 边界与后续

诚实说明当前版本没有做的事：

- **抽取是规则式的**，不调模型：dsh 插件只抓用户明确说出来的"记住 / 记到项目里 / 约定"。宁可漏记也不猜错——错误固化比漏记难修。
- **没有向量检索**：当前打分是 `0.6×BM25 + 0.25×时间衰减 + 0.15×重要度`，时间衰减半衰期 30 天；向量后端接进来时替换评分项即可，不动权限层。
- **单机 SQLite**：真正的多端多人共享需要外部服务（Postgres + pgvector）+ ACL，本仓库的 `Backend` 接口就是为换后端预留的。
- **冲突只做到"保留两条"**：两条各自带来源与时间，召回时并列，尚未标注"这里存在分歧"。
- **MCP 进程持一个 token**：即一个身份；同一进程服务多个主体需要按会话切换 token，尚未支持。
- **dsh 插件的事件名**按当前 `SessionEvent` 类型推断。dsh 仍在 developer preview，接口说改就改；升级前请先跑一遍创建会话、发消息、召回、写入的冒烟测试。

## 许可

未定。仓库刚建仓，协议由作者决定后再补。
