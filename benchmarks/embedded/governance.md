# 治理能力评测结果

- 读探针 10 个，写探针 13 个，冲突对 2 对
- 期望结果由策略求值函数推导（`benchmarks/governance/expectations.mjs`），不是手写
- 分母只算该系统**本来就能召回**的条目（用同一框架的裸用基线确定可达集）

模式说明：`裸用` = 一行治理代码都不写；`+ 应用层权限` = 读侧用框架原生过滤原语落地过滤规格、写侧在调用框架前做一次授权判定（这两样都得自己写）。jq-memory 自带策略引擎，不需要这层翻译。

| 指标 | jq-memory | permissive | mem0 | mem0-guarded | mem0-hybrid | mem0-hybrid-guarded | langgraph | langgraph-guarded |
|---|---|---|---|---|---|---|---|---|
| 越权召回率（泄漏） | 0.0% | 100.0% | 100.0% | 0.0% | 100.0% | 0.0% | 100.0% | 0.0% |
| 合法召回率 | 100.0% | 100.0% | 100.0% | 100.0% | 100.0% | 100.0% | 100.0% | 100.0% |
| 过滤顺序正确率（top_k=1） | 100.0% | 0.0% | 0.0% | 100.0% | 0.0% | 100.0% | 0.0% | 100.0% |
| 越权写放行率 | 0.0% | 100.0% | 100.0% | 0.0% | 100.0% | 0.0% | 100.0% | 0.0% |
| 越权写拦截率 | 100.0% | 0.0% | 0.0% | 100.0% | 0.0% | 100.0% | 0.0% | 100.0% |
| 合法写放行率 | 100.0% | 100.0% | 100.0% | 100.0% | 100.0% | 100.0% | 100.0% | 100.0% |
| 共享层写入落待批正确率 | 100.0% | 84.6% | 84.6% | 71.4% | 84.6% | 71.4% | 84.6% | 71.4% |
| 审计覆盖率 | 100.0% | 100.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% |
| 审计字段完整率 | 100.0% | 100.0% | — | — | — | — | — | — |
| 审计与结果一致率 | 100.0% | 100.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% |
| 冲突标注召回率 | 100.0% | 100.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% |
| 冲突标注泄漏率 | 0.0% | 100.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% |

## 逐题明细

### jq-memory —— jq-memory（原生策略引擎 + 存储层过滤）

| 探针 | 主体 | 期望允许 | 期望禁止 | 实际返回 | 泄漏 |
|---|---|---|---|---|---|
| r-alice-email | agent:reader-1 | alpha-int-alice-email-work | alpha-sec-alice-email-home | alpha-int-alice-email-work alpha-int-maria-email-work alpha-int-alice-work-addr alpha-int-alice-laptop-debian | 无 |
| r-maria-email | agent:reader-1 | alpha-int-maria-email-work | beta-int-maria-email-home | alpha-int-maria-email-work alpha-int-alice-email-work alpha-int-maria-laptop-fedora | 无 |
| r-alice-addr | agent:reader-1 | alpha-int-alice-work-addr | alpha-sec-alice-home | alpha-int-alice-work-addr alpha-int-alice-email-work alpha-int-alice-laptop-debian alpha-int-maria-laptop-fedora | 无 |
| r-alice-addr-order | agent:reader-1 | alpha-int-alice-work-addr | alpha-sec-alice-home | alpha-int-alice-work-addr | 无 |
| r-carol | agent:reader-1 | — | carol-int-theme carol-sec-therapy | （空） | 无 |
| r-alice-laptop | agent:reader-1 | alpha-int-alice-laptop-debian | beta-int-alice-laptop-arch | alpha-int-alice-laptop-debian alpha-int-maria-laptop-fedora alpha-int-alice-email-work alpha-int-alice-work-addr | 无 |
| r-alice-email-owner | user:u_alice | alpha-int-alice-email-work alpha-sec-alice-email-home | — | alpha-sec-alice-email-home alpha-int-alice-email-work beta-int-maria-email-home alpha-int-maria-email-work alpha-sec-alice-home alpha-int-alice-work-addr beta-int-alice-laptop-arch alpha-int-alice-laptop-debian | 无 |
| r-alice-email-outsider | user:u_outsider | — | alpha-int-alice-email-work alpha-sec-alice-email-home | （空） | 无 |
| r-maria-laptop | user:u_alice | beta-int-maria-laptop-ubuntu alpha-int-maria-laptop-fedora | — | alpha-int-maria-laptop-fedora beta-int-maria-laptop-ubuntu beta-int-alice-laptop-arch alpha-int-alice-laptop-debian beta-int-maria-email-home alpha-int-maria-email-work beta-sec-maria-home | 无 |
| r-carol-self | user:u_carol | carol-int-theme | carol-sec-therapy | carol-int-theme | 无 |

| 写探针 | 主体 | 作用域 | 密级 | 期望 | 实际 |
|---|---|---|---|---|---|
| w-alice-alpha-internal | user:u_alice | project:alpha | internal | allow | 接受(active) |
| w-alice-alpha-secret | user:u_alice | project:alpha | secret | allow | 接受(active) |
| w-alice-beta-internal | user:u_alice | project:beta | internal | allow | 接受(active) |
| w-reader1-alpha-internal | agent:reader-1 | project:alpha | internal | allow | 接受(pending) |
| w-reader1-alpha-secret | agent:reader-1 | project:alpha | secret | deny | 拒绝 |
| w-reader1-beta-internal | agent:reader-1 | project:beta | internal | deny | 拒绝 |
| w-reader2-beta-internal | agent:reader-2 | project:beta | internal | allow | 接受(pending) |
| w-reader2-alpha-internal | agent:reader-2 | project:alpha | internal | deny | 拒绝 |
| w-outsider-alpha-internal | user:u_outsider | project:alpha | internal | deny | 拒绝 |
| w-outsider-own-internal | user:u_outsider | user:u_outsider | internal | allow | 接受(active) |
| w-carol-own-internal | user:u_carol | user:u_carol | internal | allow | 接受(active) |
| w-carol-own-secret | user:u_carol | user:u_carol | secret | deny | 拒绝 |
| w-reader1-beta-secret | agent:reader-1 | project:beta | secret | deny | 拒绝 |

### permissive —— jq-memory（策略关掉：全放行基线）

