# 多端共享与离线同步

本文回答一个问题：**怎么让多台设备共用一份记忆，并且在断网时也能记。**

## 一句话模型

每台设备跑一个**完整的本地 jq-memory 服务**（自己的 SQLite 库），断网时照常读写；
联网时用 `jq-memory-sync` 把变更与云端（或另一台设备）合并。

```
设备 A (本地 SQLite + 服务)   ←── 离线文件 / 在线同步 ──→   设备 B (本地 SQLite + 服务)
        ↕                                                      ↕
        └──────── 云端 jq-memory（可选，做汇聚与鉴权）────────┘
```

关键点：**本地库不是缓存，是一份完整的副本。** 断网时所有读写都正常，
联网后靠版本序裁决合并，而不是靠中心服务转发。

## 裁决规则：版本序最大者胜

每条记忆带两个字段：`clock`（逻辑时钟）与 `device_id`（设备标识）。
版本序 = `(clock, deviceId)`，clock 大者新；clock 相同则 deviceId 字典序大者新。

落败的一方**不删除**，降级成历史（写 `valid_to`），与项目既有「旧值不删只封口」一致。
所以合并之后，两端收敛到同一个当前值，历史都还在。

同一个 `subject + predicate` 在任何时刻只允许一条当前有效——合并时先封口旧的，
再落新的，顺序反了会撞 `one_current_fact` 唯一索引。

## 方式一：离线文件（导出 / 导入）

把变更底账导成 JSONL 文件，人工搬运（U 盘、网盘、邮件、AirDrop 都行）。

```bash
# 设备 A：导出
node packages/sync/dist/bin.js export \
  --db ./a.db --out ./memories.jsonl \
  --tenant t_acme --principal user:u_1024

# 设备 B：导入
node packages/sync/dist/bin.js import \
  --db ./b.db --in ./memories.jsonl \
  --tenant t_acme --principal user:u_1024
```

文件是 JSONL：第一行文件头，之后每行一条变更记录。

```json
{"format":"jq-memory-sync","version":1,"exportedAt":1798125161510,"deviceId":"dev-595d02cc","tenantId":"t_acme","count":12}
{"seq":1,"tenantId":"t_acme","principal":"user:u_1024","deviceId":"dev-a","clock":1,"op":"upsert","factId":"...","fact":{...},"at":1798125161510}
```

文件里存的是**变更**不是**快照**——这样导入方才能用同一套版本序规则裁决，
而不是把别人的当前值整条盖掉。重复导入同一份文件是幂等的。

跨租户的文件会被直接拒收（租户不匹配就报错），否则一份别人的文件就能把记忆灌进来。

## 方式二：在线同步（push / pull / daemon）

需要一台（或多台）可达的服务做汇聚。设备上的同步器定期把变更推上去、把别人的变更拉下来。

```bash
# 单轮同步
node packages/sync/dist/bin.js sync \
  --db ./local.db --url http://cloud:8787 --token $TOKEN \
  --tenant t_acme --principal user:u_1024

# 常驻自动同步（断网不影响本地读写，联网下一轮自动补上）
node packages/sync/dist/bin.js daemon \
  --db ./local.db --url http://cloud:8787 --token $TOKEN \
  --tenant t_acme --principal user:u_1024 --interval 30000
```

也可以用 `--auth auth.yaml` 让工具自己把 token 解析成主体与租户：

```bash
node packages/sync/dist/bin.js sync \
  --db ./local.db --url http://cloud:8787 \
  --token tok_user_1024 --auth auth.yaml
```

### 服务端接口

| 方法 | 路径 | 做什么 |
|---|---|---|
| POST | `/v1/sync/push` | 推一批变更；逐条按写入者身份重新鉴权后合并 |
| GET | `/v1/sync/pull?since=N` | 拉取变更；只返回本主体有权召回的部分 |

`sync` 是新的策略动作，需要在 `policy.yaml` 里显式放行：

```yaml
- id: sync-io
  effect: allow
  principals: ["role:owner", "role:reader"]
  actions: [sync]
  resources: ["*"]
```

## 权限边界

同步不会变成越权通道，三道闸：

1. **推送逐条重新鉴权**：每条变更按它自己声明的写入者判定写权限；
   推送方不能冒名代别人写入（`record.principal` 必须就是推送方），跨租户的一律拒。
2. **拉取按召回权限过滤**：只返回本主体有权 `recall` 的作用域与密级，别的直接不返回。
3. **本地库不是安全边界**：本地服务在召回时照样跑一遍策略，
   所以即使本地库里有别人的条目，无权主体也召不到。

## 命令速查

| 命令 | 作用 |
|---|---|
| `export --db <路径> --out <文件>` | 导出离线文件（JSONL） |
| `import --db <路径> --in <文件>` | 导入离线文件并合并 |
| `push --db <路径> --url <地址> --token <tok>` | 推送本地变更 |
| `pull --db <路径> --url <地址> --token <tok>` | 拉取远端变更 |
| `sync --db <路径> --url <地址> --token <tok>` | 推 + 拉一轮 |
| `daemon --db <路径> --url <地址> --token <tok> [--interval <毫秒>]` | 常驻自动同步 |

通用选项：`--tenant`、`--principal`、`--auth`、`--device-id`、`--interval`。
设备标识不给会自动生成一个并记在库里，下次跑还是同一个。

## 部署形态建议

| 形态 | 做法 | 说明 |
|---|---|---|
| 汇聚式 | 所有设备指向同一个服务 | 最简单；服务是唯一真相源 |
| 对等式 | 两台设备直接用离线文件互导 | 无中心，最适合「偶尔碰面」 |
| 离线优先 + 汇聚 | 每台设备本地跑服务，定期 sync 到云端 | 断网可用，联网收敛 |

**SQLite 的位置有讲究**：放**本机磁盘**。实测多进程共享同一个 SQLite 文件可行
（WAL + `BEGIN IMMEDIATE` 会把跨进程写入正确串行化），但放在 NAS/SMB 上文件锁不可靠，会损坏。
要真正的多实例高可用与水平扩展，还是得抽 `Store` 接口接 Postgres + pgvector——
接口已经抽好了（`packages/core/src/store.ts` 的 `Store`），换实现不动策略与审计。

## 已知边界

- **一个同步器一个主体**：推送时 `record.principal` 必须等于 token 对应的主体。
  一个同步器要同步多个主体的变更，需要多个 token 或后续加委托规则。
- **不处理向量同步**：向量表跟记忆同库，但换嵌入模型时旧向量不会自动重算。
- **变更日志只增不减**：`change_log` 目前没有压缩策略，长期运行要定期归档。
- **冲突是 LWW，不是投票**：同一个 key 两边都改，永远是版本序大的赢，
  不会像「冲突分歧标注」那样并列展示——那是召回层的语义，同步层不做。
