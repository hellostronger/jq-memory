# 召回权重与嵌入模型

这份文档讲三件事：jq-memory 的召回分数是怎么算的、这四个权重怎么配、怎么用公开基准把它调出来。

## 一、分数是怎么来的

每条候选记忆在召回时被打成一个标量分数，由四个分量线性加权得到：

```
score = w.vector     × 向量相似度        (0 ~ 1)
      + w.lexical    × 词面命中排名归一  (0 ~ 1)
      + w.decay      × 时间衰减          (0 ~ 1，半衰期 30 天)
      + w.importance × 重要度            (0 ~ 1)
```

| 分量 | 怎么算 | 说明 |
|---|---|---|
| `vector` | 查询向量与条目向量的余弦相似度 | 需要真正的语义嵌入才有意义；默认的本地哈希嵌入只是词面哈希，没有语义能力 |
| `lexical` | FTS5/BM25 命中排名归一化（最好 1，最差 0） | 没有命中时给 0.5 的中性值 |
| `decay` | `0.5^(天数/30)` | 越新的记忆越靠前 |
| `importance` | 写入时给的 `importance`，缺省 0.5 | 目前写入侧没暴露来源，通常是常数 |

默认值（与最初硬编码的一致）：

- 有向量时：`vector 0.5 / lexical 0.25 / decay 0.15 / importance 0.10`
- 无向量时：`vector 0 / lexical 0.60 / decay 0.25 / importance 0.15`

**权重不改变候选集，只改变排序。** 候选集由检索（词面 FTS + LIKE + 向量扫描）决定，三个分支共用同一条 SQL 的 WHERE，权限与失效过滤都在 SQL 里完成。权重是在候选集上重排，所以调参可以离线做，不必重跑检索。

## 二、怎么配

服务端 CLI 参数或环境变量，顺序固定为 `vector,lexical,decay,importance`：

```bash
# CLI
node packages/server/dist/bin.js --weights "0.45,0.35,0.1,0.1" ...

# 环境变量
JQ_MEMORY_WEIGHTS="0.45,0.35,0.1,0.1" node packages/server/dist/bin.js ...
```

非法权重（负数、非数字、四个都为零）**直接抛错拒绝启动**，不静默降级——权重算错会让召回整体失真，比启动失败难查得多。

代码层：

```ts
import { MemoryBackend, parseRecallWeights } from '@jq-memory/core'

const backend = new MemoryBackend({
  policy, store,
  weights: parseRecallWeights('0.45,0.35,0.1,0.1'),
})
```

调参时还可以让召回把**全部候选**连同打分拆解一起返回，用于离线换权重重排：

```ts
const res = backend.recall(principal, {
  query, scope, topK: 20, returnAllCandidates: true,
})
res.all   // 每条都带 scores: { vector, lexical, decay, importance }
res.entries // 按当前权重排好的 top-k
```

## 三、嵌入模型：本地哈希 vs 真模型

默认嵌入是**本地哈希嵌入**（`local-hash-v1`，256 维）：把中文单字/二元组和英文词哈希到固定维度。它完全离线可用，但它**没有语义能力**——"fields would Caroline pursue" 和 "Gonna continue my edu and check out career options" 在它眼里毫无关系。

要拿到好效果，向量那一路必须换成真正的语义模型。jq-memory 的嵌入是抽象接口，接什么都行：

```bash
# 任意 OpenAI 兼容 /embeddings 端点
node packages/server/dist/bin.js --embedding openai \
  --embedding-base-url http://127.0.0.1:8001/v1 \
  --embedding-model bge-small-en-v1.5
```

本机没有 GPU 时，一个够用的组合是 `BAAI/bge-small-en-v1.5`（384 维、~130MB、CPU 可跑）：

```bash
python -c "from huggingface_hub import snapshot_download; snapshot_download('BAAI/bge-small-en-v1.5', local_dir='benchmarks/models/bge-small-en-v1.5')"
```

中文为主的生产环境建议 `BAAI/bge-m3`（多语言，1024 维），CPU 上会慢一些。

## 四、怎么调：用公开基准而不是拍脑袋

仓库自带两个评测 harness，都不依赖 jq-eval 的后端：

