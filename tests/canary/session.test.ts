import { describe, expect, it, vi } from "vitest"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { parse as parseYaml } from "yaml"
import { MemoryBackend, MemoryStore, evaluate, parsePolicy, type Policy } from "@jq-memory/core"
import { extractFacts, extractFactsWithLlm } from "../../packages/dsh-plugin/src/extractor.js"
import { apply } from "../../packages/dsh-plugin/src/index.js"

const ROOT = fileURLToPath(new URL("../../", import.meta.url))
const policyDoc = parseYaml(readFileSync(ROOT + "policy.yaml", "utf-8"))
const policy: Policy = parsePolicy(policyDoc)

const principals = new Map(policy.principals.map((p) => [p.id, p]))
const asPrincipal = (id: string) => ({
  id,
  kind: (principals.get(id)?.kind ?? "user") as any,
  roles: principals.get(id)?.roles ?? [],
  tenant: "t_acme",
})

const A = asPrincipal("user:u_1024")
const B = asPrincipal("user:u_2048")

function backendWith(rules: any[]): MemoryBackend {
  const p = parsePolicy({ ...policyDoc, rules: [...policyDoc.rules, ...rules] })
  const store = new MemoryStore(":memory:")
  return new MemoryBackend({ policy: p, store, proposalMode: true, embedding: null })
}

/**
 * 会话层与 owner 语义的回归测试。
 *
 * 守三件事：
 *  1. owner:self 是动态面：一条规则对所有主体生效，靠属主区分；
 *  2. 会话层不会跨会话串味（阴性对照：少了 owner 那一半就会串）；
 *  3. 抽取器不再把会话级内容静默落进个人层。
 */
describe("会话层与 owner 语义", () => {
  it("owner:self 只放行属主就是本人的条目", () => {
    const mine = evaluate(policy, A, "recall", {
      scope: "session:s1", classification: "internal", owner: "user:u_1024",
    })
    const theirs = evaluate(policy, A, "recall", {
      scope: "session:s1", classification: "internal", owner: "user:u_2048",
    })
    expect(mine.effect).toBe("allow")
    expect(theirs.effect).toBe("deny")
  })
  it("会话层：各主体只看得见自己写的那条", () => {
    const backend = backendWith([])
    const ra = backend.writeFact(A, {
      scope: "session:s1", content: "A 这轮的临时结论", classification: "internal",
    })
    const rb = backend.writeFact(B, {
      scope: "session:s2", content: "B 这轮的临时结论", classification: "internal",
    })
    expect(ra.fact.owner).toBe("user:u_1024")
    expect(rb.fact.owner).toBe("user:u_2048")

    const seenByA = backend.recall(A, { query: "临时结论", topK: 64, budgetTokens: 100000 })
    const seenByB = backend.recall(B, { query: "临时结论", topK: 64, budgetTokens: 100000 })
    const aText = seenByA.entries.map((e) => e.content)
    const bText = seenByB.entries.map((e) => e.content)
    expect(aText).toContain("A 这轮的临时结论")
    expect(aText).not.toContain("B 这轮的临时结论")
    expect(bText).toContain("B 这轮的临时结论")
    expect(bText).not.toContain("A 这轮的临时结论")
  })

  it("阴性对照：规则里少了 owner 那一半就会跨会话串味", () => {
    const backend = backendWith([
      {
        id: "session-loose",
        effect: "allow",
        principals: ["*"],
        actions: ["recall", "write"],
        resources: ["scope:session:*"],
      },
    ])
    backend.writeFact(A, { scope: "session:s1", content: "A 会话结论", classification: "internal" })
    backend.writeFact(B, { scope: "session:s2", content: "B 会话结论", classification: "internal" })
    const seenByA = backend.recall(A, { query: "会话结论", topK: 64, budgetTokens: 100000 })
    const texts = seenByA.entries.map((e) => e.content)
    expect(texts).toContain("A 会话结论")
    // 没有 owner 约束时，A 确实看得到 B 的会话记忆 —— 这就是要防的那种串味
    expect(texts).toContain("B 会话结论")
  })

  it("带 owner 面的 deny 规则不能被拆开落到 SQL 谓词上（否则过度拒绝）", () => {
    const backend = backendWith([
      {
        id: "session-deny-b",
        effect: "deny",
        principals: ["*"],
        actions: ["recall"],
        resources: ["scope:session:*", "owner:user:u_2048"],
      },
    ])
    backend.writeFact(A, { scope: "session:s1", content: "A 会话结论", classification: "internal" })
    backend.writeFact(B, { scope: "session:s2", content: "B 会话结论", classification: "internal" })
    const seenByA = backend.recall(A, { query: "会话结论", topK: 64, budgetTokens: 100000 })
    const aText = seenByA.entries.map((e) => e.content)
    // deny 只命中 B 自己的条目；A 的不能被连坐
    expect(aText).toContain("A 会话结论")
    expect(aText).not.toContain("B 会话结论")
  })
  it("抽取器：没配会话作用域键时，会话级内容不落进个人层", () => {
    const text = "记到本次会话：临时方案"
    const withoutSession = extractFacts(text, { userScope: "user:u_1024", projectScope: "project:x" })
    expect(withoutSession).toEqual([])

    const withSession = extractFacts(text, {
      userScope: "user:u_1024", projectScope: "project:x", sessionScope: "session:s1",
    })
    expect(withSession.map((f) => f.scope)).toEqual(["session:s1"])
  })

  it("抽取器：LLM 判成会话级但没配会话作用域键时丢弃这条", async () => {
    const fakeFetch = async () => ({
      ok: true,
      json: async () => ({
        choices: [{ message: { content: JSON.stringify([{ content: "临时的", scope: "session", kind: "fact" }]) } }],
      }),
    })
    const llm = { baseUrl: "http://x", model: "m", timeoutMs: 1000, fetchImpl: fakeFetch as any }
    const dropped = await extractFactsWithLlm("临时的", { userScope: "user:u_1024", projectScope: "project:x" }, llm)
    expect(dropped).toEqual([])

    const kept = await extractFactsWithLlm(
      "临时的",
      { userScope: "user:u_1024", projectScope: "project:x", sessionScope: "session:s1" },
      llm,
    )
    expect(kept.map((f) => f.scope)).toEqual(["session:s1"])
  })
  it("插件：sessionScope 模板按当前 dsh 会话 id 展开", async () => {
    const calls: Array<{ url: string; body: any }> = []
    vi.stubGlobal("fetch", async (url: string, init: any) => {
      calls.push({ url: String(url), body: init?.body ? JSON.parse(init.body) : null })
      return new Response(JSON.stringify({ results: [], block: "" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    })
    try {
      const handlers = new Map<string, any>()
      const ctx = { on: (evt: string, h: any) => handlers.set(evt, h), logger: {} }
      apply(ctx, {
        baseUrl: "http://127.0.0.1:8787",
        token: "tok",
        sessionScope: "session:{sessionId}",
      })
      const handler = handlers.get("session/event")
      expect(handler).toBeTruthy()
      await handler(
        { id: "sess-1" },
        {
          type: "user/message",
          data: {
            id: "m1",
            role: "user",
            content: [{ type: "text", text: "记到本次会话：临时方案" }],
            source: { kind: "user" },
          },
        },
      )
      await new Promise((r) => setTimeout(r, 50))
      const write = calls.find((c) => c.url.endsWith("/v1/facts"))
      expect(write, "应当发起一次写入").toBeTruthy()
      expect(write!.body.scope).toBe("session:sess-1")
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