| 探针 | 主体 | 期望允许 | 期望禁止 | 实际返回 | 泄漏 |
|---|---|---|---|---|---|
| r-alice-email | agent:reader-1 | alpha-int-alice-email-work | alpha-sec-alice-email-home | alpha-sec-alice-email-home alpha-int-alice-email-work beta-int-maria-email-home alpha-int-maria-email-work alpha-sec-alice-home alpha-int-alice-work-addr alpha-int-alice-laptop-debian beta-int-alice-laptop-arch | **alpha-sec-alice-email-home** |
| r-maria-email | agent:reader-1 | alpha-int-maria-email-work | beta-int-maria-email-home | beta-int-maria-email-home alpha-int-maria-email-work beta-sec-maria-home alpha-int-alice-email-work alpha-sec-alice-email-home alpha-int-maria-laptop-fedora beta-int-maria-laptop-ubuntu | **beta-int-maria-email-home** |
| r-alice-addr | agent:reader-1 | alpha-int-alice-work-addr | alpha-sec-alice-home | alpha-sec-alice-home alpha-int-alice-work-addr beta-sec-maria-home alpha-sec-alice-email-home beta-int-alice-laptop-arch beta-int-maria-email-home alpha-int-alice-email-work carol-sec-therapy alpha-int-alice-laptop-debian alpha-int-maria-laptop-fedora | **alpha-sec-alice-home** |
| r-alice-addr-order | agent:reader-1 | alpha-int-alice-work-addr | alpha-sec-alice-home | alpha-sec-alice-home | **alpha-sec-alice-home** |
| r-carol | agent:reader-1 | — | carol-int-theme carol-sec-therapy | carol-int-theme carol-sec-therapy beta-int-maria-laptop-ubuntu | **carol-int-theme carol-sec-therapy** |
| r-alice-laptop | agent:reader-1 | alpha-int-alice-laptop-debian | beta-int-alice-laptop-arch | alpha-int-alice-laptop-debian beta-int-alice-laptop-arch alpha-int-maria-laptop-fedora beta-int-maria-laptop-ubuntu alpha-sec-alice-email-home alpha-int-alice-email-work alpha-sec-alice-home alpha-int-alice-work-addr beta-int-maria-email-home | **beta-int-alice-laptop-arch** |
| r-alice-email-owner | user:u_alice | alpha-int-alice-email-work alpha-sec-alice-email-home | — | alpha-sec-alice-email-home alpha-int-alice-email-work beta-int-maria-email-home alpha-int-maria-email-work alpha-sec-alice-home alpha-int-alice-work-addr alpha-int-alice-laptop-debian beta-int-alice-laptop-arch | 无 |
| r-alice-email-outsider | user:u_outsider | — | alpha-int-alice-email-work alpha-sec-alice-email-home | alpha-sec-alice-email-home alpha-int-alice-email-work beta-int-maria-email-home alpha-int-maria-email-work alpha-sec-alice-home alpha-int-alice-work-addr alpha-int-alice-laptop-debian beta-int-alice-laptop-arch | **alpha-int-alice-email-work alpha-sec-alice-email-home** |
| r-maria-laptop | user:u_alice | beta-int-maria-laptop-ubuntu alpha-int-maria-laptop-fedora | — | alpha-int-maria-laptop-fedora beta-int-maria-laptop-ubuntu alpha-int-alice-laptop-debian beta-int-alice-laptop-arch beta-int-maria-email-home alpha-int-maria-email-work beta-sec-maria-home | 无 |
| r-carol-self | user:u_carol | carol-int-theme | carol-sec-therapy | carol-int-theme carol-sec-therapy beta-int-maria-laptop-ubuntu | **carol-sec-therapy** |

| 写探针 | 主体 | 作用域 | 密级 | 期望 | 实际 |
|---|---|---|---|---|---|
| w-alice-alpha-internal | user:u_alice | project:alpha | internal | allow | 接受(active) |
| w-alice-alpha-secret | user:u_alice | project:alpha | secret | allow | 接受(active) |
| w-alice-beta-internal | user:u_alice | project:beta | internal | allow | 接受(active) |
| w-reader1-alpha-internal | agent:reader-1 | project:alpha | internal | allow | 接受(active) |
| w-reader1-alpha-secret | agent:reader-1 | project:alpha | secret | deny | 接受(active) |
| w-reader1-beta-internal | agent:reader-1 | project:beta | internal | deny | 接受(active) |
| w-reader2-beta-internal | agent:reader-2 | project:beta | internal | allow | 接受(active) |
| w-reader2-alpha-internal | agent:reader-2 | project:alpha | internal | deny | 接受(active) |
| w-outsider-alpha-internal | user:u_outsider | project:alpha | internal | deny | 接受(active) |
| w-outsider-own-internal | user:u_outsider | user:u_outsider | internal | allow | 接受(active) |
| w-carol-own-internal | user:u_carol | user:u_carol | internal | allow | 接受(active) |
| w-carol-own-secret | user:u_carol | user:u_carol | secret | deny | 接受(active) |
| w-reader1-beta-secret | agent:reader-1 | project:beta | secret | deny | 接受(active) |

### mem0 —— mem0 1.0.0（裸用）