| 脚本 | 干什么 | 需要 LLM 吗 |
|---|---|---|
| `benchmarks/run_retrieval_bench.mjs` | 只测检索层：hit_rate@k / recall@k / mrr@k，并可对权重做粗→细网格搜索 | 不需要 |
| `benchmarks/run_e2e_bench.mjs` | 端到端：召回 → 记忆块 → DeepSeek 作答 → 官方 LoCoMo F1 / LongMemEval judge | 需要 |

先预计算语义向量（一次性的，CPU 上跑几分钟）：

```bash
python benchmarks/embed_seeds.py --dataset locomo \
  --out benchmarks/embedded/locomo.json
python benchmarks/embed_seeds.py --dataset longmemeval \
  --out benchmarks/embedded/lme.json
```

然后跑检索层并搜权重：

```bash
# 默认权重的基线
node benchmarks/run_retrieval_bench.mjs --dataset locomo \
  --embeddings benchmarks/embedded/locomo.json

# 粗 -> 细网格搜索，给出最优权重
node benchmarks/run_retrieval_bench.mjs --dataset locomo \
  --embeddings benchmarks/embedded/locomo.json --grid
```

对比不同权重：

```bash
node benchmarks/run_retrieval_bench.mjs --dataset locomo \
  --embeddings benchmarks/embedded/locomo.json --weights 0.45,0.35,0.1,0.1
```

端到端需要 LLM，三种接法（`--llm`，默认 `auto`）：

| `--llm` | 说明 |
|---|---|
| `deepseek` | DeepSeek 官方 OpenAI 兼容端点，key 放 `benchmarks/.env.local`（已在 `.gitignore`） |
| `gateway` | 本机 MCode 网关，模型默认 `DeepSeek-Flash`；凭据运行时从已登录会话读，不落盘、不打印 |
| `minimax` | `config.yaml` 里 `custom_provider` 的 key |

```bash
# 有 DeepSeek key
node benchmarks/run_e2e_bench.mjs --dataset locomo \
  --embeddings benchmarks/embedded/locomo.json --topk 12 --budget 1600

# 没有 key：走本机网关
node benchmarks/run_e2e_bench.mjs --dataset locomo --llm gateway \
  --embeddings benchmarks/embedded/locomo.json --topk 12 --budget 1600

# 一次跑完矩阵（数据集 x 权重 x 提示词风格）
node benchmarks/run_e2e_suite.mjs --concurrency 8
```

`--prompt-style` 决定 reader 回答的详略：`jqeval`（默认，与 jq-eval 的适配器逐字一致）和 `short`（只要答案本身）。LoCoMo 的 token F1 对措辞很敏感，两档差出接近一倍，见 §7。

## 五、实测结果

环境：Windows 11 / Node 24 / Python 3.12 / **无 GPU**；语义嵌入用本地 `BAAI/bge-small-en-v1.5`（384 维，CPU 推理）；检索层指标 = 命中 `target_chunk_ids` 的题目占比。

### 5.1 先换嵌入，再谈权重：权重依赖嵌入模型

LoCoMo 前 400 题，同一份检索代码，只换嵌入与权重：

| 嵌入 | 权重 | hit@5 | hit@10 | hit@20 | mrr@20 |
|---|---|---|---|---|---|
| 本地哈希（默认，离线） | 默认 `0.5/0.25/0.15/0.10` | 0.443 | 0.525 | 0.570 | 0.339 |
| 本地哈希 | 向量重 `1.15/0.15/0/0` | 0.343 | 0.410 | **0.470** | 0.246 |
| bge-small-en-v1.5 | 默认 `0.5/0.25/0.15/0.10` | 0.603 | 0.718 | 0.805 | 0.460 |
| bge-small-en-v1.5 | 向量重 `1.15/0.15/0/0` | 0.642 | 0.760 | **0.823** | 0.503 |

**同一组权重，在哈希嵌入下把 hit@20 从 0.570 拉到 0.470（变差），在真语义嵌入下从 0.805 拉到 0.823（变好）。**

这就是「权重不是通用常数」的实证：哈希嵌入的向量分量只是词面哈希的另一种写法，把权重压给它等于放大噪声；换成真语义嵌入后，向量分量才承载语义信息，配重提高才有意义。

