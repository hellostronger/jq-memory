import { readFileSync } from 'node:fs'
import { parse as parseYaml } from 'yaml'
import {
  parseAuthConfig,
  parsePolicy,
  type AuthConfig,
  type Policy,
  type RecallWeights,
} from '@jq-memory/core'

import type { EmbeddingSettings } from './embedding.js'

export interface ServerConfig {
  policy: Policy
  auth: AuthConfig
  dbPath: string
  port: number
  redactMode: 'mask' | 'reject'
  proposalMode: boolean
  embedding: EmbeddingSettings
  /** 召回权重；null 表示用默认值 */
  weights: RecallWeights | null
}

/** 从 YAML 文件加载 policy 与 auth */
export function loadConfig(options: {
  policyPath: string
  authPath: string
  dbPath: string
  port?: number
  redactMode?: 'mask' | 'reject'
  proposalMode?: boolean
  embedding?: EmbeddingSettings
  weights?: RecallWeights | null
}): ServerConfig {
  const policyDoc = parseYaml(readFileSync(options.policyPath, 'utf-8'))
  const authDoc = parseYaml(readFileSync(options.authPath, 'utf-8'))
  return {
    policy: parsePolicy(policyDoc),
    auth: parseAuthConfig(authDoc),
    dbPath: options.dbPath,
    port: options.port ?? 8787,
    redactMode: options.redactMode ?? 'mask',
    proposalMode: options.proposalMode ?? true,
    embedding: options.embedding ?? { provider: 'local' },
    weights: options.weights ?? null,
  }
}
