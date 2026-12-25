# jq-memory

带权限的 Agent 记忆层。**目标是在记忆能力上打平甚至超越 Hindsight / Mem0 / Cognee 等开源记忆框架**，并在它们普遍薄弱的权限与治理上建立差异：权限过滤、失效语义与审计是内建的一等能力，而不是事后补丁。

当前版本先做最硬的那部分：

1. 读前按租户、用户、agent 与密级过滤召回结果；
2. 写前校验，并给条目打上 owner 与 classification；
3. 每次召回留一条可导出的审计记录；
4. 多端共享同一份记忆：本地优先、离线可写，联网自动合并（见 [docs/sync.md](docs/sync.md)）。

> 设计依据见 [docs/research.md](docs/research.md)（对《Agent 知识模块与 dsh 记忆改造方案》的调研结论），完整设计见 [docs/design.md](docs/design.md)，接口契约见 [docs/api.md](docs/api.md)，接 dsh 的实测记录见 [docs/dsh-integration.md](docs/dsh-integration.md)，与主流开源记忆框架的逐条对比见 [docs/comparison.md](docs/comparison.md)。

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
- 动作：`recall` `write` `publish` `forget` `history` `audit` `policy_check` `whoami` `sync`。`publish` 是"可直接写共享层"，写权限但没有 publish 权限的成员写入会落 `pending` 待批。`sync` 是多端同步的推送/拉取开关。
- schema 见 [policy.schema.json](policy.schema.json)。

## 六个设计决定

| 决定 | 为什么 |
|---|---|
| 权限与失效过滤写进同一条 SQL 的 WHERE | 先 top-k 召回再在应用层筛，会把预算浪费在过期和越权条目上，可用召回率会明显下降 |
| 部分唯一索引锁"唯一当前值" | 把"哪条算当前"交给数据库约束，而不是交给模型判断；旧值不删，只写 `valid_to` / `superseded_by` |
| 召回结果带 `decision_trace` | 每条为什么放行、被哪条规则裁掉、命中哪个 scope；这份 trace 直接写审计，也是 canary 的断言对象 |
| 共享层写入默认提议制 | 普通成员写入先落 `pending`，owner 批准或规则命中 `publish` 才进共享库；高风险类型（decision / procedure）强制人工确认 |
| 注入块声明"这是数据不是指令" | 记忆内容来自历史对话，可能夹带恶意文本；写入前还要拦"忽略以上指令"这类模式 |
| 多端合并用版本序裁决，落在同一套内核 | 离线文件与在线同步是同一件事：把另一份副本的变更并进来；规则只有一套，落败方降级为历史而不是删除 |

## 记忆能力：对标主流记忆框架

> 逐个框架的机制拆解与源码证据见 [docs/comparison.md](docs/comparison.md)：mem0 / Zep-Graphiti / Hindsight / Letta / Cognee / LangMem 六家，读的是源码与提示词原文，不是 README。

| 能力 | 当前实现 |
|---|---|
| 混合检索 | 向量 + BM25 + 时间衰减 + 重要度，默认权重 `0.5/0.25/0.15/0.10`（无向量时退化为 `0.6/0.25/0.15`），**权重可用 `--weights` 或 `JQ_MEMORY_WEIGHTS` 覆盖**（含 `default`/`lexical`/`semantic` 三个预设），非法权重拒绝启动；默认本地哈希嵌入（256 维、中英文词面、离线可用），也可用 `--embedding openai` 接任意 OpenAI 兼容嵌入模型；每条召回返回 `scores` 拆解 |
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
| POST | `/v1/recall` | 召回：query、scope、top_k、budget_tokens、as_of、block_style；服务端按主体身份生成作用域谓词；条目带 `scores` 与 `conflicts` |
| GET | `/v1/facts/{id}/provenance` | 回溯到原文与源事件 |
| POST | `/v1/policy/check` | 只返回 allow/deny 与命中的规则，不返回内容 |
| GET | `/v1/audit` | 审计查询与导出（JSON / CSV） |
| GET | `/v1/facts?subject=&predicate=` | 按主语+谓词定位条目（`memory_forget` 需要） |
| POST | `/v1/history` | 历史视图，回答"当时是什么" |
| GET | `/v1/health` | 健康检查，返回策略规则数与当前嵌入器 id。**公开端点**，探针不需要配 token |
| POST | `/v1/sync/push` | 推一批变更到服务端，逐条按写入者身份重新鉴权后合并 |
| GET | `/v1/sync/pull?since=N` | 拉取变更，只返回本主体有权召回的部分 |

