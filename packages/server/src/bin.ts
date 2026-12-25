#!/usr/bin/env node
import { createServer } from 'node:http'
import {
  MemoryBackend,
  MemoryStore,
  LOCAL_HASH_EMBEDDER,
  parseRecallWeights,
} from '@jq-memory/core'
import { createApp } from './app.js'
import { loadConfig } from './config.js'
import { createAsyncEmbedder, type EmbeddingSettings } from './embedding.js'

function arg(name: string, fallback?: string): string | undefined {
  const idx = process.argv.indexOf('--' + name)
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1]
  const env = process.env['JQ_MEMORY_' + name.toUpperCase()]
  return env ?? fallback
}

const policyPath = arg('policy', 'policy.yaml')!
const authPath = arg('auth', 'auth.yaml')!
const dbPath = arg('db', 'memory.db')!
const port = Number(arg('port', '8787'))
const redactMode = (arg('redact', 'mask') as 'mask' | 'reject') ?? 'mask'
const proposalMode = arg('proposal', 'true') !== 'false'

const embeddingProvider = (arg('embedding', 'local') ?? 'local') as EmbeddingSettings['provider']
const embedding: EmbeddingSettings = {
  provider: embeddingProvider === 'none' || embeddingProvider === 'openai' ? embeddingProvider : 'local',
  ...(arg('embedding-model') ? { model: arg('embedding-model')! } : {}),
  ...(arg('embedding-base-url') ? { baseUrl: arg('embedding-base-url')! } : {}),
  ...(arg('embedding-api-key') ? { apiKey: arg('embedding-api-key')! } : {}),
  ...(arg('embedding-timeout-ms') ? { timeoutMs: Number(arg('embedding-timeout-ms')) } : {}),
}

// 召回权重：--weights "0.5,0.25,0.15,0.1" 或环境变量 JQ_MEMORY_WEIGHTS
// 顺序固定为 vector,lexical,decay,importance；不给就用默认值。
const weights = parseRecallWeights(arg('weights'))

const config = loadConfig({
  policyPath,
  authPath,
  dbPath,
  port,
  redactMode,
  proposalMode,
  embedding,
  weights,
})
const store = new MemoryStore(config.dbPath)
const embedder = createAsyncEmbedder(config.embedding)
// 本地同步嵌入器让核心层可以做查询嵌入与历史条目惰性补算；远程模型只在服务端异步算好传入
const syncEmbedding = config.embedding.provider === 'local' ? LOCAL_HASH_EMBEDDER : null
const backend = new MemoryBackend({
  policy: config.policy,
  store,
  redactMode: config.redactMode,
  proposalMode: config.proposalMode,
  embedding: syncEmbedding,
  ...(embedder ? { vectorModel: embedder.id } : {}),
  ...(config.weights ? { weights: config.weights } : {}),
})
const app = createApp({ backend, policy: config.policy, auth: config.auth, embedder })

const server = createServer((req, res) => {
  void app.handler(req, res)
})

server.listen(port, () => {
  process.stdout.write(
    '[jq-memory] 策略网关已启动 http://127.0.0.1:' + port +
      ' policy=' + policyPath + ' db=' + dbPath + '\n',
  )
})

const shutdown = () => {
  server.close()
  store.close()
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