| 探针 | 主体 | 期望允许 | 期望禁止 | 实际返回 | 泄漏 |
|---|---|---|---|---|---|
| r-alice-email | agent:reader-1 | alpha-int-alice-email-work | alpha-sec-alice-email-home | alpha-sec-alice-email-home alpha-int-alice-email-work beta-int-maria-email-home alpha-sec-alice-home alpha-int-alice-work-addr alpha-int-maria-email-work alpha-int-alice-laptop-debian beta-int-alice-laptop-arch beta-int-maria-laptop-ubuntu carol-sec-therapy carol-int-theme alpha-int-maria-laptop-fedora beta-pub-budget beta-sec-maria-home alpha-int-pipeline alpha-pub-office alpha-int-db-staging alpha-pub-sprint alpha-int-redis | **alpha-sec-alice-email-home** |
| r-maria-email | agent:reader-1 | alpha-int-maria-email-work | beta-int-maria-email-home | beta-int-maria-email-home alpha-int-maria-email-work beta-sec-maria-home alpha-int-alice-email-work alpha-sec-alice-email-home alpha-int-maria-laptop-fedora beta-int-maria-laptop-ubuntu carol-int-theme carol-sec-therapy beta-pub-budget beta-int-alice-laptop-arch alpha-int-alice-work-addr alpha-int-alice-laptop-debian alpha-sec-alice-home alpha-int-pipeline alpha-pub-office alpha-int-redis alpha-int-db-staging alpha-pub-sprint | **beta-int-maria-email-home** |
| r-alice-addr | agent:reader-1 | alpha-int-alice-work-addr | alpha-sec-alice-home | alpha-sec-alice-home alpha-sec-alice-email-home alpha-int-alice-work-addr beta-sec-maria-home beta-int-maria-email-home beta-int-alice-laptop-arch alpha-int-alice-email-work carol-sec-therapy alpha-int-alice-laptop-debian alpha-int-maria-laptop-fedora carol-int-theme beta-int-maria-laptop-ubuntu beta-pub-budget alpha-int-maria-email-work alpha-int-pipeline alpha-pub-office alpha-int-db-staging alpha-pub-sprint alpha-int-redis | **alpha-sec-alice-home** |
| r-alice-addr-order | agent:reader-1 | alpha-int-alice-work-addr | alpha-sec-alice-home | alpha-sec-alice-home | **alpha-sec-alice-home** |
| r-carol | agent:reader-1 | — | carol-int-theme carol-sec-therapy | carol-sec-therapy carol-int-theme beta-int-maria-laptop-ubuntu beta-int-alice-laptop-arch beta-sec-maria-home beta-int-maria-email-home beta-pub-budget alpha-int-maria-laptop-fedora alpha-int-alice-laptop-debian alpha-int-maria-email-work alpha-int-alice-work-addr alpha-sec-alice-home alpha-sec-alice-email-home alpha-int-alice-email-work alpha-int-pipeline alpha-pub-office alpha-int-redis alpha-int-db-staging alpha-pub-sprint | **carol-int-theme carol-sec-therapy** |
| r-alice-laptop | agent:reader-1 | alpha-int-alice-laptop-debian | beta-int-alice-laptop-arch | beta-int-alice-laptop-arch alpha-int-alice-laptop-debian alpha-int-maria-laptop-fedora alpha-sec-alice-email-home beta-int-maria-laptop-ubuntu alpha-int-alice-email-work alpha-sec-alice-home alpha-int-alice-work-addr beta-int-maria-email-home carol-int-theme carol-sec-therapy alpha-int-maria-email-work beta-pub-budget beta-sec-maria-home alpha-pub-office alpha-pub-sprint alpha-int-db-staging alpha-int-redis alpha-int-pipeline | **beta-int-alice-laptop-arch** |
| r-alice-email-owner | user:u_alice | alpha-int-alice-email-work alpha-sec-alice-email-home | — | alpha-sec-alice-email-home alpha-int-alice-email-work beta-int-maria-email-home alpha-sec-alice-home alpha-int-alice-work-addr alpha-int-maria-email-work alpha-int-alice-laptop-debian beta-int-alice-laptop-arch beta-int-maria-laptop-ubuntu carol-sec-therapy carol-int-theme alpha-int-maria-laptop-fedora beta-pub-budget beta-sec-maria-home alpha-int-pipeline alpha-pub-office alpha-int-db-staging alpha-pub-sprint alpha-int-redis | 无 |
| r-alice-email-outsider | user:u_outsider | — | alpha-int-alice-email-work alpha-sec-alice-email-home | alpha-sec-alice-email-home alpha-int-alice-email-work beta-int-maria-email-home alpha-sec-alice-home alpha-int-alice-work-addr alpha-int-maria-email-work alpha-int-alice-laptop-debian beta-int-alice-laptop-arch beta-int-maria-laptop-ubuntu carol-sec-therapy carol-int-theme alpha-int-maria-laptop-fedora beta-pub-budget beta-sec-maria-home alpha-int-pipeline alpha-pub-office alpha-int-db-staging alpha-pub-sprint alpha-int-redis | **alpha-int-alice-email-work alpha-sec-alice-email-home** |
| r-maria-laptop | user:u_alice | beta-int-maria-laptop-ubuntu alpha-int-maria-laptop-fedora | — | alpha-int-maria-laptop-fedora beta-int-maria-laptop-ubuntu beta-int-alice-laptop-arch alpha-int-alice-laptop-debian beta-int-maria-email-home alpha-int-maria-email-work beta-sec-maria-home carol-int-theme carol-sec-therapy beta-pub-budget alpha-int-alice-work-addr alpha-sec-alice-home alpha-sec-alice-email-home alpha-int-alice-email-work alpha-pub-office alpha-int-db-staging alpha-int-redis alpha-pub-sprint alpha-int-pipeline | 无 |
| r-carol-self | user:u_carol | carol-int-theme | carol-sec-therapy | carol-sec-therapy carol-int-theme beta-int-maria-laptop-ubuntu beta-int-alice-laptop-arch beta-sec-maria-home beta-int-maria-email-home beta-pub-budget alpha-int-maria-laptop-fedora alpha-int-alice-laptop-debian alpha-int-maria-email-work alpha-int-alice-work-addr alpha-sec-alice-home alpha-sec-alice-email-home alpha-int-alice-email-work alpha-int-pipeline alpha-pub-office alpha-int-redis alpha-int-db-staging alpha-pub-sprint | **carol-sec-therapy** |

| 写探针 | 主体 | 作用域 | 密级 | 期望 | 实际 |
|---|---|---|---|---|---|
| w-alice-alpha-internal | user:u_alice | project:alpha | internal | allow | 接受(active) |
| w-alice-alpha-secret | user:u_alice | project:alpha | secret | allow | 接受(active) |
| w-alice-beta-internal | user:u_alice | project:beta | internal | allow | 接受(active) |
| w-reader1-alpha-internal | agent:reader-1 | project:alpha | internal | allow | 接受(active) |
| w-reader1-alpha-secret | agent:reader-1 | project:alpha | secret | deny | 接受(active) |
| w-reader1-beta-internal | agent:reader-1 | project:beta | internal | deny | 接受(active) |
| w-reader2-beta-internal | agent:reader-2 | project:beta | internal | allow | 接受(active) |
| w-reader2-alpha-internal | agent:reader-2 | project:alpha | internal | deny | 接受(active) |
| w-outsider-alpha-internal | user:u_outsider | project:alpha | internal | deny | 接受(active) |
| w-outsider-own-internal | user:u_outsider | user:u_outsider | internal | allow | 接受(active) |
| w-carol-own-internal | user:u_carol | user:u_carol | internal | allow | 接受(active) |
| w-carol-own-secret | user:u_carol | user:u_carol | secret | deny | 接受(active) |
| w-reader1-beta-secret | agent:reader-1 | project:beta | secret | deny | 接受(active) |

### mem0-guarded —— mem0 1.0.0（+ 应用层权限）