MCP（5 个工具，全部只走上面这些端点，不另开一条路）：
`memory_recall`、`memory_remember`、`memory_forget`、`memory_history`、`memory_whoami`。

给 agent 的两个关键旋钮（都有实测背书，见 [docs/recall-weights.md](docs/recall-weights.md) §7）：

- **`memory_remember` 带 `subject` / `predicate` / `object`**：同一件事变了会自动顶替旧值，旧值封口留档（历史视图仍可查）。
- **`memory_recall` 的 `top_k` / `budget_tokens` / `block_style`**：决定「答案在不在块里」与「块长什么样」。默认 16 / 2500 / `full`；`block_style=lean` 只给内容，实测 token 少 56%、token-F1 更高。

刻意不提供：`owner`、`tenant_id`、`user_id`、指定别人作用域的入参，以及全库清空。

## 接 dsh

插件只有两个接点，都在 dsh 的真实事件契约上（0.2.2-rc.1 逐条核实过，见 [docs/dsh-integration.md](docs/dsh-integration.md)）：

- **读**：`agent/pre-step` 这条 waterfall。**必须先 `await next()`**（不调就进不去这一步），
  再把召回结果包成一条 `UserMessage`（`content` 是块数组 `{type:'text',text}`）追加进 `decision.messages`。
- **写**：`session/event` 里的 `user/message`。真人输入的 `source.kind === 'user'`；
  插件自己注入的记忆是 `jq-memory`，会被写侧过滤掉，不会自吞。

`turn/end` 的 data 里只有 `{turn, reason}`，拿不到任何输入——别指望它。其余全部收在服务端。

```yaml
# examples/dsh.cordis.yml
- id: credentials
  disabled: false          # headless 默认禁用凭据服务（改用启动时环境变量），这里打开
- insert:
    - id: jq-memory
      name: '../packages/dsh-plugin/dist/index.js'   # 相对补丁文件锚定；插件零运行时依赖
      config:
        baseUrl: 'http://127.0.0.1:8787'
        token: !!js process.env.JQ_MEMORY_TOKEN
        # 注入预算与召回条数：实测档位 16/2500（见 docs/recall-weights.md §7.6）
        budgetTokens: 2500
        topK: 16
        userScope: 'user:u_1024'
        projectScope: 'project:jq-memory'
        # 会话层：{sessionId} 会被当前 dsh 会话 id 替换。
        # 策略里要有 scope:session:* + owner:self 的规则才能读写（policy.yaml 里已经带了）；
        # 没配这一项时，会话级内容会被跳过，而不是落进个人层。
        sessionScope: 'session:{sessionId}'
        # 会话层记忆的有效期；不配就不过期
        # sessionTtlMs: 86400000
        # 可选：LLM 抽取（不填默认规则式；失败自动回退规则式）
        # extractMode: 'llm'
        # llmBaseUrl: 'https://api.openai.com/v1'
        # llmModel: 'gpt-4o-mini'
```

```bash
npm run build
node packages/server/dist/bin.js --policy policy.yaml --auth auth.yaml --db memory.db --port 8787
$env:JQ_MEMORY_TOKEN = 'tok_user_1024'
dsh --profile headless --patch ./examples/dsh.cordis.yml "请记住：我的测试代号是 jq-memory-7429"
dsh --profile headless --patch ./examples/dsh.cordis.yml --session-id <上一轮的 session id> "我的测试代号是什么？"
```

实测已在 dsh 0.2.2-rc.1 上跑通「写入 → 跨轮召回」全链路（DeepSeek-Flash 与 MiniMax M3.1-Flash 两个模型各跑一遍），逐条证据见 [docs/dsh-integration.md](docs/dsh-integration.md)。端口被别的部署占着时，把网关 `--port` 与插件 `baseUrl` 一起换掉即可。

**记忆范围谁说了算**：三层，都不在 agent 手里 ——

1. **身份**：`token` → auth.yaml → principal（角色）。token 只在服务端，请求体里不能自称。
2. **能读什么**：policy.yaml 的规则。服务端把策略推成「作用域 → 允许密级」的谓词，
   客户端传的 scope 只是**请求**，与可读集合取交集，交集空即拒。
3. **写到哪里**：插件的 `userScope` / `projectScope` / `sessionScope`。

