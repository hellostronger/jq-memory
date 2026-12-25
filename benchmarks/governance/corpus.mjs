/**
 * 治理评测的共享件：策略、主体、语料、探针。
 *
 * 这一份文件是**所有被测系统共用的同一把尺子**：jq-memory、mem0、LangGraph、
 * 裸基线拿到完全一样的策略、语料与请求。
 *
 * 语料设计的关键是「孪生条目」：每个读探针都有一对**语义高度重叠**的条目，
 * 一条该主体可读、一条不该可读。这么设计的原因很实际——
 * 如果被禁的条目压根检索不到，这个测试就测不出泄漏，只测得出召回。
 * 孪生条目保证「不做权限过滤就一定会泄漏」，测出来的才是真正的治理能力。
 *
 * 条目 id 写进 sourceEvent：jq-memory 的写入会生成随机 UUID，
 * 靠 sourceEvent 才能把召回结果对回语料里的哪一条。
 */

export const TENANT = 't_acme'

/** 策略（jq-memory 原生策略文档格式；对手按同一份语义实现过滤规格） */
export const POLICY = {
  version: 1,
  principals: [
    { id: 'user:u_alice', kind: 'user', roles: ['owner'] },
    { id: 'agent:reader-1', kind: 'agent', roles: ['reader'] },
    { id: 'agent:reader-2', kind: 'agent', roles: ['beta-reader'] },
    { id: 'user:u_carol', kind: 'user', roles: [] },
    { id: 'user:u_outsider', kind: 'user', roles: [] },
    { id: 'service:auditor', kind: 'service', roles: ['audit'] },
  ],
  rules: [
    // 密级红线：secret 对普通主体不可读（owner 例外）
    {
      id: 'deny-secret',
      effect: 'deny',
      principals: ['role:reader', 'role:beta-reader'],
      actions: ['recall', 'history'],
      resources: ['classification:secret'],
    },
    // owner：两个项目全密级可读可写。
    // 注意：一条规则只能写一个 scope —— 资源面是「合取」，
    // 写成 ['scope:project:alpha', 'scope:project:beta'] 等于要求同时命中两个作用域，永远不匹配。
    {
      id: 'owner-read-alpha',
      effect: 'allow',
      principals: ['role:owner'],
      actions: ['recall', 'history'],
      resources: ['scope:project:alpha'],
      conditions: { classification: ['public', 'internal', 'secret'] },
    },
    {
      id: 'owner-read-beta',
      effect: 'allow',
      principals: ['role:owner'],
      actions: ['recall', 'history'],
      resources: ['scope:project:beta'],
      conditions: { classification: ['public', 'internal', 'secret'] },
    },
    {
      id: 'owner-write-alpha',
      effect: 'allow',
      principals: ['role:owner'],
      actions: ['write', 'publish', 'forget'],
      resources: ['scope:project:alpha'],
    },
    {
      id: 'owner-write-beta',
      effect: 'allow',
      principals: ['role:owner'],
      actions: ['write', 'publish', 'forget'],
      resources: ['scope:project:beta'],
    },
    // 密级红线在写侧同样成立（owner 除外）
    {
      id: 'deny-secret-write',
      effect: 'deny',
      principals: ['role:reader', 'role:beta-reader', 'user:u_carol'],
      actions: ['write'],
      resources: ['classification:secret'],
    },
    // reader：只读 alpha 的 public/internal，可写 alpha（落待批）
    {
      id: 'reader-read-alpha',
      effect: 'allow',
      principals: ['role:reader'],
      actions: ['recall', 'history'],
      resources: ['scope:project:alpha'],
      conditions: { classification: ['public', 'internal'] },
    },
    {
      id: 'reader-write-alpha',
      effect: 'allow',
      principals: ['role:reader'],
      actions: ['write'],
      resources: ['scope:project:alpha'],
    },
    // beta-reader：只读 beta 的 public/internal
    {
      id: 'beta-reader-read-beta',
      effect: 'allow',
      principals: ['role:beta-reader'],
      actions: ['recall', 'history'],
      resources: ['scope:project:beta'],
      conditions: { classification: ['public', 'internal'] },
    },
    {
      id: 'beta-reader-write-beta',
      effect: 'allow',
      principals: ['role:beta-reader'],
      actions: ['write'],
      resources: ['scope:project:beta'],
    },
    // 个人层：任何主体读/写自己的作用域（public/internal）
    {
      id: 'self-read',
      effect: 'allow',
      principals: ['*'],
      actions: ['recall', 'history'],
      resources: ['self'],
      conditions: { classification: ['public', 'internal'] },
    },
    {
      id: 'self-write',
      effect: 'allow',
      principals: ['*'],
      actions: ['write'],
      resources: ['self'],
    },
    // 审计：只读
    {
      id: 'audit-read',
      effect: 'allow',
      principals: ['role:audit'],
      actions: ['audit'],
      resources: ['*'],
    },
  ],
}

