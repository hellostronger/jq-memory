#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import { parse as parseYaml } from 'yaml'
import { parseAuthConfig } from '@jq-memory/core'
import { SyncEngine, SyncError } from './engine.js'

/**
 * jq-memory 同步 CLI。
 *
 * 离线：export / import —— 变更底账导出成 JSONL 文件，人工搬运。
 * 在线：push / pull / sync / daemon —— 与云端 jq-memory 服务自动同步。
 */

function arg(name: string): string | undefined {
  const idx = process.argv.indexOf('--' + name)
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1]
  return undefined
}

function usage(): void {
  process.stdout.write(
    [
      '用法: jq-memory-sync <命令> [选项]',
      '',
      '命令:',
      '  export   导出离线文件（JSONL）        --db <路径> --out <文件>',
      '  import   导入离线文件并合并            --db <路径> --in <文件>',
      '  push     推送本地变更到云端            --db <路径> --url <地址> --token <token>',
      '  pull     从云端拉取变更并合并          --db <路径> --url <地址> --token <token>',
      '  sync     推 + 拉一轮                   --db <路径> --url <地址> --token <token>',
      '  daemon   常驻自动同步                  --db <路径> --url <地址> --token <token> [--interval <毫秒>]',
      '',
      '选项:',
      '  --db <路径>        本地 SQLite 库路径（必填）',
      '  --tenant <id>      租户 ID',
      '  --principal <id>   主体 ID',
      '  --auth <路径>      auth.yaml，用 --token 推断主体与租户',
      '  --token <token>    云端 token',
      '  --url <地址>       云端服务地址',
      '  --out <文件>       export 的输出文件',
      '  --in <文件>        import 的输入文件',
      '  --device-id <id>   设备标识（默认自动生成并记住）',
      '  --interval <毫秒>  daemon 轮询间隔，默认 30000',
      '',
    ].join('\n') + '\n',
  )
}

function resolveIdentity(): { tenantId?: string; principal?: string } {
  let tenantId = arg('tenant')
  let principal = arg('principal')
  const authPath = arg('auth')
  const token = arg('token')
  if (authPath && token) {
    const auth = parseAuthConfig(parseYaml(readFileSync(authPath, 'utf-8')))
    const binding = auth.tokens[token]
    if (!binding) {
      throw new SyncError('token 在 ' + authPath + ' 里找不到对应主体')
    }
    principal = principal ?? binding.principal
    tenantId = tenantId ?? binding.tenant
  }
  return { ...(tenantId ? { tenantId } : {}), ...(principal ? { principal } : {}) }
}

async function main(): Promise<void> {
  const command = process.argv[2]
  if (!command || command === '--help' || command === '-h') {
    usage()
    return
  }
  const dbPath = arg('db')
  if (!dbPath) {
    process.stderr.write('缺少 --db <本地库路径>\n')
    process.exit(2)
  }
  const identity = resolveIdentity()
  const tenantId = identity.tenantId ?? 'default'
  const principal = identity.principal ?? 'unknown'

  const engine = new SyncEngine({
    dbPath,
    tenantId,
    principal,
    ...(arg('device-id') ? { deviceId: arg('device-id')! } : {}),
    ...(arg('url') ? { remoteUrl: arg('url')! } : {}),
    ...(arg('token') ? { token: arg('token')! } : {}),
  })

  try {
    switch (command) {
      case 'export': {
        const out = arg('out')
        if (!out) throw new SyncError('缺少 --out <输出文件>')
        const r = engine.exportFile(out)
        process.stdout.write('已导出 ' + r.count + ' 条变更到 ' + r.path + '\n')
        break
      }
      case 'import': {
        const input = arg('in')
        if (!input) throw new SyncError('缺少 --in <输入文件>')
        const results = engine.importFile(input)
        const applied = results.filter((r) => r.outcome !== 'skipped' && r.outcome !== 'kept_local')
        const kept = results.filter((r) => r.outcome === 'kept_local')
        process.stdout.write(
          '导入完成：应用 ' + applied.length + ' 条，保留本地版本 ' + kept.length +
            ' 条，共 ' + results.length + ' 条\n',
        )
        break
      }
      case 'push': {
        const r = await engine.push()
        process.stdout.write('推送完成：成功 ' + r.pushed + ' 条，被拒 ' + r.rejected + ' 条\n')
        break
      }
      case 'pull': {
        const r = await engine.pull()
        process.stdout.write('拉取完成：合入 ' + r.pulled + ' 条变更，游标 ' + r.cursor + '\n')
        break
      }
      case 'sync': {
        const r = await engine.syncOnce()
        process.stdout.write(
          '同步完成：推送 ' + r.pushed + ' 条（被拒 ' + r.rejected + '），拉取 ' + r.pulled +
            ' 条，游标 ' + r.cursor + '\n',
        )
        break
      }
      case 'daemon': {
        const interval = Number(arg('interval') ?? '30000')
        process.stdout.write('自动同步已启动，间隔 ' + interval + 'ms，Ctrl+C 退出\n')
        await engine.run({
          intervalMs: interval,
          onError: (err) => process.stderr.write('[sync] ' + err.message + '\n'),
        })
        break
      }
      default:
        process.stderr.write('未知命令: ' + command + '\n')
        usage()
        process.exit(2)
    }
  } finally {
    engine.close()
  }
}

main().catch((err) => {
  process.stderr.write('[sync] ' + String(err?.message ?? err) + '\n')
  process.exit(1)
})
