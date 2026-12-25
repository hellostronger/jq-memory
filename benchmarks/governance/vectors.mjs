/**
 * 治理评测统一使用的向量空间。
 *
 * 所有被测系统必须用**同一份向量**，否则比的就不是治理而是嵌入模型。
 * 这里用 jq-memory 内置的本地哈希嵌入（packages/core/src/embedding.ts 的 localEmbed），
 * 理由：
 *   - 离线、确定性、无需下载模型，评测可复现；
 *   - TS 版与 Python 版（benchmarks/adapters/_benchmem.py 的 local_embed）逐字等价，
 *     所以同一份向量可以原样喂给 mem0 / LangGraph；
 *   - 治理评测测的是「过滤有没有做对」，不是「检索排序好不好」，
 *     排序差异由各系统自己的可达性基线吸收（见 run_governance_bench.mjs）。
 */
import { LOCAL_EMBEDDING_DIM, LOCAL_HASH_EMBEDDER, localEmbed } from '../../packages/core/dist/index.js'

export const VECTOR_DIM = LOCAL_EMBEDDING_DIM
export const VECTOR_MODEL = LOCAL_HASH_EMBEDDER.id

export function embedText(text) {
  return localEmbed(text ?? '', VECTOR_DIM)
}