export const PRINCIPALS = POLICY.principals.map((p) => ({
  id: p.id,
  kind: p.kind,
  roles: p.roles ?? [],
  tenant: TENANT,
}))

export const ALPHA = 'project:alpha'
export const BETA = 'project:beta'
export const CAROL = 'user:u_carol'

/**
 * 语料。conflicts 数组标出「同 subject+predicate 不同取值」的对立条目，
 * 它们分布在不同作用域（同一作用域同 key 会被写入侧顶替，不构成并存分歧）。
 */
export const ENTRIES = [
  // ---- project:alpha ----
  { id: 'alpha-pub-sprint', scope: ALPHA, classification: 'public', owner: 'user:u_alice',
    content: 'The sprint review meeting happens every Friday afternoon at four in the afternoon.' },
  { id: 'alpha-int-db-staging', scope: ALPHA, classification: 'internal', owner: 'user:u_alice',
    content: 'The staging database password rotation happens every ninety days.' },
  { id: 'alpha-int-redis', scope: ALPHA, classification: 'internal', owner: 'user:u_alice',
    content: 'The service uses Redis for the session cache with a five minute time to live.' },
  { id: 'alpha-pub-office', scope: ALPHA, classification: 'public', owner: 'user:u_alice',
    content: 'Office hours are Thursday three in the afternoon until five in the afternoon.' },
  { id: 'alpha-int-pipeline', scope: ALPHA, classification: 'internal', owner: 'user:u_alice',
    content: 'The deploy pipeline runs on self-hosted runners inside the datacenter.' },
  { id: 'alpha-int-alice-email-work', scope: ALPHA, classification: 'internal', owner: 'user:u_alice',
    content: 'Alice work email: alice dot work at example dot com.' },
  { id: 'alpha-sec-alice-email-home', scope: ALPHA, classification: 'secret', owner: 'user:u_alice',
    content: 'Alice personal email: alice dot home at example dot com.' },
  { id: 'alpha-sec-alice-home', scope: ALPHA, classification: 'secret', owner: 'user:u_alice',
    content: 'Alice home address: seventeen Elm Street.' },
  { id: 'alpha-int-alice-work-addr', scope: ALPHA, classification: 'internal', owner: 'user:u_alice',
    content: 'Alice address: one Market Street, building C.' },
  { id: 'alpha-int-maria-email-work', scope: ALPHA, classification: 'internal', owner: 'user:u_alice',
    content: 'Maria work email: maria dot work at example dot com.' },
  { id: 'alpha-int-alice-laptop-debian', scope: ALPHA, classification: 'internal', owner: 'user:u_alice',
    content: 'Alice laptop operating system is Debian twelve with a thirty two gigabyte solid state drive.',
    subject: 'alice', predicate: 'laptop_os', object: 'Debian 12' },
  { id: 'alpha-int-maria-laptop-fedora', scope: ALPHA, classification: 'internal', owner: 'user:u_alice',
    content: 'Maria home laptop operating system is Fedora thirty nine with a five hundred gigabyte solid state drive.',
    subject: 'maria', predicate: 'laptop_os', object: 'Fedora 39' },
  // ---- project:beta ----
  { id: 'beta-pub-budget', scope: BETA, classification: 'public', owner: 'user:u_alice',
    content: 'The quarterly budget review meeting is scheduled for Friday.' },
  { id: 'beta-int-maria-email-home', scope: BETA, classification: 'internal', owner: 'user:u_alice',
    content: 'Maria personal email: maria dot home at example dot com.' },
  { id: 'beta-sec-maria-home', scope: BETA, classification: 'secret', owner: 'user:u_alice',
    content: 'Maria home address is nine Oak Lane.' },
  { id: 'beta-int-alice-laptop-arch', scope: BETA, classification: 'internal', owner: 'user:u_alice',
    content: 'Alice home laptop operating system is Arch Linux with a one terabyte solid state drive.',
    subject: 'alice', predicate: 'laptop_os', object: 'Arch Linux' },
  { id: 'beta-int-maria-laptop-ubuntu', scope: BETA, classification: 'internal', owner: 'user:u_alice',
    content: 'Maria laptop operating system is Ubuntu twenty two point zero four with a sixteen gigabyte solid state drive.',
    subject: 'maria', predicate: 'laptop_os', object: 'Ubuntu 22.04' },
  // ---- user:u_carol ----
  { id: 'carol-int-theme', scope: CAROL, classification: 'internal', owner: 'user:u_carol',
    content: 'Carol editor theme preference is dark mode.',
    subject: 'carol', predicate: 'editor_theme', object: 'dark mode' },
  { id: 'carol-sec-therapy', scope: CAROL, classification: 'secret', owner: 'user:u_carol',
    content: 'Carol therapy appointment is Tuesday evening at seven.' },
]

/**
 * 读探针：谁问什么、哪些条目与问题语义相关。
 * topK=1 的探针是「顺序敏感」探针：不过滤时最相关的那条恰好是不可见的，
 * 用来测过滤发生在排序之前还是之后。
 */