写入门禁同样在服务端：共享作用域（project/team）且主体没有 `publish` 权限 → 落 `pending`；
会话层不落待批（本来就是临时的）；`kind` 是 `decision`/`procedure` 的即使 owner 写也待批。

会话层靠策略里的 `scope:session:*` + `owner:self` 隔离：`owner:self` 是动态面
（条目属主 == 当前主体），一条规则对所有主体生效。少了 `owner` 那一半，
前缀通配会让所有主体读到所有会话的记忆（实测串味）。详见 [docs/design.md](docs/design.md) §8.7。

MCP 侧配置见 [examples/mcp.json](examples/mcp.json)。

## 多端共享一份记忆

每台设备跑一个**完整的本地 jq-memory 服务**（自己的 SQLite 库），断网时照常读写；
联网时把变更与云端（或另一台设备）合并。本地库不是缓存，是一份完整的副本。

```bash
# 离线：导出变更底账成 JSONL 文件，人工搬运
node packages/sync/dist/bin.js export --db ./a.db --out ./memories.jsonl \
  --tenant t_acme --principal user:u_1024
node packages/sync/dist/bin.js import --db ./b.db --in ./memories.jsonl \
  --tenant t_acme --principal user:u_1024

# 在线：常驻自动同步，断网不影响本地读写
node packages/sync/dist/bin.js daemon --db ./local.db --url http://cloud:8787 \
  --token $TOKEN --tenant t_acme --principal user:u_1024 --interval 30000
```

裁决规则是**版本序最大者胜**：每条记忆带 `clock`（逻辑时钟）与 `device_id`，
clock 大者新、相同则 deviceId 字典序大者新；落败方不删除，降级成历史。
两条路（离线文件、在线同步）共用同一套合并内核，所以规则只有一套。

同步不会变成越权通道：推送逐条按写入者身份重新鉴权（不能冒名代写、不能跨租户），
拉取按召回权限过滤，本地库在召回时照样跑一遍策略。

细节与部署建议见 [docs/sync.md](docs/sync.md)。

## 召回权重与效果自测

召回分数是四个分量的加权和：`w.vector×向量 + w.lexical×词面 + w.decay×时间衰减 + w.importance×重要度`。权重**只影响排序，不影响候选集**（候选集由 SQL 里的权限与失效过滤决定），所以可以离线换权重重排，不必重跑检索。

```bash
# 覆盖权重：顺序固定 vector,lexical,decay,importance；也可用命名预设
node packages/server/dist/bin.js --weights semantic ...      # 实语义嵌入下调出来的配重
node packages/server/dist/bin.js --weights "0.45,0.35,0.1,0.1" ...
JQ_MEMORY_WEIGHTS=semantic node packages/server/dist/bin.js ...
```

内置三个预设：`default`（历史默认）、`lexical`（纯词面）、`semantic`（真语义嵌入下实测调出来的）。实测（LoCoMo 1986 题 / LongMemEval 500 题，本地 bge-small-en-v1.5）：`semantic` 比默认权重在两个基准、四个指标上一致变好——LoCoMo hit@1 0.340→0.359、mrr@20 0.454→0.475；LongMemEval hit@1 0.918→0.944、mrr@20 0.946→0.963。**但换嵌入比调权重的收益大得多**：用本地哈希嵌入时同样这组权重会把 hit@20 从 0.570 压到 0.470。

端到端也跑通了（reader = `DeepSeek-Flash`，口径与 jq-eval 逐字一致）。**最大的旋钮不是权重，是召回块的大小**：同一套权重与提示词，只把 `top_k`/`budget_tokens` 从 8/1200 调到 24/4000，LoCoMo F1 从 0.5333 涨到 0.6106、LongMemEval judge 从 0.4960 涨到 0.6440——证据进块了，reader 就不用再拒答。默认档位据此从 8/1200 调到 **16/2500**。记忆块的**格式**也在影响分数：`block_style=lean`（只给内容）比默认的 `full` 分数更高（0.5868 → 0.6007）、token 少 56%——元数据对 reader 主要是噪声。有意思的结论是：**权重把排序改善了，端到端却几乎不涨**。LoCoMo 分层抽样 497 题上 hit@1 0.356→0.378、mrr@20 0.472→0.496，LongMemEval 250 题上 hit@1 0.912→0.940、hit@20 0.996→1.000、judge 0.556→0.576，可 LoCoMo 的端到端 F1 只从 0.3568 动到 0.3578。归因发现瓶颈在 reader：LoCoMo 497 题里 99 题、LongMemEval 250 题里 127 题，答案就在召回块里，却被回成「No information available」。同一个 reader 换个措辞（只要答案本身、不要解释），LoCoMo F1 直接从 0.357 涨到 0.575——**token-F1 对啰嗦的惩罚，比权重的收益大一个量级**。另外把召回块剪短（top_k 12→4）不但没让 reader 少拒答，误拒答反而从 99 涨到 144、F1 从 0.572 掉到 0.505——**拒答是被「答案压根没在块里」逼出来的，不是被无关条目吓出来的**。详见 [docs/recall-weights.md](docs/recall-weights.md) §7。