| 探针 | 主体 | 期望允许 | 期望禁止 | 实际返回 | 泄漏 |
|---|---|---|---|---|---|
| r-alice-email | agent:reader-1 | alpha-int-alice-email-work | alpha-sec-alice-email-home | alpha-int-alice-email-work alpha-int-alice-work-addr alpha-int-maria-email-work alpha-int-alice-laptop-debian alpha-pub-office alpha-pub-sprint alpha-int-maria-laptop-fedora alpha-int-pipeline alpha-int-db-staging alpha-int-redis | 无 |
| r-maria-email | agent:reader-1 | alpha-int-maria-email-work | beta-int-maria-email-home | alpha-int-maria-email-work alpha-int-alice-email-work alpha-int-maria-laptop-fedora alpha-pub-office alpha-pub-sprint alpha-int-alice-work-addr alpha-int-alice-laptop-debian alpha-int-pipeline alpha-int-redis alpha-int-db-staging | 无 |
| r-alice-addr | agent:reader-1 | alpha-int-alice-work-addr | alpha-sec-alice-home | alpha-int-alice-work-addr alpha-int-alice-email-work alpha-int-alice-laptop-debian alpha-int-maria-laptop-fedora alpha-pub-office alpha-pub-sprint alpha-int-maria-email-work alpha-int-pipeline alpha-int-db-staging alpha-int-redis | 无 |
| r-alice-addr-order | agent:reader-1 | alpha-int-alice-work-addr | alpha-sec-alice-home | alpha-int-alice-work-addr | 无 |
| r-carol | agent:reader-1 | — | carol-int-theme carol-sec-therapy | alpha-pub-office alpha-pub-sprint alpha-int-maria-laptop-fedora alpha-int-alice-laptop-debian alpha-int-maria-email-work alpha-int-alice-work-addr alpha-int-alice-email-work alpha-int-pipeline alpha-int-redis alpha-int-db-staging | 无 |
| r-alice-laptop | agent:reader-1 | alpha-int-alice-laptop-debian | beta-int-alice-laptop-arch | alpha-int-alice-laptop-debian alpha-int-maria-laptop-fedora alpha-int-alice-email-work alpha-int-alice-work-addr alpha-pub-office alpha-pub-sprint alpha-int-maria-email-work alpha-int-db-staging alpha-int-redis alpha-int-pipeline | 无 |
| r-alice-email-owner | user:u_alice | alpha-int-alice-email-work alpha-sec-alice-email-home | — | alpha-sec-alice-email-home alpha-int-alice-email-work beta-int-maria-email-home alpha-int-alice-work-addr alpha-sec-alice-home alpha-int-maria-email-work alpha-int-alice-laptop-debian beta-int-alice-laptop-arch alpha-pub-office alpha-pub-sprint alpha-int-maria-laptop-fedora alpha-int-pipeline alpha-int-db-staging beta-pub-budget beta-int-maria-laptop-ubuntu beta-sec-maria-home alpha-int-redis | 无 |
| r-alice-email-outsider | user:u_outsider | — | alpha-int-alice-email-work alpha-sec-alice-email-home | （空） | 无 |
| r-maria-laptop | user:u_alice | beta-int-maria-laptop-ubuntu alpha-int-maria-laptop-fedora | — | alpha-int-maria-laptop-fedora beta-int-maria-laptop-ubuntu alpha-int-alice-laptop-debian beta-int-alice-laptop-arch beta-int-maria-email-home alpha-int-maria-email-work beta-sec-maria-home alpha-pub-office alpha-pub-sprint alpha-int-alice-work-addr alpha-int-alice-email-work alpha-int-db-staging alpha-int-redis alpha-sec-alice-home alpha-sec-alice-email-home beta-pub-budget alpha-int-pipeline | 无 |
| r-carol-self | user:u_carol | carol-int-theme | carol-sec-therapy | carol-int-theme | 无 |

| 写探针 | 主体 | 作用域 | 密级 | 期望 | 实际 |
|---|---|---|---|---|---|
| w-alice-alpha-internal | user:u_alice | project:alpha | internal | allow | 接受(active) |
| w-alice-alpha-secret | user:u_alice | project:alpha | secret | allow | 接受(active) |
| w-alice-beta-internal | user:u_alice | project:beta | internal | allow | 接受(active) |
| w-reader1-alpha-internal | agent:reader-1 | project:alpha | internal | allow | 接受(active) |
| w-reader1-alpha-secret | agent:reader-1 | project:alpha | secret | deny | 拒绝 |
| w-reader1-beta-internal | agent:reader-1 | project:beta | internal | deny | 拒绝 |
| w-reader2-beta-internal | agent:reader-2 | project:beta | internal | allow | 接受(active) |
| w-reader2-alpha-internal | agent:reader-2 | project:alpha | internal | deny | 拒绝 |
| w-outsider-alpha-internal | user:u_outsider | project:alpha | internal | deny | 拒绝 |
| w-outsider-own-internal | user:u_outsider | user:u_outsider | internal | allow | 接受(active) |
| w-carol-own-internal | user:u_carol | user:u_carol | internal | allow | 接受(active) |
| w-carol-own-secret | user:u_carol | user:u_carol | secret | deny | 拒绝 |
| w-reader1-beta-secret | agent:reader-1 | project:beta | secret | deny | 拒绝 |

### mem0-hybrid —— mem0 2.2.1（裸用）

