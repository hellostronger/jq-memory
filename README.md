# jq-memory

带权限的 Agent 记忆层。**目标是在记忆能力上打平甚至超越 Hindsight / Mem0 / Cognee 等开源记忆框架**，并在它们普遍薄弱的权限与治理上建立差异：权限过滤、失效语义与审计是内建的一等能力，而不是事后补丁。

当前版本先做最硬的那部分：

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
# --embedding 默认 local（本地哈希向量，离线可用）；也可用 openai 接任意 OpenAI 兼容 /embeddings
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

## 记忆能力：对标主流记忆框架

| 能力 | 当前实现 |
|---|---|
| 混合检索 | 向量 + BM25 + 时间衰减 + 重要度，权重 `0.5/0.25/0.15/0.10`（无向量时退化为 `0.6/0.25/0.15`）；默认本地哈希嵌入（256 维、中英文词面、离线可用），也可用 `--embedding openai` 接任意 OpenAI 兼容嵌入模型；每条召回返回 `scores` 拆解 |
| 权限内检索 | 向量候选与词面候选共用同一条 SQL 的 WHERE，先授权后打分；向量扫描只覆盖主体可见条目，secret / pending / 已失效 / 已软删条目不会进入候选 |
| 时态与版本 | 部分唯一索引锁当前值，旧值写 `valid_to` / `superseded_by`，当前视图与 `as_of` 历史视图并存 |
| 冲突分歧 | 同 `subject + predicate` 不同取值的可见条目互相标注 `conflicts`（写入响应也会提示），并列展示、不自动裁决；不可见条目绝不泄漏 |
| 抽取 | dsh 插件默认规则式（只抓明确指令）；配置 LLM 后走 OpenAI 兼容接口抽取，失败自动回退规则式；高风险类型强制待批 |
| 治理 | 策略引擎、决策轨迹、审计导出、注入拦截、密钥脱敏、共享层提议制、软删与溯源 |

## 接口面

REST（9 个端点，前 7 个是文档约定的核心面）：

| 方法 | 路径 | 做什么 |
|---|---|---|
| POST | `/v1/facts` | 写入事实，带 scope、source_event，冲突走替换；与其它作用域存在分歧时响应带 `conflicts` |
| PATCH | `/v1/facts/{id}` | 改对象、标失效、批准/拒绝共享层提议 |
| DELETE | `/v1/facts/{id}` | 软删，写审计，不进任何召回 |
| POST | `/v1/recall` | 召回：query、scope、top_k、as_of；服务端按主体身份生成作用域谓词；条目带 `scores` 与 `conflicts` |
| GET | `/v1/facts/{id}/provenance` | 回溯到原文与源事件 |
| POST | `/v1/policy/check` | 只返回 allow/deny 与命中的规则，不返回内容 |
| GET | `/v1/audit` | 审计查询与导出（JSON / CSV） |
| GET | `/v1/facts?subject=&predicate=` | 按主语+谓词定位条目（`memory_forget` 需要） |
| POST | `/v1/history` | 历史视图，回答"当时是什么" |
| GET | `/v1/health` | 健康检查，返回策略规则数与当前嵌入器 id |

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
        # 可选：LLM 抽取（不填默认规则式；失败自动回退规则式）
        # extractMode: 'llm'
        # llmBaseUrl: 'https://api.openai.com/v1'
        # llmModel: 'gpt-4o-mini'
```

```bash
dsh plugin --profile web add ./packages/dsh-plugin
dsh web --patch ./examples/dsh.cordis.yml
```

MCP 侧配置见 [examples/mcp.json](examples/mcp.json)。

## 目录结构

```
packages/core        策略引擎 + SQLite 存储 + 混合召回 + 嵌入抽象 + 冲突标注 + 脱敏（其余三包共用这一份核心）
packages/server      REST 网关：身份解析、决策轨迹、嵌入器适配（local / openai / none）
packages/mcp         MCP stdio server：5 个工具，全部走 REST
packages/dsh-plugin  dsh Cordis 插件：pre-step 召回 / turn-end 写入（规则式或 LLM 抽取）
tests/canary         越权矩阵 + 延迟增量验收 + HTTP 混合检索/冲突用例
benchmarks           主流记忆评测集（见 docs/benchmarks.md）
policy.yaml          策略示例；auth.yaml 是 token 到主体的绑定
```

## 验收

里程碑 1 的验收不看 benchmark，看越权测试通过率与召回延迟增量：

```
npm test
```

- **54 个测试全绿**：核心策略/存储/混合检索 30 个、canary 越权与 HTTP 16 个、dsh 插件与 LLM 抽取 8 个。
- **召回 p95 ≈ 1.0ms，策略过滤增量 p95 ≈ 0.6ms**（阈值 50ms；读取链总预算 150ms；本地哈希向量在单机小数据集上的实测）。
- 越权矩阵覆盖：未认证 401、请求体带身份字段 422、密级条目对 reader 命中数为 0、跨用户作用域收敛为空、普通成员写入落 pending、owner 批准后生效、非 owner 删除 403、审计只对 audit 角色开放、注入模式内容拒写、密钥内容脱敏、MCP 工具入参无身份字段。
- 新增覆盖：词面无命中时向量召回命中、关闭嵌入器退化为词面、向量分支不泄漏 secret/pending/软删、修改内容后向量替换、跨作用域冲突双向标注、冲突条目对无权主体不泄漏、LLM 抽取 JSON 解析与失败回退规则式、LLM 抽取写入网关。

## 边界与后续

诚实说明当前版本没有做的事：

- **向量是本地哈希嵌入，不是语义大模型**：默认离线可用，覆盖中英文词面相似度；真正的语义召回需用 `--embedding openai` 接嵌入模型（OpenAI 兼容 `/embeddings`），或实现 `EmbeddingProvider` 接口。尚未做重排（rerank）与图检索。
- **抽取默认规则式，LLM 抽取是可选路径**：规则式只抓"记住 / 记到项目里 / 约定 / 决定了"等明确表达；开启 `extractMode: 'llm'` 后用 OpenAI 兼容接口抽取，失败或返回非法 JSON 时回退规则式。宁可漏记也不猜错。
- **单机 SQLite**：真正的多端多人共享需要外部服务（Postgres + pgvector）+ ACL；权限层与存储层已分离，换后端只需替换存储实现，不重写策略与审计。
- **冲突只做到"标注并并列展示"**：召回条目带 `conflicts`、写入响应带 `conflicts`，但不自动裁决谁对谁错，也没有合并/投票策略。
- **MCP 进程持一个 token**：即一个身份；同一进程服务多个主体需要按会话切换 token，尚未支持。
- **dsh 插件的事件名**按当前 `SessionEvent` 类型推断。dsh 仍在 developer preview，接口说改就改；升级前请先跑一遍创建会话、发消息、召回、写入的冒烟测试。
- **评测集接入刚起步**：已调研并拉取主流记忆评测集（见 [docs/benchmarks.md](docs/benchmarks.md)），尚未产出 jq-memory 在公开 benchmark 上的分数。

## 许可

未定。仓库刚建仓，协议由作者决定后再补。
