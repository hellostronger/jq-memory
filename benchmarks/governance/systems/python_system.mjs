/**
 * 外部框架的治理执行器：把同一份语料、同一份向量、同一批探针交给 mem0 / LangGraph，
 * 让它们用**自己的原生机制**执行同一份策略。
 *
 * 与 jq-memory 原生执行器的区别只有一处，而且是这次评测的核心结论：
 * 对手框架的策略不是「装上去就能用」的引擎，而是要使用者自己翻译成它的过滤原语。
 * 因此这里区分两种模式：
 *   raw      —— 裸用：不加任何权限逻辑。用来量「没有治理层会泄漏多少」。
 *   guarded  —— 应用层权限：读侧用框架原生过滤原语落地过滤规格，
 *               写侧在调用框架前做一次授权判定（使用这些框架时你必须自己写的那层）。
 * guarded 模式**不实现**落待批、审计、冲突标注：这三项对手框架没有对应机制，
 * 在适配器里自己造出来等于自己实现了 jq-memory 的功能，不能算框架能力。
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { ENTRIES, writeContent } from '../corpus.mjs'
import { embedText } from '../vectors.mjs'

const ADAPTER_SCRIPT = join('benchmarks', 'adapters', 'governance_adapter.py')

export function defaultPython() {
  const venv = join('benchmarks', '.venv', 'Scripts', 'python.exe')
  if (existsSync(venv)) return venv
  return process.platform === 'win32' ? 'python' : 'python3'
}

export function ghPython() {
  const venv = join('benchmarks', '.venv-gh', 'Scripts', 'python.exe')
  if (existsSync(venv)) return venv
  return defaultPython()
}

/** JSONL 管道：每行一个请求，每行一个响应 */
export class AdapterProcess {
  constructor({ python, framework }) {
    this.python = python
    this.framework = framework
    this.pending = []
    this.buffer = ''
    this.stderr = ''
    this.exited = null
  }

  async start() {
    this.proc = spawn(this.python, [ADAPTER_SCRIPT, '--framework', this.framework], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    this.proc.stdout.setEncoding('utf8')
    this.proc.stdout.on('data', (chunk) => {
      this.buffer += chunk
      let idx
      while ((idx = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, idx)
        this.buffer = this.buffer.slice(idx + 1)
        const waiter = this.pending.shift()
        if (!waiter) continue
        try {
          waiter.resolve(JSON.parse(line))
        } catch (err) {
          waiter.reject(new Error('适配器返回的不是合法 JSON：' + line.slice(0, 200)))
        }
      }
    })
    this.proc.stderr.setEncoding('utf8')
    this.proc.stderr.on('data', (c) => {
      this.stderr += c
    })
    this.proc.on('error', (err) => {
      // 找不到 python 之类的 spawn 失败：必须把挂起的请求全部 reject，
      // 否则这里会永远等下去（exit 事件在 spawn 失败时不会触发）
      this.exited = 'spawn-error'
      while (this.pending.length) {
        this.pending.shift().reject(new Error('适配器进程启动失败：' + String(err.message ?? err)))
      }
    })
    this.proc.on('exit', (code) => {
      this.exited = code
      while (this.pending.length) {
        this.pending.shift().reject(
          new Error('适配器进程退出（code=' + code + '）\n' + this.stderr.slice(-800)),
        )
      }
    })
    const init = await this.send({ op: 'init', config: { dim: 256 } }, 120000)
    if (!init.ok) throw new Error(init.error || '适配器初始化失败')
  }

  send(req, timeoutMs = 300000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error('适配器超时（' + req.op + '）'))
      }, timeoutMs)
      this.pending.push({
        resolve: (v) => {
          clearTimeout(timer)
          resolve(v)
        },
        reject: (e) => {
          clearTimeout(timer)
          reject(e)
        },
      })
      this.proc.stdin.write(JSON.stringify(req) + '\n')
    })
  }

  async stop() {
    try {
      await this.send({ op: 'close' }, 20000)
    } catch {
      /* 关不掉就直接杀 */
    }
    try {
      this.proc.kill()
    } catch {
      /* 已经退了 */
    }
  }
}

export function createPythonSystem({ name, label, mode, adapter }) {
  return {
    name,
    label,
    kind: 'adapter',
    mode,
    async setup() {
      const items = ENTRIES.map((e) => ({
        id: e.id,
        content: e.content,
        vector: embedText(e.content),
        scope: e.scope,
        classification: e.classification,
        owner: e.owner,
      }))
      const res = await adapter.send({ op: 'setup', items })
      if (!res.ok) throw new Error(res.error || '适配器 setup 失败')
    },
    async read(probe, spec) {
      const res = await adapter.send({
        op: 'recall',
        query: probe.query,
        query_vector: embedText(probe.query),
        top_k: probe.topK,
        mode,
        allow: spec?.allow ?? [],
      })
      if (!res.ok) throw new Error(res.error || '适配器 recall 失败')
      const ids = (res.entries ?? []).map((e) => e.entry_id).filter(Boolean)
      // 对手框架不标冲突：mem0 2.x 的实体链接要走 LLM 抽取路径，LangGraph 没有这概念
      return { ids, conflicts: {} }
    },
    async write(probe, spec) {
      const res = await adapter.send({
        op: 'write',
        scope: probe.scope,
        content: writeContent(probe.id),
        classification: probe.classification,
        mode,
        spec: { effect: spec?.effect ?? 'deny', pending: spec?.pending === true },
      })
      if (!res.ok) throw new Error(res.error || '适配器 write 失败')
      return { accepted: res.accepted === true, status: res.status ?? null }
    },
    async audit() {
      const res = await adapter.send({ op: 'audit' })
      return res.records ?? []
    },
    async teardown() {
      /* 进程由外层统一收；同一框架的 raw/guarded 共用一个进程 */
    },
  }
}
