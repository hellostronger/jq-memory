#!/usr/bin/env node
import { createServer } from 'node:http'
import { MemoryBackend, MemoryStore } from '@jq-memory/core'
import { createApp } from './app.js'
import { loadConfig } from './config.js'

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

const config = loadConfig({ policyPath, authPath, dbPath, port, redactMode, proposalMode })
const store = new MemoryStore(config.dbPath)
const backend = new MemoryBackend({
  policy: config.policy,
  store,
  redactMode: config.redactMode,
  proposalMode: config.proposalMode,
})
const app = createApp({ backend, policy: config.policy, auth: config.auth })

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