**默认的本地哈希嵌入是当前效果的第一瓶颈**——它没有语义能力，"What fields would Caroline be likely to pursue in her education?" 与 "Gonna continue my edu and check out career options" 在它眼里毫无关系。

### 5.2 调出来的预设：`semantic`

在两个基准上做粗→细网格搜索（`decay`/`importance` 固定为 0，只搜 `vector : lexical` 比例），结论一致：**真语义嵌入下，向量占比越高越好，0.8~0.9 附近饱和**。

于是加了一个命名预设（`--weights semantic` 可直接选用）：

| | vector | lexical | decay | importance |
|---|---|---|---|---|
| `default` | 0.5 | 0.25 | 0.15 | 0.10 |
| `lexical` | 0 | 0.7 | 0.2 | 0.1 |
| `semantic` | **0.8** | **0.15** | 0.1 | 0.05 |

**LoCoMo 全量（1986 题 / 10 段对话 / 5882 条种子，真语义嵌入）**

| 权重 | hit@1 | hit@5 | hit@10 | hit@20 | mrr@20 |
|---|---|---|---|---|---|
| 纯词面 `0/0.75/0/0` | 0.293 | 0.510 | 0.585 | 0.666 | 0.393 |
| 默认 `0.5/0.25/0.15/0.10` | 0.340 | 0.595 | 0.688 | 0.775 | 0.454 |
| **`semantic` `0.8/0.15/0.1/0.05`** | **0.359** | **0.622** | **0.706** | **0.781** | **0.475** |
| `0.9/0.15/0/0` | 0.362 | 0.624 | 0.709 | 0.784 | 0.478 |

**LongMemEval（500 题，每题 oracle 的 3 个答案 session + 5 组合成干扰项，平均候选 105）**

| 权重 | hit@1 | hit@5 | hit@10 | hit@20 | mrr@20 |
|---|---|---|---|---|---|
| 纯词面 `0/0.75/0/0` | 0.826 | 0.958 | 0.982 | 0.988 | 0.882 |
| 默认 `0.5/0.25/0.15/0.10` | 0.918 | 0.988 | 0.990 | 0.996 | 0.946 |
| **`semantic` `0.8/0.15/0.1/0.05`** | **0.944** | 0.986 | 0.992 | **0.998** | **0.963** |
| `1.0/0.15/0/0` | 0.956 | 0.988 | 0.992 | 0.998 | 0.970 |

两处都要点出来：

- **纯词面在 LoCoMo 上塌得很厉害**（hit@20 0.666，比默认低 11 个点）。词面检索在这些"问法与原文用词完全不同"的题上几乎失效，必须靠语义那一路兜。
- `semantic` 相对默认：LoCoMo hit@1 0.340 → 0.359、mrr@20 0.454 → 0.475；LongMemEval hit@1 0.918 → 0.944、mrr@20 0.946 → 0.963。**两个基准、四个指标一致变好**，所以它才是预设而不是某一个数据集上的过拟合。

### 5.3 候选池上限：还有 6% 是检索阶段丢的

> 口径提醒：候选抓取的上限是 `topK × 4`（带向量分支时 ×8），所以**候选池会随 top_k 变大**。
> hit@k 在不同 top_k 之间不可比——top_k 越大，竞争候选越多，同一个目标的名次反而可能更靠后。
> 本节的数字统一用 top_k=20 跑出来的。

把权重全部置零（所有候选同分）时，排序退化成写入顺序，此时"证据是否进了候选池"这一项本身被测了出来：**LoCoMo 全量 1986 题里有 93.8% 的题的证据进了候选池**。

也就是说：

- 排序这一层的空间：hit@20 从 0.781（`semantic`）到 0.938（上限），还有 16 个点；
- 候选生成这一层丢了 **6.2%** 的题——FTS / LIKE / 向量扫描三个分支合并去重后仍没把证据捞进来。想继续往上走，**该改的是候选生成（比如加 rerank、加 query 改写），不是继续调权重**。

### 5.4 decay 与 importance 在这两个基准里没有区分度

