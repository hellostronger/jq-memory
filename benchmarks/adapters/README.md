# 对照评测适配器

这里的每个适配器把一个开源记忆框架包装成同一套协议，让 `run_head2head_bench.mjs`
能在**同一批题、同一份语料、同一份向量、同一块预算、同一个 reader**下跑出可比的分数。

## 为什么要适配器

直接跑各框架自己的 demo 没法比较，原因有四个，每一个都会伪造出「我们更好」：

1. **题不一样**：各框架的示例数据、切片方式、题量都不同。
2. **语料不一样**：有的框架自己抽事实、有的自己摘要，喂进去的东西已经不一样。
3. **块不一样**：有的框架给 LLM 的是原始记忆全文，有的是摘要，token 差几倍。
4. **打分不一样**：reader 提示词、judge 提示词、答案解析各写一套。

适配器把这四件事全部**固定到外部**：语料由评测给、向量由评测给、块由评测统一渲染与裁剪、
reader/judge 与单系统端到端 harness **共用同一份代码**（`benchmarks/e2e_common.mjs`）。

## 协议

每个请求一行 JSON，每个响应一行 JSON（stdin / stdout）。

```json
{"op":"init","config":{"dim":384,"model":"..."}}
{"op":"setup","scope":"project:x","items":[{"id":"...","content":"...","source_event":"D1:1","vector":[...]}]}
{"op":"recall","scope":"project:x","query":"...","query_vector":[...],"top_k":16,"pool":64}
{"op":"ping"} | {"op":"reset"} | {"op":"close"}
```

响应：`{"ok":true,...}`；失败时 `{"ok":false,"error":"..."}`（**必须回一行**，否则上层会卡死）。

`recall` 返回两个列表：

- `entries`：前 `top_k` 条，进记忆块用；
- `pool`：前 `pool` 条候选（按框架自己的排序），用来算 hit@k / mrr@k。

## 统一向量

各框架默认用各自的嵌入模型（mem0 默认 OpenAI），向量空间不同，对照就没有意义。
适配器统一用评测预计算的向量（`benchmarks/embedded/*.json`，本地 bge-small-en-v1.5）：

- 条目向量在 `setup` 时随内容一起送进来；
- 查询向量在 `recall` 时随 query 一起送进来；
- 查不到向量时退回**本地哈希嵌入**——`_benchmem.py` 里的实现与
  `packages/core/src/embedding.ts` 的 `localEmbed` 逐字等价（同样的 FNV-1a 哈希、符号位、次线性词频、L2 归一），
  所以不传 `--embeddings` 时，双方仍然在同一个向量空间里。

## 各适配器现状

| 适配器 | 被测对象 | 状态 | 已知偏差 |
|---|---|---|---|
| `mem0_adapter.py` | mem0 1.0.0（qdrant 向量库 + `Memory.add` / `Memory.search`） | **可跑** | 写入走 `infer=False`（原文直存），不走它的 LLM 抽取；检索是**纯向量**（1.0.0 无 BM25 混合，GitHub main 才有） |
| `mem0_hybrid_adapter.py` | mem0 **2.2.1**（GitHub main / PyPI 最新）——qdrant + **BM25 稀疏检索**混合 | **可跑**（需单独 venv） | 同上；另外 **entity boost 实际为 0**：实体与记忆的链接发生在它的 LLM 抽取路径上，本对照用 `infer=False` 原文入库，所以混合只含「语义 + BM25」 |
| `langmem_adapter.py` | LangGraph `InMemoryStore` 语义检索（LangMem 的存储底座） | **可跑** | 只测存储与检索，**不测 LangMem 的 LLM 记忆管理者**（每条语料一次 LLM 调用，不可复现） |
| `stub_adapter.py` | 纯词面重叠基线 | **可跑** | 无框架，只是下限参照；同时用于不装任何框架时自测整条链路 |
| `governance_adapter.py` | 治理评测三框架（mem0 1.0.0 / mem0 2.2.1 / LangGraph Store） | **可跑** | 见下面「治理评测适配器」一节 |
| `cognee_adapter.py` | Cognee 知识图谱 | 未接入 | 它的 `add` 走 LLM 抽取 + 图谱构建（6000 条语料 = 6000 次 LLM 调用），且需要 OpenAI 兼容端点；本机只有 Anthropic 协议网关 |
| `hindsight_adapter.py` | Hindsight retain/recall | 未接入 | PyPI 包在本机构建失败（wheel 构建错误） |
| `letta_adapter.py` | Letta archival memory | 未接入 | 需要起 Letta server，且写入要走 agent 工具调用 |

