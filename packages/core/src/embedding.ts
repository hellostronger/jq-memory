/**
 * 向量检索的嵌入抽象。
 *
 * 默认实现是确定性的本地哈希嵌入（无需外部服务，离线可用），
 * 覆盖中英文词面相似度；接入真实嵌入模型时实现同一个 EmbeddingProvider 接口即可，
 * 权限层与召回管线不需要任何改动。
 */

export interface EmbeddingProvider {
  /** 模型标识，写入向量表时用于区分不同模型的向量 */
  readonly id: string
  readonly dim: number
  embed(text: string): number[]
}

export const LOCAL_EMBEDDING_MODEL = 'local-hash-v1'
export const LOCAL_EMBEDDING_DIM = 256

function fnv1a(text: string): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash >>> 0
}

/** 抽取词面特征：ASCII 词 + 中文单字与二元组 */
export function extractEmbeddingFeatures(text: string): string[] {
  const norm = (text ?? '').normalize('NFKC').toLowerCase()
  const features: string[] = []
  const words = norm.match(/[a-z0-9_]{2,}/g) ?? []
  for (const word of words) features.push('w:' + word)
  const cjkRuns = norm.match(/[\u4e00-\u9fff]+/g) ?? []
  for (const run of cjkRuns) {
    for (let i = 0; i < run.length; i++) {
      features.push('c:' + run[i])
      if (i + 1 < run.length) features.push('b:' + run.slice(i, i + 2))
    }
  }
  return features
}

/** 本地哈希嵌入：特征哈希到固定维度，带符号、次线性词频、L2 归一化 */
export function localEmbed(text: string, dim: number = LOCAL_EMBEDDING_DIM): number[] {
  const vector = new Array<number>(dim).fill(0)
  const counts = new Map<string, number>()
  for (const feature of extractEmbeddingFeatures(text)) {
    counts.set(feature, (counts.get(feature) ?? 0) + 1)
  }
  for (const [feature, count] of counts) {
    const hash = fnv1a(feature)
    const index = hash % dim
    const sign = (hash >>> 31) & 1 ? 1 : -1
    vector[index] = (vector[index] ?? 0) + sign * (1 + Math.log(count))
  }
  let norm = 0
  for (const value of vector) norm += value * value
  norm = Math.sqrt(norm)
  if (norm > 0) {
    for (let i = 0; i < dim; i++) vector[i] = vector[i]! / norm
  }
  return vector
}

export const LOCAL_HASH_EMBEDDER: EmbeddingProvider = {
  id: LOCAL_EMBEDDING_MODEL,
  dim: LOCAL_EMBEDDING_DIM,
  embed: (text: string) => localEmbed(text, LOCAL_EMBEDDING_DIM),
}

export function cosineSimilarity(a: ArrayLike<number>, b: ArrayLike<number>): number {
  const len = Math.min(a.length, b.length)
  if (!len) return 0
  let dot = 0
  let normA = 0
  let normB = 0
  for (let i = 0; i < len; i++) {
    const x = a[i] ?? 0
    const y = b[i] ?? 0
    dot += x * y
    normA += x * x
    normB += y * y
  }
  if (normA === 0 || normB === 0) return 0
  return dot / Math.sqrt(normA * normB)
}

/** 向量 -> BLOB（Float32 小端） */
export function encodeVector(vector: number[]): Buffer {
  const f32 = new Float32Array(vector)
  return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength)
}

/** BLOB -> 向量 */
export function decodeVector(blob: Uint8Array): number[] {
  const copy = blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength)
  return Array.from(new Float32Array(copy))
}