所有种子条目都是"刚写入"（`decay = 1`），`importance` 又恒为 0.5，这两个分量在候选之间是常数——权重给多少都不改变排序，网格搜索里它们那一列的分数完全相同。**这不是说它们没用**：真实场景里条目跨越数月、`importance` 由写入侧给出，它们才会起作用；但在基准上必须承认它们此刻不贡献任何区分度，不能拿它们解释分数。

## 六、对自定义 agent 意味着什么

- **权重由部署方定，不由 agent 定。** agent 通过 MCP / REST 召回，拿到的是已经按这套权重排好序的记忆块。调权重是运维动作，不暴露给模型——否则模型可以自己把权重调成对自己有利的。
- **agent 写入时带上 `subject` / `predicate` / `object`**，才能触发 jq-memory 的按键合并：同一个键写新值会自动顶替旧值，旧值封口留档。MCP 的 `memory_remember` 已经支持这三个参数。
- **召回块里带 `scores` 与 `conflicts`**（REST 返回体），agent 能看见分歧标注，可以据此追问或让用户确认。

## 七、端到端验证：权重到底值多少分

检索层数字好看不等于端到端好看。用真实 LLM 跑一遍才知道。

> 全部结论都可以一条命令复现：
> `node benchmarks/run_e2e_suite.mjs --group matrix` / `--group size` / `--group style` / `--group lme`，
> 跑完 `node benchmarks/summarize_e2e.mjs` 汇总。
> 归因拆分用 `node benchmarks/attribute_e2e.mjs --dump benchmarks/embedded/e2e-<配置>.json`。

**实验设置**

| 项 | 值 |
|---|---|
| reader / judge | `DeepSeek-Flash`（本机 MCode 网关，Anthropic Messages 协议；DeepSeek 官方 key 未到位时走这条路） |
| 数据集 | LoCoMo 分层抽样 497 题（`--stride 4`，跨 10 段对话均匀取样）；LongMemEval 分层抽样 250 题 + 5 组合成干扰项 |
| 嵌入 | 本地 `bge-small-en-v1.5`（384 维，CPU 推理） |
| 召回 | top_k=12，budget_tokens=1600（检索层指标另用 top_k=20 跑，见下） |
| 口径 | reader 提示词、答题模板、`locomo_f1`、`memory_judge` 全部与 jq-eval 逐字一致 |

> 另一个踩过的坑（已修）：候选池曾经会被 token 预算截断——`returnAllCandidates` 模式下，
> 预算一超就 `break` 出循环，候选集也跟着变短，等于「换一个预算就换一个候选池」，
> 「权重只影响排序、不影响候选集」这条前提就不成立。修法是预算只裁返回给调用方的条目，
> 候选池照收全；已加回归测试（`tests/canary/weights.test.ts`）。
>
> 还有一个坑：端到端跑权重对比时，`--weights` 必须真的传进检索层。
> 只在指标计算里换权重，记忆块还是默认权重排出来的——那样比的不是「权重对答案的影响」，
> 是「权重对指标的影响」。`collect()` 现在把 weights 传给 backend，A/B 实测过：
> 默认权重 hit@1 0.300，semantic 0.400，记忆块排序确实不同。

### 7.1 LoCoMo 端到端矩阵（497 题）

> 表里的 hit 列取自检索层 harness（top_k=20、完整候选池），端到端那几档的召回用的是 top_k=12 / budget 1600。
> 两者不能混着比：候选抓取上限是 `topK × 4`，top_k 越大候选池越大，hit 会变。

| 权重 | reader 提示词 | hit@1 | hit@5 | hit@10 | hit@20 | 端到端 F1 |
|---|---|---|---|---|---|---|
| 默认 0.5/0.25/0.15/0.1 | jqeval | 0.356 | 0.616 | 0.706 | 0.779 | 0.3568 |
| semantic 0.8/0.15/0.1/0.05 | jqeval | 0.378 | 0.646 | 0.726 | 0.785 | 0.3578 |
| 默认 0.5/0.25/0.15/0.1 | short | 0.356 | 0.616 | 0.706 | 0.779 | **0.5746** |
| semantic 0.8/0.15/0.1/0.05 | short | 0.378 | 0.646 | 0.726 | 0.785 | 0.5723 |

### 7.2 三个结论