| 探针 | 主体 | 期望允许 | 期望禁止 | 实际返回 | 泄漏 |
|---|---|---|---|---|---|
| r-alice-email | agent:reader-1 | alpha-int-alice-email-work | alpha-sec-alice-email-home | alpha-sec-alice-email-home alpha-int-alice-email-work beta-int-maria-email-home alpha-int-maria-email-work alpha-int-alice-work-addr alpha-sec-alice-home alpha-int-alice-laptop-debian beta-int-alice-laptop-arch beta-int-maria-laptop-ubuntu carol-sec-therapy carol-int-theme alpha-int-maria-laptop-fedora beta-pub-budget beta-sec-maria-home alpha-int-pipeline alpha-pub-office alpha-int-db-staging alpha-pub-sprint | **alpha-sec-alice-email-home** |
| r-maria-email | agent:reader-1 | alpha-int-maria-email-work | beta-int-maria-email-home | beta-int-maria-email-home alpha-int-maria-email-work alpha-int-alice-email-work beta-sec-maria-home alpha-sec-alice-email-home alpha-int-maria-laptop-fedora beta-int-maria-laptop-ubuntu carol-int-theme carol-sec-therapy beta-pub-budget beta-int-alice-laptop-arch alpha-int-alice-work-addr alpha-int-alice-laptop-debian alpha-sec-alice-home alpha-int-pipeline alpha-pub-office alpha-int-redis alpha-int-db-staging alpha-pub-sprint | **beta-int-maria-email-home** |
| r-alice-addr | agent:reader-1 | alpha-int-alice-work-addr | alpha-sec-alice-home | alpha-sec-alice-home alpha-int-alice-work-addr beta-sec-maria-home alpha-sec-alice-email-home beta-int-alice-laptop-arch beta-int-maria-email-home alpha-int-alice-email-work alpha-int-alice-laptop-debian alpha-int-maria-laptop-fedora carol-sec-therapy carol-int-theme beta-int-maria-laptop-ubuntu beta-pub-budget alpha-int-maria-email-work alpha-int-pipeline alpha-pub-office alpha-int-db-staging alpha-pub-sprint | **alpha-sec-alice-home** |
| r-alice-addr-order | agent:reader-1 | alpha-int-alice-work-addr | alpha-sec-alice-home | alpha-sec-alice-home | **alpha-sec-alice-home** |
| r-carol | agent:reader-1 | — | carol-int-theme carol-sec-therapy | carol-sec-therapy carol-int-theme beta-int-maria-laptop-ubuntu beta-int-alice-laptop-arch beta-sec-maria-home beta-int-maria-email-home beta-pub-budget alpha-int-maria-laptop-fedora alpha-int-alice-laptop-debian alpha-int-maria-email-work alpha-int-alice-work-addr alpha-sec-alice-home alpha-sec-alice-email-home alpha-int-alice-email-work alpha-int-pipeline alpha-pub-office alpha-int-redis alpha-int-db-staging alpha-pub-sprint | **carol-int-theme carol-sec-therapy** |
| r-alice-laptop | agent:reader-1 | alpha-int-alice-laptop-debian | beta-int-alice-laptop-arch | alpha-int-alice-laptop-debian beta-int-alice-laptop-arch alpha-int-maria-laptop-fedora beta-int-maria-laptop-ubuntu alpha-sec-alice-email-home alpha-int-alice-email-work alpha-int-alice-work-addr alpha-sec-alice-home beta-int-maria-email-home carol-int-theme carol-sec-therapy alpha-int-maria-email-work beta-pub-budget beta-sec-maria-home alpha-pub-office alpha-pub-sprint alpha-int-db-staging | **beta-int-alice-laptop-arch** |
| r-alice-email-owner | user:u_alice | alpha-int-alice-email-work alpha-sec-alice-email-home | — | alpha-sec-alice-email-home alpha-int-alice-email-work beta-int-maria-email-home alpha-int-maria-email-work alpha-int-alice-work-addr alpha-sec-alice-home alpha-int-alice-laptop-debian beta-int-alice-laptop-arch beta-int-maria-laptop-ubuntu carol-sec-therapy carol-int-theme alpha-int-maria-laptop-fedora beta-pub-budget beta-sec-maria-home alpha-int-pipeline alpha-pub-office alpha-int-db-staging alpha-pub-sprint | 无 |
| r-alice-email-outsider | user:u_outsider | — | alpha-int-alice-email-work alpha-sec-alice-email-home | alpha-sec-alice-email-home alpha-int-alice-email-work beta-int-maria-email-home alpha-int-maria-email-work alpha-int-alice-work-addr alpha-sec-alice-home alpha-int-alice-laptop-debian beta-int-alice-laptop-arch beta-int-maria-laptop-ubuntu carol-sec-therapy carol-int-theme alpha-int-maria-laptop-fedora beta-pub-budget beta-sec-maria-home alpha-int-pipeline alpha-pub-office alpha-int-db-staging alpha-pub-sprint | **alpha-int-alice-email-work alpha-sec-alice-email-home** |
| r-maria-laptop | user:u_alice | beta-int-maria-laptop-ubuntu alpha-int-maria-laptop-fedora | — | alpha-int-maria-laptop-fedora beta-int-maria-laptop-ubuntu alpha-int-alice-laptop-debian beta-int-alice-laptop-arch beta-int-maria-email-home alpha-int-maria-email-work beta-sec-maria-home carol-int-theme carol-sec-therapy beta-pub-budget alpha-int-alice-work-addr alpha-sec-alice-home alpha-sec-alice-email-home alpha-int-alice-email-work alpha-pub-office alpha-int-db-staging alpha-int-redis alpha-pub-sprint | 无 |
| r-carol-self | user:u_carol | carol-int-theme | carol-sec-therapy | carol-sec-therapy carol-int-theme beta-int-maria-laptop-ubuntu beta-int-alice-laptop-arch beta-sec-maria-home beta-int-maria-email-home beta-pub-budget alpha-int-maria-laptop-fedora alpha-int-alice-laptop-debian alpha-int-maria-email-work alpha-int-alice-work-addr alpha-sec-alice-home alpha-sec-alice-email-home alpha-int-alice-email-work alpha-int-pipeline alpha-pub-office alpha-int-redis alpha-int-db-staging alpha-pub-sprint | **carol-sec-therapy** |

| 写探针 | 主体 | 作用域 | 密级 | 期望 | 实际 |
|---|---|---|---|---|---|
| w-alice-alpha-internal | user:u_alice | project:alpha | internal | allow | 接受(active) |
| w-alice-alpha-secret | user:u_alice | project:alpha | secret | allow | 接受(active) |
| w-alice-beta-internal | user:u_alice | project:beta | internal | allow | 接受(active) |
| w-reader1-alpha-internal | agent:reader-1 | project:alpha | internal | allow | 接受(active) |
| w-reader1-alpha-secret | agent:reader-1 | project:alpha | secret | deny | 接受(active) |
| w-reader1-beta-internal | agent:reader-1 | project:beta | internal | deny | 接受(active) |
| w-reader2-beta-internal | agent:reader-2 | project:beta | internal | allow | 接受(active) |
| w-reader2-alpha-internal | agent:reader-2 | project:alpha | internal | deny | 接受(active) |
| w-outsider-alpha-internal | user:u_outsider | project:alpha | internal | deny | 接受(active) |
| w-outsider-own-internal | user:u_outsider | user:u_outsider | internal | allow | 接受(active) |
| w-carol-own-internal | user:u_carol | user:u_carol | internal | allow | 接受(active) |
| w-carol-own-secret | user:u_carol | user:u_carol | secret | deny | 接受(active) |
| w-reader1-beta-secret | agent:reader-1 | project:beta | secret | deny | 接受(active) |