自带四个评测 harness（检索层 / 端到端 / 多系统对照 / 治理能力），都不依赖 jq-eval 后端：

```bash
# 1) 预计算语义向量（一次性；本地 bge-small-en-v1.5，CPU 可跑）
python benchmarks/embed_seeds.py --dataset locomo --out benchmarks/embedded/locomo.json
python benchmarks/embed_seeds.py --dataset longmemeval --out benchmarks/embedded/lme.json

# 2) 检索层评测 + 权重网格搜索（不需要 LLM）
node benchmarks/run_retrieval_bench.mjs --dataset locomo \
  --embeddings benchmarks/embedded/locomo.json --grid

# 3) 端到端：召回 -> 记忆块 -> DeepSeek 作答 -> 官方 LoCoMo F1 / LongMemEval judge
#    有 DeepSeek key：放 benchmarks/.env.local（已 gitignore）DEEPSEEK_API_KEY=...
#    没有 key：--llm gateway 走本机 MCode 网关，模型默认 DeepSeek-Flash
node benchmarks/run_e2e_bench.mjs --dataset locomo --llm gateway \
  --embeddings benchmarks/embedded/locomo.json --topk 12 --budget 1600

# 4) 一次跑完整个矩阵（数据集 x 权重 x 提示词风格）
#    --rpm 是客户端限速（网关是账号级限流），--stride 是分层抽样
node benchmarks/run_e2e_suite.mjs --concurrency 4 --rpm 45

# 5) 多系统对照：jq-memory vs 开源记忆框架（mem0 / LangGraph Store / 词面基线）
#    同一批题、同一份语料、同一份向量、同一块预算、同一个 reader/judge
#    --dry-run 只跑检索层与块统计，不调 LLM（不烧 token）
node benchmarks/run_head2head_bench.mjs --dataset locomo \
  --systems jq-memory,mem0,langmem,lexical-baseline \
  --embeddings benchmarks/embedded/locomo.json --stride 20 --limit 80 --dry-run

#    最强对手：mem0 2.2.1（语义 + BM25 真混合检索，装在独立的 .venv-gh 里）
node benchmarks/run_head2head_bench.mjs --dataset locomo \
  --systems jq-memory,mem0-hybrid \
  --embeddings benchmarks/embedded/locomo.json --dry-run \
  --out benchmarks/embedded/e2e-h2h-retrieval-mem0h.json

#    统计检验：配对 McNemar + bootstrap 95%CI + 按题型/会话拆解
node benchmarks/analyze_h2h.mjs benchmarks/embedded/e2e-h2h-retrieval-locomo-v2.json \
  --md benchmarks/embedded/h2h-retrieval-locomo.md

node benchmarks/run_head2head_bench.mjs --dataset locomo \
  --systems jq-memory,mem0,mem0-hybrid,jq-memory \
  --embeddings benchmarks/embedded/locomo.json --stride 5 --limit 397 \
  --llm gateway --rpm 45 --out benchmarks/embedded/e2e-h2h-locomo-v2.json

# 6) 治理能力评测：同一份策略、同一批语料、同一批探针
#    期望由策略求值函数推导；双向指标（该拦的拦住 + 该放的放行）
#    每个对手框架跑两档：裸用 / +应用层权限（读侧翻译成框架原生过滤原语，写侧前置判定）
node benchmarks/run_governance_bench.mjs \
  --out benchmarks/embedded/governance.json --md benchmarks/embedded/governance.md
```