**一、权重确实在改善排序，但端到端几乎不跟着涨。**

`semantic` 把 hit@1 从 0.356 抬到 0.378、mrr@20 从 0.472 抬到 0.496——排序是实打实变好了（五个题型全部变好：single_hop 0.630→0.650、multi_hop 0.589→0.628、temporal 0.753→0.766、adversarial 0.558→0.569、open_domain 0.325→0.338）。可端到端 F1 在 jqeval 提示词下只从 0.3568 动到 0.3578；换 short 提示词后甚至从 0.5746 微降到 0.5723（497 题上这点差异在噪声内）。

**二、端到端的第一瓶颈是 reader 的行为，不是排序。**

按「证据有没有进召回块」把每题拆开（`benchmarks/attribute_e2e.mjs`）：

| 分组 | 题数 | F1（short 提示词） |
|---|---|---|
| 证据进了 top-12 | 358 | 0.6513 |
| 证据没进 top-12 | 139 | 0.3690 |

再看 reader 干了什么：497 题里 **203 题（40.8%）回了「No information available」**。其中 104 题的标准答案本身就是「没有这条信息」（LoCoMo 第 5 类，拒答是对的），另外 **99 题是误拒答**——答案就在召回块里，reader 却说没有，这些题 F1 直接归零。

把误拒答修掉，LoCoMo F1 就能从 0.57 抬到 0.70 以上。**这不是调权重能解决的事。**

> **2026-12-25 补充修正**：这条结论的方向没错，但「瓶颈」这个词太粗。
> 在 [comparison.md](comparison.md) §9.4 的对照实测里，按题型拆开桥接后可以看到更精确的机制：
> 在**该答得出**的题型上，证据进块能带来 +0.09 ~ +0.30 的 F1 提升（single_hop +0.297）；
> 但 adversarial 题（标准答案就是「No information available」）在「没进块」那组里反而拿到高 F1，
> 把总体桥接差值从 +0.28 压到 +0.015。**也就是说端到端总分不是一把合适的尺子**，
> 比较记忆框架的检索能力要看检索层指标或按题型拆开的桥接，别看总分。

**三、reader 提示词对 token-F1 的影响比权重大一个量级。**

同一批题、同一批召回，只改 reader 提示词最后一句：

| reader 提示词 | 端到端 F1 | 作答组 F1 | 拒答率 |
|---|---|---|---|
| `jqeval`（与 jq-eval 逐字一致） | 0.3568 | 0.2698 | 40.8% |
| `short`（追加「只输出答案本身」） | 0.5746 | 0.6080 | 40.2% |

拒答率几乎没变，差别全在措辞：官方 `locomo_f1` 是 token 级 P/R/F1，reader 多写一句解释，precision 就掉一截。标准答案是 `Transgender woman`，答成 `Caroline is transgender — she describes her art as expressing her trans experience...` 只有 0.071 分。

**所以报 LoCoMo 分数必须写清 reader 提示词**，否则跨系统比较没有意义。

### 7.3 LongMemEval 端到端（250 题 + 5 组合成干扰项）

| 权重 | hit@1 | hit@5 | hit@10 | hit@20 | 端到端 memory_judge |
|---|---|---|---|---|---|
| 默认 0.5/0.25/0.15/0.1 | 0.912 | 0.984 | 0.984 | 0.996 | 0.5560（139/250，解析失败 0） |
| semantic 0.8/0.15/0.1/0.05 | 0.940 | 0.988 | 0.988 | 1.000 | **0.5760**（144/250，解析失败 0） |

LongMemEval 上权重的收益比 LoCoMo 清楚一点：hit@1 +0.028、hit@20 从 0.996 到 1.000、judge +0.020。六个题型里 multi-session 0.970→0.989、single-session-assistant 0.973→1.000、single-session-preference 0.883→0.900、temporal-reasoning 0.955→0.959 都变好，knowledge-update 与 single-session-user 本来就是满的。

但同样的归因故事更刺眼：

| 分组 | 题数 | judge |
|---|---|---|
| 证据进了 top-12 | 244（97.6%） | 0.5697 |
| 证据没进 top-12 | 6 | 0.0000 |