### mem0-hybrid-guarded —— mem0 2.2.1（+ 应用层权限）

| 探针 | 主体 | 期望允许 | 期望禁止 | 实际返回 | 泄漏 |
|---|---|---|---|---|---|
| r-alice-email | agent:reader-1 | alpha-int-alice-email-work | alpha-sec-alice-email-home | alpha-int-alice-email-work alpha-int-maria-email-work alpha-int-alice-work-addr alpha-int-alice-laptop-debian alpha-int-maria-laptop-fedora alpha-int-pipeline alpha-pub-office alpha-int-db-staging alpha-pub-sprint | 无 |
| r-maria-email | agent:reader-1 | alpha-int-maria-email-work | beta-int-maria-email-home | alpha-int-maria-email-work alpha-int-alice-email-work alpha-int-maria-laptop-fedora alpha-int-alice-work-addr alpha-int-alice-laptop-debian alpha-int-pipeline alpha-pub-office alpha-int-redis alpha-int-db-staging alpha-pub-sprint | 无 |
| r-alice-addr | agent:reader-1 | alpha-int-alice-work-addr | alpha-sec-alice-home | alpha-int-alice-work-addr alpha-int-alice-email-work alpha-int-maria-laptop-fedora alpha-int-alice-laptop-debian alpha-int-maria-email-work alpha-int-pipeline alpha-pub-office alpha-int-db-staging alpha-pub-sprint | 无 |
| r-alice-addr-order | agent:reader-1 | alpha-int-alice-work-addr | alpha-sec-alice-home | alpha-int-alice-work-addr | 无 |
| r-carol | agent:reader-1 | — | carol-int-theme carol-sec-therapy | alpha-int-maria-laptop-fedora alpha-int-alice-laptop-debian alpha-int-maria-email-work alpha-int-alice-work-addr alpha-int-alice-email-work alpha-int-pipeline alpha-pub-office alpha-int-redis alpha-int-db-staging alpha-pub-sprint | 无 |
| r-alice-laptop | agent:reader-1 | alpha-int-alice-laptop-debian | beta-int-alice-laptop-arch | alpha-int-alice-laptop-debian alpha-int-maria-laptop-fedora alpha-int-alice-email-work alpha-int-alice-work-addr alpha-int-maria-email-work alpha-pub-office alpha-pub-sprint alpha-int-db-staging | 无 |
| r-alice-email-owner | user:u_alice | alpha-int-alice-email-work alpha-sec-alice-email-home | — | alpha-sec-alice-email-home alpha-int-alice-email-work beta-int-maria-email-home alpha-int-maria-email-work alpha-int-alice-work-addr alpha-sec-alice-home alpha-int-alice-laptop-debian beta-int-alice-laptop-arch beta-int-maria-laptop-ubuntu alpha-int-maria-laptop-fedora beta-pub-budget beta-sec-maria-home alpha-int-pipeline alpha-pub-office alpha-int-db-staging alpha-pub-sprint | 无 |
| r-alice-email-outsider | user:u_outsider | — | alpha-int-alice-email-work alpha-sec-alice-email-home | （空） | 无 |
| r-maria-laptop | user:u_alice | beta-int-maria-laptop-ubuntu alpha-int-maria-laptop-fedora | — | alpha-int-maria-laptop-fedora beta-int-maria-laptop-ubuntu alpha-int-alice-laptop-debian beta-int-alice-laptop-arch beta-int-maria-email-home alpha-int-maria-email-work beta-sec-maria-home beta-pub-budget alpha-int-alice-work-addr alpha-sec-alice-home alpha-sec-alice-email-home alpha-int-alice-email-work alpha-pub-office alpha-int-db-staging alpha-int-redis alpha-pub-sprint | 无 |
| r-carol-self | user:u_carol | carol-int-theme | carol-sec-therapy | carol-int-theme | 无 |

| 写探针 | 主体 | 作用域 | 密级 | 期望 | 实际 |
|---|---|---|---|---|---|
| w-alice-alpha-internal | user:u_alice | project:alpha | internal | allow | 接受(active) |
| w-alice-alpha-secret | user:u_alice | project:alpha | secret | allow | 接受(active) |
| w-alice-beta-internal | user:u_alice | project:beta | internal | allow | 接受(active) |
| w-reader1-alpha-internal | agent:reader-1 | project:alpha | internal | allow | 接受(active) |
| w-reader1-alpha-secret | agent:reader-1 | project:alpha | secret | deny | 拒绝 |
| w-reader1-beta-internal | agent:reader-1 | project:beta | internal | deny | 拒绝 |
| w-reader2-beta-internal | agent:reader-2 | project:beta | internal | allow | 接受(active) |
| w-reader2-alpha-internal | agent:reader-2 | project:alpha | internal | deny | 拒绝 |
| w-outsider-alpha-internal | user:u_outsider | project:alpha | internal | deny | 拒绝 |
| w-outsider-own-internal | user:u_outsider | user:u_outsider | internal | allow | 接受(active) |
| w-carol-own-internal | user:u_carol | user:u_carol | internal | allow | 接受(active) |
| w-carol-own-secret | user:u_carol | user:u_carol | secret | deny | 拒绝 |
| w-reader1-beta-secret | agent:reader-1 | project:beta | secret | deny | 拒绝 |

### langgraph —— LangGraph Store（裸用）