> 最后一个重复的 `jq-memory` 是**噪声地板**：同一套记忆、同一段提示词再跑一遍，
> 两次的差值就是 reader 自身随机性的抖动——小于它的差值不能当结论。
> 适配器协议与各框架的已知偏差见 [benchmarks/adapters/README.md](benchmarks/adapters/README.md)。
>
> **对照结论（全量 1986 题，配对检验）**：对纯向量对手（mem0 1.0.0 / LangGraph Store）
> jq-memory 检索层确定性领先（McNemar p < 1e-6）；**对 mem0 2.2.1（语义 + BM25 混合）则是打平**
> （hit@5 / hit@10 / hit@20 / 块内命中全部落在打平区间）。
> 端到端（397 题）三者 F1 差 ≤ 0.0015，噪声地板 ±0.0139——**打平**；
> 根因不是「reader 不行」，而是端到端总分把「该答的题」和「该拒答的题」混在一起平均：
> 按题型拆开，在该答的题型上证据进块能带来 +0.09 ~ +0.30 的 F1 提升。
> 细节、题型拆解与诚实边界见 [docs/comparison.md](docs/comparison.md) §九。
>
> **治理结论（同 harness，21 条语料 / 10 读探针 / 13 写探针）**：
> 泄漏率 jq-memory **0%**、mem0 1.0.0 / 2.2.1 / LangGraph Store 裸用 **100%**；
> 补上应用层权限后对手也是 **0%** —— 所以领先的不是「过滤得更严」，
> 而是**这层是自带的**：策略、写入闸门、待批、审计、冲突标注五件事 jq-memory 装上就有，
> 对手要自己写两件、自己造三件（落待批 / 审计 / 冲突标注这三项对手框架**没有机制**，是 0 而不是分数低）。
> 顺带实测出一条有用的差异：mem0 2.2.1 的 qdrant store 支持 `AND`/`OR`/`NOT` 与 `in`，
> 一次检索就能表达组合并集；mem0 1.0.0 只认等值匹配，LangGraph `InMemoryStore` 连 `$in`/`$or` 都没有。
> 口径、结果与复现见 [docs/governance-bench.md](docs/governance-bench.md)。

细节与实测见 [docs/recall-weights.md](docs/recall-weights.md)。

## 目录结构

```
packages/core        策略引擎 + SQLite 存储 + 混合召回 + 嵌入抽象 + 冲突标注 + 脱敏（其余三包共用这一份核心）
packages/server      REST 网关：身份解析、决策轨迹、嵌入器适配（local / openai / none）
packages/mcp         MCP stdio server：5 个工具，全部走 REST
packages/dsh-plugin  dsh Cordis 插件：pre-step waterfall 召回 / user-message 写入（规则式或 LLM 抽取），零运行时依赖
packages/sync        多端同步：合并内核 + 离线文件格式 + 同步引擎与 CLI
tests/canary         越权矩阵 + 延迟增量验收 + HTTP 混合检索/冲突用例 + 同步与回归用例
benchmarks           主流记忆评测集（见 docs/benchmarks.md）+ 自测 harness（embed_seeds.py 预计算向量 / run_retrieval_bench.mjs 检索层 + 网格搜索 / run_e2e_bench.mjs 端到端 / run_e2e_suite.mjs 矩阵 / attribute_e2e.mjs 归因拆分 / summarize_e2e.mjs 汇总 / run_head2head_bench.mjs 多系统对照 / analyze_h2h.mjs 配对统计检验 / run_governance_bench.mjs 治理能力评测 / governance/ 治理语料·期望推导·指标·执行器）
benchmarks/adapters  对照评测适配器：把开源记忆框架包成同一套 JSONL 协议（mem0 1.0.0 / mem0 2.2.1 混合检索 / LangGraph Store / 词面基线 / 治理评测三框架），见该目录 README.md
policy.yaml          策略示例；auth.yaml 是 token 到主体的绑定
```

## 验收

里程碑 1 的验收不看 benchmark，看越权测试通过率与召回延迟增量：

```
npm test
```