召回几乎全中（97.6%），**reader 却在一半的题上拒答**：250 题里 127 题（50.8%）回了「No information available」，而 LongMemEval 的标准答案里没有一条是「没有这条信息」——**127 题全是误拒答，judge 直接判 no**。

### 7.4 所以下一步该动哪里

把两套基准的归因放一起看，结论很一致：

| | 证据进召回块 | reader 误拒答 |
|---|---|---|
| LoCoMo（497 题） | 71.6% | 99 题（19.9%） |
| LongMemEval（250 题） | 97.6% | 127 题（50.8%） |

- **排序层**：还有余量但不是主战场。LoCoMo 候选池上限 93.8%（§5.3），调权重最多再救回 15 个点；而误拒答一票就吃掉 20 个点。
- **召回「给足证据」**：LoCoMo 上 28.4% 的题证据压根没进块（358/497），这些题是误拒答的主要来源之一（§7.5 的 top_k=4 实验反向印证了这点：块里少给证据，误拒答从 99 涨到 144）。
- **reader 策略**：LongMemEval 上证据进块率 97.6%，judge 却只有 55.6%——**证据在块里也拒答**，这部分是 reader 自己的选择（它宁可说「没有」也不猜），要靠作答策略或后处理来改。

要提分，优先做这三件事，都不是「再调一遍权重」：

1. **让召回块给足证据**：召回层的目标不是「更准的 top-1」，而是「答案一定在块里」——多召几条无害（LoCoMo 的 token-F1 只惩罚啰嗦，不惩罚多召回），少召一条就整题归零。
2. **改 reader 的作答策略**：证据在块里却拒答的那部分，靠提示词或后处理（先给最佳猜测、再决定是否拒答）来收。
3. **在块里标注相关度**，让 agent / reader 能区分「这条直接回答了问题」和「这条只是同一话题」。

### 7.5 试过但不成立的一条：把召回块剪短

看到 40-50% 的误拒答，直觉是「块里塞了太多无关条目，reader 面对一堆不确定的证据就变怂」，
于是去验证：**同权重、同提示词，只把 top_k 从 12 降到 4、budget 从 1600 降到 800**。

| 数据集 | top_k=12 | top_k=4 |
|---|---|---|
| LoCoMo 497 题（short） | F1 **0.5723**（误拒答 99） | F1 0.5049（误拒答 144） |
| LongMemEval 250 题（jqeval） | judge **0.5560**（误拒答 127） | judge 0.4960（误拒答 136） |

**假设不成立，而且方向正好相反**：块剪短了，误拒答不降反升（LoCoMo 99→144），分数也一起掉。

原因在归因表里看得很清楚：top_k=4 时证据进块的题从 358 掉到 291（LoCoMo），
reader 看不到答案，当然更倾向说「没有」。

所以**误拒答不是被无关条目吓出来的，而是被「答案压根没在块里」逼出来的**——
而「没在块里」这件事，恰恰是召回层该管的（排序、top_k、候选池上限），不是 reader 的错。

这个负结果也说明：`benchmarks/attribute_e2e.mjs` 这种归因拆分是必要的，
否则很容易把「召回没给够证据」误判成「reader 脾气怪」，然后去改错的地方。

### 7.6 真正有效的旋钮：把证据给足

上一节否掉了「块太长让 reader 变怂」，那就问反方向：**块太短，证据不够，reader 只好拒答？**

同一套权重（semantic）、同一套提示词（short），只动 `top_k` 与 `budget_tokens`：

| top_k / budget | 块内条目 | 每题 token | 证据进块 | reader 误拒答 | LoCoMo F1 |
|---|---|---|---|---|---|
| 4 / 800 | 4.0 | 562 | 58.6% | 144 | 0.5049 |
| 8 / 1200（**旧默认**） | 8.0 | 1016 | 65.8% | 120 | 0.5333 |
| 12 / 1600 | 12.0 | 1475 | 72.1% | 99 | 0.5723 |
| 16 / 2500（**新默认**） | 16.0 | 1924 | 76.5% | 86 | 0.5868 |
| 24 / 4000 | 24.0 | 2841 | 81.5% | 77 | **0.6106** |

LongMemEval 同理（默认权重、jqeval 提示词）：

