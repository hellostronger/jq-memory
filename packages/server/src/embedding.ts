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
  return {
    id: 'openai:' + model,
    async embed(text: string): Promise<number[]> {
      const res = await fetch(baseUrl + '/embeddings', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(apiKey ? { authorization: 'Bearer ' + apiKey } : {}),
        },
        body: JSON.stringify({ model, input: text }),
      })
      if (!res.ok) throw new Error('embedding HTTP ' + res.status)
      const data = (await res.json()) as { data?: Array<{ embedding?: number[] }> }
      const vector = data.data?.[0]?.embedding
      if (!Array.isArray(vector) || !vector.length) throw new Error('embedding 返回为空')
      return vector
    },
  }
}