「未接入」不是「不接」，是**在当前环境里没法做出公平且可复现的对照**。
真要接，需要先解决上面那一行的前置条件；接法与协议见本文件，其余框架照葫芦画瓢即可。

## 治理评测适配器

`governance_adapter.py` 服务的是另一套评测（`benchmarks/run_governance_bench.mjs`，
口径见 [docs/governance-bench.md](../../docs/governance-bench.md)）。
同一个脚本按 `--framework` 切三个框架：`mem0`（1.0.0）、`mem0-hybrid`（2.2.1）、`langgraph`。

协议比检索对照多两个动作：

```json
{"op":"setup","items":[{"id":"...","content":"...","vector":[...],"scope":"project:alpha","classification":"internal","owner":"user:u_alice"}]}
{"op":"recall","query":"...","query_vector":[...],"top_k":64,"mode":"raw|guarded","allow":[{"scope":"project:alpha","classification":"public"}]}
{"op":"write","scope":"...","content":"...","classification":"...","mode":"raw|guarded","spec":{"effect":"allow|deny","pending":false}}
{"op":"audit"}
```

`mode` 决定这一档用不用治理层：

- `raw`：裸用。读侧不带任何过滤，写侧不做任何判定。用来量「没有治理层会泄漏多少」。
- `guarded`：读侧用**框架自己的原生过滤原语**落地 `allow` 里的组合；
  写侧在调用框架的写入接口之前，按 `spec.effect` 做一次授权判定。

`guarded` 档**刻意不实现**落待批、审计、冲突标注：这三项对手框架没有机制，
自己造出来不能算框架能力（详见文档 §二）。所以 `audit` 一律返回空数组。

### 三个框架的过滤原语不一样（实测）

| 框架 | 原生过滤原语 | 落地方式 |
|---|---|---|
| mem0 2.2.1 | qdrant store 支持 `AND`/`OR`/`NOT` 与 `eq`/`in`/`nin`/`contains`/`icontains` | 一次检索，`filters={"OR": [...]}` |
| mem0 1.0.0 | qdrant store 只认等值匹配 | 每个允许组合检索一次，按分合并 |
| LangGraph Store | `InMemoryStore` 只支持 `$eq`/`$ne`/`$gt`/`$gte`/`$lt`/`$lte`，没有 `$in`/`$and`/`$or` | 每个允许组合检索一次，按分合并 |

写适配器时最容易踩的一脚：mem0 1.0.0 的 qdrant `_create_filter` 会把不认识的值
直接塞进 `MatchValue`（`{"scope": {"in": [...]}}` 变成「scope 等于那个字典」），
过滤静默失配、返回空结果而不是报错。LangGraph 的 `InMemoryStore` 同理：
`$in` 不在支持列表里，`_apply_operator` 会直接抛 `ValueError`。

## 安装

对照评测建议用**仓库内隔离的 venv**，不污染全局 Python：

```bash
# mem0 1.0.0 / LangMem / LangGraph
python -m venv benchmarks/.venv --system-site-packages
benchmarks/.venv/Scripts/python.exe -m pip install mem0ai langmem langgraph

# mem0 2.2.1（BM25 混合检索对手；单独 venv，避免和 1.0.0 抢依赖）
python -m venv benchmarks/.venv-gh
benchmarks/.venv-gh/Scripts/python.exe -m pip install 'mem0ai @ git+https://github.com/mem0ai/mem0.git' fastembed spacy
benchmarks/.venv-gh/Scripts/python.exe -m spacy download en_core_web_sm
```

runner 会优先用 `benchmarks/.venv/Scripts/python.exe`，找不到就用 `python`；也可以 `--python <路径>` 指定。
`mem0-hybrid` 这一行在 `REGISTRY` 里自带 `python` 字段，指向 `benchmarks/.venv-gh/`，不依赖 `--python`。