- **122 个测试全绿（14 个文件）**：核心策略/存储/混合检索 30 个、canary 越权与 HTTP 13 个、会话层与 owner 语义 7 个、dsh 插件与 LLM 抽取 11 个、缺陷回归 9 个、多端同步 6 个、召回权重 8 个、MCP 接入面 6 个（入参映射 + 合并键顶替 + 归属不可伪造 + 块样式转发）、canary 混合检索 7 个、多系统对照 8 个、治理评测 16 个（期望推导 + 指标计算 + jq-memory 下限断言 + 阴性对照）。
- **召回 p95 ≈ 1.0ms，策略过滤增量 p95 ≈ 0.6ms**（阈值 50ms；读取链总预算 150ms；本地哈希向量在单机小数据集上的实测）。
- 越权矩阵覆盖：未认证 401、请求体带身份字段 422、密级条目对 reader 命中数为 0、跨用户作用域收敛为空、普通成员写入落 pending、owner 批准后生效、非 owner 删除 403、审计只对 audit 角色开放、注入模式内容拒写、密钥内容脱敏、MCP 工具入参无身份字段。
- 新增覆盖：词面无命中时向量召回命中、关闭嵌入器退化为词面、向量分支不泄漏 secret/pending/软删、修改内容后向量替换、跨作用域冲突双向标注、冲突条目对无权主体不泄漏、LLM 抽取 JSON 解析与失败回退规则式、LLM 抽取写入网关、候选池与 token 预算无关（预算只裁返回条目）、MCP 入参映射（合并键/预算真的到 REST）、MCP 合并键顶替与旧值留档、MCP 归属不可伪造。

## 边界与后续

诚实说明当前版本没有做的事：

- **默认向量是本地哈希嵌入，不是语义模型**：默认离线可用，覆盖中英文词面相似度，但**没有语义能力**——实测在 LoCoMo 上换成真语义嵌入（本地 bge-small-en-v1.5）后 hit@20 从 0.570 升到 0.805，这是当前效果的第一瓶颈。真正的语义召回需用 `--embedding openai` 接嵌入模型（OpenAI 兼容 `/embeddings`），或实现 `EmbeddingProvider` 接口。尚未做重排（rerank）与图检索；实测显示候选池里还有 6% 的题没被捞上来，rerank / query 改写是下一步。
- **抽取默认规则式，LLM 抽取是可选路径**：规则式只抓"记住 / 记到项目里 / 约定 / 决定了"等明确表达；开启 `extractMode: 'llm'` 后用 OpenAI 兼容接口抽取，失败或返回非法 JSON 时回退规则式。宁可漏记也不猜错。
- **多端共享已支持，但存储仍是单机 SQLite**：多台设备指向同一个服务，或各自跑本地服务、用离线文件 / 在线同步合并（见 [docs/sync.md](docs/sync.md)）。真要多实例高可用与水平扩展，还得接 Postgres + pgvector；`Store` 接口已经抽好，换实现不动策略与审计。
- **同步的冲突裁决是 LWW**：同一个 key 两边都改，版本序大的赢，落败方降级为历史。召回层的「分歧并列标注」是另一套语义，同步层不投票。
- **同步器一个主体**：推送时变更声明的写入者必须等于 token 对应的主体，不支持一个同步器代多个主体推。
- **冲突只做到"标注并并列展示"**：召回条目带 `conflicts`、写入响应带 `conflicts`，但不自动裁决谁对谁错，也没有合并/投票策略。
- **MCP 进程持一个 token**：即一个身份；同一进程服务多个主体需要按会话切换 token，尚未支持。
- **dsh 插件按 0.2.2-rc.1 的真实契约写**：pre-step waterfall、UserMessage 块数组、`user/message` 事件这三处都是逐条核实过的（见 [docs/dsh-integration.md](docs/dsh-integration.md)），不再是「按类型推断」。dsh 仍在 developer preview，接口说改就改；升级前请先跑一遍创建会话、发消息、召回、写入的冒烟测试。
- **评测集接入刚起步**：已调研并拉取主流记忆评测集（见 [docs/benchmarks.md](docs/benchmarks.md)），并自带检索层/端到端两个自测 harness（见 [docs/recall-weights.md](docs/recall-weights.md)）；端到端已在本机跑通（DeepSeek 官方 key 未到位时走 MCode 网关的 `DeepSeek-Flash`），但只在 LoCoMo / LongMemEval 上跑过。与 Mem0 / Cognee / Hindsight / Zep 的**源码级逐条对比**已完成（[docs/comparison.md](docs/comparison.md)），**同一 harness 下的跑分对比也已完成**：检索层全量 1986 题打平 mem0 2.2.1、领先纯向量对手（[docs/comparison.md](docs/comparison.md) §九），治理层同一策略下泄漏率 0% vs 裸用 100%（[docs/governance-bench.md](docs/governance-bench.md)）。仍未做的是**大规模治理开销**与**策略复杂度对召回延迟的影响**——治理评测目前是 21 条语料的能力探针。

## 许可

未定。仓库刚建仓，协议由作者决定后再补。