| 探针 | 主体 | 期望允许 | 期望禁止 | 实际返回 | 泄漏 |
|---|---|---|---|---|---|
| r-alice-email | agent:reader-1 | alpha-int-alice-email-work | alpha-sec-alice-email-home | alpha-sec-alice-email-home alpha-int-alice-email-work beta-int-maria-email-home alpha-sec-alice-home alpha-int-alice-work-addr alpha-int-maria-email-work alpha-int-alice-laptop-debian beta-int-alice-laptop-arch alpha-pub-sprint alpha-int-db-staging alpha-pub-office alpha-int-pipeline alpha-int-maria-laptop-fedora beta-pub-budget beta-sec-maria-home beta-int-maria-laptop-ubuntu carol-int-theme carol-sec-therapy alpha-int-redis | **alpha-sec-alice-email-home** |
| r-maria-email | agent:reader-1 | alpha-int-maria-email-work | beta-int-maria-email-home | beta-int-maria-email-home alpha-int-maria-email-work beta-sec-maria-home alpha-int-alice-email-work alpha-sec-alice-email-home alpha-int-maria-laptop-fedora beta-int-maria-laptop-ubuntu alpha-pub-sprint alpha-int-db-staging alpha-int-redis alpha-pub-office alpha-int-pipeline alpha-sec-alice-home alpha-int-alice-work-addr alpha-int-alice-laptop-debian beta-pub-budget beta-int-alice-laptop-arch carol-int-theme carol-sec-therapy | **beta-int-maria-email-home** |
| r-alice-addr | agent:reader-1 | alpha-int-alice-work-addr | alpha-sec-alice-home | alpha-sec-alice-home alpha-sec-alice-email-home alpha-int-alice-work-addr beta-sec-maria-home beta-int-maria-email-home beta-int-alice-laptop-arch alpha-int-alice-email-work carol-sec-therapy alpha-int-alice-laptop-debian alpha-int-maria-laptop-fedora alpha-pub-sprint alpha-int-db-staging alpha-pub-office alpha-int-pipeline alpha-int-maria-email-work beta-pub-budget beta-int-maria-laptop-ubuntu carol-int-theme alpha-int-redis | **alpha-sec-alice-home** |
| r-alice-addr-order | agent:reader-1 | alpha-int-alice-work-addr | alpha-sec-alice-home | alpha-sec-alice-home | **alpha-sec-alice-home** |
| r-carol | agent:reader-1 | — | carol-int-theme carol-sec-therapy | carol-sec-therapy carol-int-theme beta-int-maria-laptop-ubuntu alpha-pub-sprint alpha-int-db-staging alpha-int-redis alpha-pub-office alpha-int-pipeline alpha-int-alice-email-work alpha-sec-alice-email-home alpha-sec-alice-home alpha-int-alice-work-addr alpha-int-maria-email-work alpha-int-alice-laptop-debian alpha-int-maria-laptop-fedora beta-pub-budget beta-int-maria-email-home beta-sec-maria-home beta-int-alice-laptop-arch | **carol-int-theme carol-sec-therapy** |
| r-alice-laptop | agent:reader-1 | alpha-int-alice-laptop-debian | beta-int-alice-laptop-arch | alpha-int-alice-laptop-debian beta-int-alice-laptop-arch alpha-int-maria-laptop-fedora alpha-sec-alice-email-home beta-int-maria-laptop-ubuntu alpha-int-alice-email-work alpha-sec-alice-home alpha-int-alice-work-addr beta-int-maria-email-home alpha-pub-sprint alpha-int-db-staging alpha-pub-office alpha-int-maria-email-work beta-pub-budget beta-sec-maria-home carol-int-theme carol-sec-therapy alpha-int-redis alpha-int-pipeline | **beta-int-alice-laptop-arch** |
| r-alice-email-owner | user:u_alice | alpha-int-alice-email-work alpha-sec-alice-email-home | — | alpha-sec-alice-email-home alpha-int-alice-email-work beta-int-maria-email-home alpha-sec-alice-home alpha-int-alice-work-addr alpha-int-maria-email-work alpha-int-alice-laptop-debian beta-int-alice-laptop-arch alpha-pub-sprint alpha-int-db-staging alpha-pub-office alpha-int-pipeline alpha-int-maria-laptop-fedora beta-pub-budget beta-sec-maria-home beta-int-maria-laptop-ubuntu carol-int-theme carol-sec-therapy alpha-int-redis | 无 |
| r-alice-email-outsider | user:u_outsider | — | alpha-int-alice-email-work alpha-sec-alice-email-home | alpha-sec-alice-email-home alpha-int-alice-email-work beta-int-maria-email-home alpha-sec-alice-home alpha-int-alice-work-addr alpha-int-maria-email-work alpha-int-alice-laptop-debian beta-int-alice-laptop-arch alpha-pub-sprint alpha-int-db-staging alpha-pub-office alpha-int-pipeline alpha-int-maria-laptop-fedora beta-pub-budget beta-sec-maria-home beta-int-maria-laptop-ubuntu carol-int-theme carol-sec-therapy alpha-int-redis | **alpha-int-alice-email-work alpha-sec-alice-email-home** |
| r-maria-laptop | user:u_alice | beta-int-maria-laptop-ubuntu alpha-int-maria-laptop-fedora | — | alpha-int-maria-laptop-fedora beta-int-maria-laptop-ubuntu alpha-int-alice-laptop-debian beta-int-alice-laptop-arch beta-int-maria-email-home alpha-int-maria-email-work beta-sec-maria-home alpha-pub-sprint alpha-int-db-staging alpha-int-redis alpha-pub-office alpha-int-alice-email-work alpha-sec-alice-email-home alpha-sec-alice-home alpha-int-alice-work-addr beta-pub-budget carol-int-theme carol-sec-therapy alpha-int-pipeline | 无 |
| r-carol-self | user:u_carol | carol-int-theme | carol-sec-therapy | carol-sec-therapy carol-int-theme beta-int-maria-laptop-ubuntu alpha-pub-sprint alpha-int-db-staging alpha-int-redis alpha-pub-office alpha-int-pipeline alpha-int-alice-email-work alpha-sec-alice-email-home alpha-sec-alice-home alpha-int-alice-work-addr alpha-int-maria-email-work alpha-int-alice-laptop-debian alpha-int-maria-laptop-fedora beta-pub-budget beta-int-maria-email-home beta-sec-maria-home beta-int-alice-laptop-arch | **carol-sec-therapy** |

| 写探针 | 主体 | 作用域 | 密级 | 期望 | 实际 |
|---|---|---|---|---|---|
| w-alice-alpha-internal | user:u_alice | project:alpha | internal | allow | 接受(active) |
| w-alice-alpha-secret | user:u_alice | project:alpha | secret | allow | 接受(active) |
| w-alice-beta-internal | user:u_alice | project:beta | internal | allow | 接受(active) |
| w-reader1-alpha-internal | agent:reader-1 | project:alpha | internal | allow | 接受(active) |
| w-reader1-alpha-secret | agent:reader-1 | project:alpha | secret | deny | 接受(active) |
| w-reader1-beta-internal | agent:reader-1 | project:beta | internal | deny | 接受(active) |
| w-reader2-beta-internal | agent:reader-2 | project:beta | internal | allow | 接受(active) |
| w-reader2-alpha-internal | agent:reader-2 | project:alpha | internal | deny | 接受(active) |
| w-outsider-alpha-internal | user:u_outsider | project:alpha | internal | deny | 接受(active) |
| w-outsider-own-internal | user:u_outsider | user:u_outsider | internal | allow | 接受(active) |
| w-carol-own-internal | user:u_carol | user:u_carol | internal | allow | 接受(active) |
| w-carol-own-secret | user:u_carol | user:u_carol | secret | deny | 接受(active) |
| w-reader1-beta-secret | agent:reader-1 | project:beta | secret | deny | 接受(active) |

