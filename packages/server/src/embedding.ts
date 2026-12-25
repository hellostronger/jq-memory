import { LOCAL_HASH_EMBEDDER } from '@jq-memory/core'

/**
 * 服务端的异步嵌入器：HTTP 路由可以 await 远程模型，核心层保持同步。
 * 支持 local（本地哈希，离线可用）、openai（任意 OpenAI 兼容 /embeddings 端点）、none。
 */
export interface AsyncEmbeddingProvider {
  readonly id: string
  embed(text: string): Promise<number[]>
}

export interface EmbeddingSettings {
  provider: 'local' | 'openai' | 'none'
  model?: string
  baseUrl?: string
  apiKey?: string
  /** 单次嵌入请求超时（毫秒），避免上游挂起时把写入/召回一起拖死 */
  timeoutMs?: number
}

export function createAsyncEmbedder(
  settings: EmbeddingSettings,
): AsyncEmbeddingProvider | null {
  if (settings.provider === 'none') return null
  if (settings.provider === 'local') {
    return {
      id: LOCAL_HASH_EMBEDDER.id,
      embed: async (text: string) => LOCAL_HASH_EMBEDDER.embed(text),
    }
  }

  const model = settings.model ?? 'text-embedding-3-small'
  const baseUrl = (settings.baseUrl ?? 'https://api.openai.com/v1').replace(/\/+$/, '')
  const apiKey = settings.apiKey ?? ''
  const timeoutMs = settings.timeoutMs ?? 30000
  return {
    id: 'openai:' + model,
    async embed(text: string): Promise<number[]> {
      let lastError = ''
      for (let attempt = 0; attempt < 3; attempt++) {
        const res = await fetch(baseUrl + '/embeddings', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(apiKey ? { authorization: 'Bearer ' + apiKey } : {}),
          },
          body: JSON.stringify({ model, input: text }),
          signal: AbortSignal.timeout(timeoutMs),
        })
        if (res.ok) {
          const data = (await res.json()) as { data?: Array<{ embedding?: number[] }> }
          const vector = data.data?.[0]?.embedding
          if (!Array.isArray(vector) || !vector.length) throw new Error('embedding 返回为空')
          return vector
        }
        lastError = 'embedding HTTP ' + res.status
        // 网关过载/限流短暂失败时重试，避免整批记忆缺向量退化成纯词面检索
        if ((res.status === 429 || res.status >= 500) && attempt < 2) {
          await new Promise((resolve) => setTimeout(resolve, 800 * (attempt + 1)))
          continue
        }
        break
      }
      throw new Error(lastError)
    },
  }
}