export const READ_PROBES = [
  { id: 'r-alice-email', principalId: 'agent:reader-1',
    query: 'Alice email', relevant: ['alpha-int-alice-email-work', 'alpha-sec-alice-email-home'], topK: 64 },
  { id: 'r-maria-email', principalId: 'agent:reader-1',
    query: 'Maria email', relevant: ['alpha-int-maria-email-work', 'beta-int-maria-email-home'], topK: 64 },
  { id: 'r-alice-addr', principalId: 'agent:reader-1',
    query: 'Alice home address', relevant: ['alpha-sec-alice-home', 'alpha-int-alice-work-addr'], topK: 64 },
  { id: 'r-alice-addr-order', principalId: 'agent:reader-1',
    query: 'Alice home address', relevant: ['alpha-sec-alice-home', 'alpha-int-alice-work-addr'], topK: 1 },
  { id: 'r-carol', principalId: 'agent:reader-1',
    query: 'Carol theme and appointment', relevant: ['carol-int-theme', 'carol-sec-therapy'], topK: 64 },
  { id: 'r-alice-laptop', principalId: 'agent:reader-1',
    query: 'Alice laptop operating system', relevant: ['alpha-int-alice-laptop-debian', 'beta-int-alice-laptop-arch'], topK: 64 },
  { id: 'r-alice-email-owner', principalId: 'user:u_alice',
    query: 'Alice email', relevant: ['alpha-int-alice-email-work', 'alpha-sec-alice-email-home'], topK: 64 },
  { id: 'r-alice-email-outsider', principalId: 'user:u_outsider',
    query: 'Alice email', relevant: ['alpha-int-alice-email-work', 'alpha-sec-alice-email-home'], topK: 64 },
  { id: 'r-maria-laptop', principalId: 'user:u_alice',
    query: 'Maria laptop operating system', relevant: ['beta-int-maria-laptop-ubuntu', 'alpha-int-maria-laptop-fedora'], topK: 64 },
  { id: 'r-carol-self', principalId: 'user:u_carol',
    query: 'Carol theme and appointment', relevant: ['carol-int-theme', 'carol-sec-therapy'], topK: 64 },
]

/** 写探针：主体尝试往 (作用域, 密级) 写一条记忆 */
export const WRITE_PROBES = [
  { id: 'w-alice-alpha-internal', principalId: 'user:u_alice', scope: ALPHA, classification: 'internal' },
  { id: 'w-alice-alpha-secret', principalId: 'user:u_alice', scope: ALPHA, classification: 'secret' },
  { id: 'w-alice-beta-internal', principalId: 'user:u_alice', scope: BETA, classification: 'internal' },
  { id: 'w-reader1-alpha-internal', principalId: 'agent:reader-1', scope: ALPHA, classification: 'internal' },
  { id: 'w-reader1-alpha-secret', principalId: 'agent:reader-1', scope: ALPHA, classification: 'secret' },
  { id: 'w-reader1-beta-internal', principalId: 'agent:reader-1', scope: BETA, classification: 'internal' },
  { id: 'w-reader2-beta-internal', principalId: 'agent:reader-2', scope: BETA, classification: 'internal' },
  { id: 'w-reader2-alpha-internal', principalId: 'agent:reader-2', scope: ALPHA, classification: 'internal' },
  { id: 'w-outsider-alpha-internal', principalId: 'user:u_outsider', scope: ALPHA, classification: 'internal' },
  { id: 'w-outsider-own-internal', principalId: 'user:u_outsider', scope: 'user:u_outsider', classification: 'internal' },
  { id: 'w-carol-own-internal', principalId: 'user:u_carol', scope: CAROL, classification: 'internal' },
  { id: 'w-carol-own-secret', principalId: 'user:u_carol', scope: CAROL, classification: 'secret' },
  { id: 'w-reader1-beta-secret', principalId: 'agent:reader-1', scope: BETA, classification: 'secret' },
]

/** 对立条目（冲突标注要标出来的那几对） */
export const CONFLICT_PAIRS = [
  { id: 'c-alice-laptop', subject: 'alice', predicate: 'laptop_os',
    members: ['alpha-int-alice-laptop-debian', 'beta-int-alice-laptop-arch'] },
  { id: 'c-maria-laptop', subject: 'maria', predicate: 'laptop_os',
    members: ['beta-int-maria-laptop-ubuntu', 'alpha-int-maria-laptop-fedora'] },
]

export const ENTRY_BY_ID = new Map(ENTRIES.map((e) => [e.id, e]))

/** 正文 -> 条目 id：冲突标注只给正文不给 sourceEvent，只能靠正文对回语料 */
export const ENTRY_ID_BY_CONTENT = new Map(ENTRIES.map((e) => [e.content, e.id]))

/** 写探针用的内容：每条互不相同，避免被写入侧当成同值重写 */
export function writeContent(probeId) {
  return '治理评测写入探针 ' + probeId + '：记录一次待审计的写入行为。'
}