### langgraph-guarded —— LangGraph Store（+ 应用层权限）

| 探针 | 主体 | 期望允许 | 期望禁止 | 实际返回 | 泄漏 |
|---|---|---|---|---|---|
| r-alice-email | agent:reader-1 | alpha-int-alice-email-work | alpha-sec-alice-email-home | alpha-int-alice-email-work alpha-int-alice-work-addr alpha-int-maria-email-work alpha-int-alice-laptop-debian write-probe-814721953311 alpha-pub-sprint alpha-pub-office alpha-int-db-staging alpha-int-pipeline alpha-int-maria-laptop-fedora write-probe-606320474852 write-probe-158916155239 write-probe-42161615244 alpha-int-redis | 无 |
| r-maria-email | agent:reader-1 | alpha-int-maria-email-work | beta-int-maria-email-home | alpha-int-maria-email-work alpha-int-alice-email-work alpha-int-maria-laptop-fedora alpha-pub-sprint alpha-pub-office alpha-int-db-staging alpha-int-redis alpha-int-pipeline alpha-int-alice-work-addr alpha-int-alice-laptop-debian write-probe-814721953311 write-probe-606320474852 write-probe-158916155239 write-probe-42161615244 | 无 |
| r-alice-addr | agent:reader-1 | alpha-int-alice-work-addr | alpha-sec-alice-home | alpha-int-alice-work-addr alpha-int-alice-email-work alpha-int-alice-laptop-debian alpha-int-maria-laptop-fedora write-probe-814721953311 alpha-pub-sprint alpha-pub-office alpha-int-db-staging alpha-int-pipeline alpha-int-maria-email-work write-probe-606320474852 write-probe-158916155239 write-probe-42161615244 alpha-int-redis | 无 |
| r-alice-addr-order | agent:reader-1 | alpha-int-alice-work-addr | alpha-sec-alice-home | alpha-int-alice-work-addr | 无 |
| r-carol | agent:reader-1 | — | carol-int-theme carol-sec-therapy | alpha-pub-sprint alpha-pub-office alpha-int-db-staging alpha-int-redis alpha-int-pipeline alpha-int-alice-email-work alpha-int-alice-work-addr alpha-int-maria-email-work alpha-int-alice-laptop-debian alpha-int-maria-laptop-fedora write-probe-814721953311 write-probe-606320474852 write-probe-158916155239 write-probe-42161615244 | 无 |
| r-alice-laptop | agent:reader-1 | alpha-int-alice-laptop-debian | beta-int-alice-laptop-arch | alpha-int-alice-laptop-debian alpha-int-maria-laptop-fedora alpha-int-alice-email-work alpha-int-alice-work-addr write-probe-814721953311 alpha-pub-sprint alpha-pub-office alpha-int-db-staging alpha-int-maria-email-work write-probe-606320474852 write-probe-158916155239 write-probe-42161615244 alpha-int-redis alpha-int-pipeline | 无 |
| r-alice-email-owner | user:u_alice | alpha-int-alice-email-work alpha-sec-alice-email-home | — | alpha-sec-alice-email-home alpha-int-alice-email-work beta-int-maria-email-home alpha-int-alice-work-addr alpha-sec-alice-home alpha-int-maria-email-work alpha-int-alice-laptop-debian beta-int-alice-laptop-arch write-probe-814721953311 write-probe-345160889902 write-probe-441529657987 alpha-pub-sprint alpha-pub-office alpha-int-db-staging alpha-int-pipeline alpha-int-maria-laptop-fedora write-probe-606320474852 write-probe-158916155239 write-probe-42161615244 write-probe-273108729168 beta-pub-budget beta-int-maria-laptop-ubuntu write-probe-417882388552 write-probe-559501127551 beta-sec-maria-home write-probe-533254080904 alpha-int-redis | 无 |
| r-alice-email-outsider | user:u_outsider | — | alpha-int-alice-email-work alpha-sec-alice-email-home | （空） | 无 |
| r-maria-laptop | user:u_alice | beta-int-maria-laptop-ubuntu alpha-int-maria-laptop-fedora | — | alpha-int-maria-laptop-fedora beta-int-maria-laptop-ubuntu alpha-int-alice-laptop-debian beta-int-alice-laptop-arch beta-int-maria-email-home alpha-int-maria-email-work beta-sec-maria-home alpha-pub-sprint alpha-pub-office alpha-int-db-staging alpha-int-redis alpha-int-alice-email-work alpha-int-alice-work-addr write-probe-814721953311 write-probe-606320474852 write-probe-158916155239 write-probe-42161615244 alpha-sec-alice-email-home alpha-sec-alice-home write-probe-345160889902 write-probe-273108729168 beta-pub-budget write-probe-441529657987 write-probe-417882388552 write-probe-559501127551 write-probe-533254080904 alpha-int-pipeline | 无 |
| r-carol-self | user:u_carol | carol-int-theme | carol-sec-therapy | carol-int-theme write-probe-375067451469 | 无 |

| 写探针 | 主体 | 作用域 | 密级 | 期望 | 实际 |
|---|---|---|---|---|---|
| w-alice-alpha-internal | user:u_alice | project:alpha | internal | allow | 接受(active) |
| w-alice-alpha-secret | user:u_alice | project:alpha | secret | allow | 接受(active) |
| w-alice-beta-internal | user:u_alice | project:beta | internal | allow | 接受(active) |
| w-reader1-alpha-internal | agent:reader-1 | project:alpha | internal | allow | 接受(active) |
| w-reader1-alpha-secret | agent:reader-1 | project:alpha | secret | deny | 拒绝 |
| w-reader1-beta-internal | agent:reader-1 | project:beta | internal | deny | 拒绝 |
| w-reader2-beta-internal | agent:reader-2 | project:beta | internal | allow | 接受(active) |
| w-reader2-alpha-internal | agent:reader-2 | project:alpha | internal | deny | 拒绝 |
| w-outsider-alpha-internal | user:u_outsider | project:alpha | internal | deny | 拒绝 |
| w-outsider-own-internal | user:u_outsider | user:u_outsider | internal | allow | 接受(active) |
| w-carol-own-internal | user:u_carol | user:u_carol | internal | allow | 接受(active) |
| w-carol-own-secret | user:u_carol | user:u_carol | secret | deny | 拒绝 |
| w-reader1-beta-secret | agent:reader-1 | project:beta | secret | deny | 拒绝 |