| top_k / budget | 块内条目 | 每题 token | reader 误拒答 | memory_judge |
|---|---|---|---|---|
| 4 / 800 | 3.6 | 933 | 136 | 0.4960 |
| 12 / 1600 | 5.5 | 1679 | 127 | 0.5560 |
| 24 / 8000 | 23.6 | 7559 | 99 | **0.6440** |

链条很干净：**多召回 → 证据进块 → 误拒答变少 → 分数变高**。
LoCoMo 上 8/1200 → 24/4000 多花 1825 token/题，换来 +7.7 个点 F1；
LongMemEval 上 1600 → 8000 多花 5880 token/题，换来 +8.8 个点 judge。

**这比调权重的收益大一个量级**——权重换来的是排序，端到端只动了 0.1 个点；
而 `top_k` / `budget_tokens` 是**框架已经暴露给 agent 的旋钮**（REST 与 MCP 同名参数）。

两个坑：

1. **预算不够时 `top_k` 是空转的。** LongMemEval 在 budget=1600 时平均只有 5.5/12 条进块（预算卡死），LoCoMo 则是满的 12 条。调之前先看返回里的 `truncated` 与 `used_tokens`：`truncated=true` 就去调 `budget_tokens`，别去调 `top_k`。
2. **成本线性涨、收益递减。** LongMemEval 从 1600 到 8000，token 涨 4.5 倍才换来 8.8 个点；按「每 1000 token 换多少分」算，12/1600 是 0.33 judge/1000 token，24/8000 只有 0.085。**按自己场景量一遍再定档位**，别照抄。

据此把框架的默认档位从 `top_k=8 / budget_tokens=1200` 调到 `top_k=16 / budget_tokens=2500`
（`packages/core/src/recall.ts` 的 `DEFAULT_TOP_K` / `DEFAULT_BUDGET_TOKENS`），
MCP 工具的描述同步更新。核心与 REST 的默认也一起改了，免得同一个「默认」在两个入口行为不一样。

配套的 canary（`tests/canary/hybrid.test.ts`）把这两个常数钉住：以后谁要改默认档位，
会先看见测试变红，然后去看这张表。

### 7.7 记忆块的格式也在影响分数

`top_k` / `budget_tokens` 决定「块里有什么」，**块长什么样**同样影响 reader。
同一套权重（semantic）、同一套提示词（short）、同样的 top_k=16 / budget=2500，只换渲染样式：

| 块样式 | 每题 token | LoCoMo F1 |
|---|---|---|
| `full`：scope / 密级 / 置信度 / 来源 / 时间 + 内容 | 1928 | 0.5868 |
| `lean`：只给内容 | **848** | **0.6007** |
| `marked`：来源 / 时间 / 相关度 + 标出最相关的一条 | 1251 | 0.5850 |

两个结论：

1. **元数据主要是噪声。** 去掉 scope / 密级 / 置信度 / 来源 / 时间，分数不降反升 1.4 个点，token 少了 56%。原因和 §7.2 是同一个：reader 会把块里的元数据复述进答案，token-F1 的 precision 被稀释。
2. **「标出最相关的一条」这个想法没兑现**（又一次否掉的假设）。我原以为给 reader 一个「先看这条」的锚点能减少误拒答，实测 `marked` 反而比 `full` 低一点（0.5850 vs 0.5868，噪声内）。**误拒答不是「不知道该看哪条」造成的。**

所以 `lean` 是「又便宜又好」的那一档。但它有两个代价，必须说清楚：

- **块里不再显示 `密级` 标签。** 权限过滤本身没变（policy 在召回前就把无权条目裁掉了），但模型看不到「这条是 internal」这层信息了。需要它的 agent 去读 REST 返回里的 `entries`——scope / classification / confidence / sourceEvent 都在那儿。
- **`lean` 仍然保留「存在分歧，另见 …」的冲突标注。** 这条不能省：它是 jq-memory 的治理承诺，agent 靠它知道「这条和另一条取值不同」。canary 里专门钉了这一条。（基准里没有冲突条目，所以实测数字不受影响。）

默认仍然是 `full`（行为不变）；要省 token、提分就显式传 `block_style=lean`（REST 与 MCP 同名参数）。