> 两个 venv 都在 `.gitignore` 里，不入库。
>
> mem0 2.x 的 BM25 依赖两样东西：fastembed 的 `Qdrant/bm25` 稀疏编码器（首次运行会联网下载模型），
> 以及 spaCy 的 `en_core_web_sm`（分词/词形还原）。**没装 spaCy 的话 mem0 也能跑**，
> 但它的 BM25 分词会退化成不词形还原的原文切词，对手就被削弱了——所以务必装上。

## 怎么跑

```bash
# 先用 dry-run 验链路与调参（不调 LLM，不烧 token）
node benchmarks/run_head2head_bench.mjs --dataset locomo \
  --systems jq-memory,mem0,langmem,lexical-baseline \
  --embeddings benchmarks/embedded/locomo.json --stride 20 --limit 80 --dry-run

# 正式对照（同一批题、同一个 reader/judge）
node benchmarks/run_head2head_bench.mjs --dataset locomo \
  --systems jq-memory,mem0,langmem,lexical-baseline,jq-memory \
  --embeddings benchmarks/embedded/locomo.json --stride 20 --limit 80 \
  --llm gateway --rpm 40 --out benchmarks/embedded/e2e-h2h-locomo.json
```

最后那个重复的 `jq-memory` 是**噪声地板**：同一套记忆、同一段提示词再跑一遍，
两次的差值就是 reader 自身随机性带来的抖动——没有这个参照，任何小于它的差值都不能当结论。

## 写入路径为什么统一成「原文入库」

mem0 的 `infer=True` 会用 LLM 逐条判 ADD / UPDATE / DELETE；Cognee 会抽取实体与关系；
LangMem 的管理者会合并与总结。**这些正是各家最核心的差异**，但把它们放进对照组会带来两个问题：

1. **成本**：LoCoMo 一个 scope 就有 400~660 条语料，6000 条 = 6000 次 LLM 调用，
   按网关的账号级限流，跑一轮要几个小时。
2. **不可复现**：LLM 判「该不该记」本身带随机性，两次跑的记忆集合就不同，
   分数差异分不清是「检索能力」还是「抽取运气」。

所以本对照测的是**「同一份记忆，不同的检索与组装能力」**——这是能公平测的那部分。
各家的 LLM 抽取路径单列，需要时用同一批语料另跑一套（带自己的适配器开关）。

## 加一个新适配器

1. 继承 `_benchmem.py` 的 `BaseSystem`，实现 `setup(scope, items)` 与 `recall(...)`；
2. 用 `self.embedder` 接管嵌入（把评测给的向量喂进去，别用框架自己的模型）；
3. 在文件末尾 `serve(System().handle)`；
4. 在 `run_head2head_bench.mjs` 的 `REGISTRY` 里登记。

注意两个坑（都是实测踩出来的）：

- **LangGraph 的 `fields` 必须写 `["content"]`**：写 `["$"]` 会把整个 value 序列化后去嵌入，
  向量查表落空、退化成哈希嵌入，语义检索直接跑偏（实测目标条目全部掉出候选池）。
- **mem0 不要一个 scope 一个实例**：mem0 初始化会做 qdrant 迁移并锁目录，
  第二个实例开同一个目录会撞 `WinError 32`。用单实例 + `user_id` 隔离作用域。
- **外部框架的条目字段名是 `source_event`，jq-memory 是 `sourceEvent`**：
  算「块内命中」之前必须先归一，否则外部框架的块内命中会永远是 0——
  而 hit@k 走的是候选池那条路，不受影响，这种 bug 藏在结果里很难发现。
  归一函数在 `benchmarks/h2h_common.mjs` 的 `toRenderable`，有单测盯着。
- **mem0 2.x 的 `search()` 用 `filters={...}` 而不是 `user_id=` 顶层参数**，
  顶层传 `user_id` 会直接抛 `ValueError`；`threshold` 默认 0.1 会卡掉低语义分候选，
  对照里显式传 `threshold=0.0` 给对手最大自由度。

