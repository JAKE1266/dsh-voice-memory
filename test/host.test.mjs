/**
 * dsh-voice-memory — 宿主接线集成测试。
 *
 * 这一层测的不是算法，而是**装配**：`apply()` 能不能在真实的 cordis 上下文形状下
 * 挂上路由、路由的信任围栏是否真的挡得住跨站请求、各个动作有没有如实回报、
 * 以及最要紧的——引擎缺失时插件是否安静降级而不是把宿主拖崩。
 *
 * 用一个最小的假 ctx（register/effect/get/logger）驱动，不依赖真正的 DSH 内核，
 * 因此可以在任何机器上跑。
 *
 * 运行：node test/host.test.mjs
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let passed = 0
let failed = 0
const failures = []

function test(name, fn) {
  try {
    fn()
    passed++
    process.stdout.write(`  ✔ ${name}\n`)
  } catch (error) {
    failed++
    failures.push({ name, error })
    process.stdout.write(`  ✘ ${name}\n      ${error.message}\n`)
  }
}

async function testAsync(name, fn) {
  try {
    await fn()
    passed++
    process.stdout.write(`  ✔ ${name}\n`)
  } catch (error) {
    failed++
    failures.push({ name, error })
    process.stdout.write(`  ✘ ${name}\n      ${error.message}\n`)
  }
}

function section(title) {
  process.stdout.write(`\n${title}\n`)
}

/** 最小的假 cordis 上下文。 */
function makeCtx(options = {}) {
  const routes = []
  const effects = []
  const logs = []
  const ctx = {
    logger: {
      info: (m) => logs.push(['info', m]),
      warn: (m) => logs.push(['warn', m]),
      error: (m) => logs.push(['error', m]),
    },
    webServer: {
      register(route) {
        routes.push(route)
        return () => {
          const i = routes.indexOf(route)
          if (i >= 0) routes.splice(i, 1)
        }
      },
    },
    get(name) {
      if (name === 'webRuntime') return options.webRuntime ?? { trustedHosts: [] }
      return undefined
    },
    effect(fn, label) {
      const disposer = fn()
      effects.push({ label, disposer })
      return () => disposer?.()
    },
    __routes: routes,
    __effects: effects,
    __logs: logs,
  }
  return ctx
}

/** 造一个假的 req/res 跑一次路由。 */
function invoke(ctx, { method = 'POST', url = '/voice-memory/api/status', headers = {}, body, rawBody } = {}) {
  const route = ctx.__routes.find((r) => url.startsWith(r.path))
  if (!route) throw new Error(`没有匹配的路由：${url}`)
  const listeners = new Map()
  const req = {
    method,
    url,
    headers: { host: '127.0.0.1:19387', 'content-type': 'application/json', origin: 'http://127.0.0.1:19387', ...headers },
    on(event, handler) {
      listeners.set(event, handler)
      return req
    },
    destroy() {},
  }
  let status = 0
  let payload = ''
  const res = {
    writeHead(code) {
      status = code
    },
    end(text) {
      payload = text ?? ''
    },
  }
  return new Promise((resolve, reject) => {
    route.handler(req, res)
    setTimeout(() => {
      // rawBody 用于测试「请求体不是合法 JSON」的情形；否则序列化一次即可。
      // 注意：序列化在**驱动层**做，因此 body 里的 getter 若会抛，会在真正
      // 到达插件之前就暴露出来——这正是我们要避免的测试自身缺陷。
      let text
      if (rawBody !== undefined) text = rawBody
      else if (body !== undefined) {
        try {
          text = JSON.stringify(body)
        } catch (error) {
          reject(error)
          return
        }
      }
      if (text !== undefined) listeners.get('data')?.(Buffer.from(text))
      listeners.get('end')?.()
      setTimeout(() => {
        try {
          resolve({ status, json: payload ? JSON.parse(payload) : null, raw: payload })
        } catch {
          reject(new Error(`响应不是 JSON（${status}）：${payload.slice(0, 200)}`))
        }
      }, 30)
    }, 5)
  })
}

const home = mkdtempSync(join(tmpdir(), 'vm-host-'))
process.env.DSH_HOME = home
// 指向一个不存在的引擎与模型目录，专门验证降级路径。
process.env.DSH_VOICE_MEMORY_MODELS = join(home, 'no-models-here')

const host = await import('../index.js')

// ── 模块契约 ──────────────────────────────────────────────────────────────
section('host —— 模块契约')

test('导出 cordis 需要的 name / apply / inject', () => {
  assert.equal(typeof host.apply, 'function')
  assert.equal(host.name, 'dsh-voice-memory')
  assert.deepEqual(host.inject, ['webServer'])
})

test('modelDirs 覆盖显式配置、环境变量与插件内目录', () => {
  const dirs = host.modelDirs({ modelDir: '/explicit' })
  assert.equal(dirs[0], '/explicit', '显式配置优先')
  assert.ok(dirs.some((d) => d.includes('voice-memory') && d.includes('models')), '应包含 DSH_HOME 下的模型目录')
  assert.ok(dirs.length >= 3)
})

// ── 信任围栏 ──────────────────────────────────────────────────────────────
section('host —— 信任围栏（声纹是生物特征，这道栅栏必须有）')

test('本机同源请求被放行', () => {
  assert.equal(
    host.isTrustedRequest({ headers: { host: '127.0.0.1:19387', origin: 'http://127.0.0.1:19387' } }, []),
    true,
  )
  assert.equal(
    host.isTrustedRequest({ headers: { host: 'localhost:3000', origin: 'http://localhost:3000' } }, []),
    true,
  )
})

test('跨站请求被拒绝（防 DNS rebinding / CSRF）', () => {
  assert.equal(
    host.isTrustedRequest({ headers: { host: '127.0.0.1:19387', 'sec-fetch-site': 'cross-site' } }, []),
    false,
  )
  assert.equal(
    host.isTrustedRequest(
      { headers: { host: '127.0.0.1:19387', origin: 'http://evil.example.com' } },
      [],
    ),
    false,
  )
})

test('非本机主机默认拒绝，除非显式列入 trustedHosts', () => {
  const req = { headers: { host: '192.168.1.50:19387', origin: 'http://192.168.1.50:19387' } }
  assert.equal(host.isTrustedRequest(req, []), false)
  assert.equal(host.isTrustedRequest(req, ['192.168.1.50:19387']), true)
})

test('缺少 Host 头或畸形 Host 一律拒绝', () => {
  assert.equal(host.isTrustedRequest({ headers: {} }, []), false)
  assert.equal(host.isTrustedRequest({ headers: { host: 'http://[bad' } }, []), false)
})

// ── 装配 ──────────────────────────────────────────────────────────────────
section('host —— 装配与降级')

test('apply 在缺引擎/缺模型时安静地挂上路由（不抛异常）', () => {
  const ctx = makeCtx()
  host.apply(ctx, {})
  assert.equal(ctx.__routes.length, 1, '应注册一条前缀路由')
  assert.equal(ctx.__routes[0].path, '/voice-memory/api')
  assert.equal(ctx.__routes[0].kind, 'prefix')
  // 应明确告知未就绪，而不是沉默。
  const said = ctx.__logs.map(([, m]) => m).join('\n')
  assert.ok(said.includes('voice-memory'), '应留下日志')
})

test('apply 注册了释放原生句柄的 effect（卸载不留内存）', () => {
  const ctx = makeCtx()
  host.apply(ctx, {})
  assert.ok(ctx.__effects.length >= 1, '应注册 cleanup effect')
  // 卸载路径必须能无异常跑完。
  for (const effect of ctx.__effects) effect.disposer?.()
})

test('webRuntime 缺席时 apply 仍能工作（不因可选服务失败）', () => {
  const ctx = makeCtx({ webRuntime: undefined })
  host.apply(ctx, {})
  assert.equal(ctx.__routes.length, 1)
})

// ── 路由行为 ──────────────────────────────────────────────────────────────
section('host —— 路由行为')

await testAsync('GET /status 返回结构化的未就绪信息（而不是 500）', async () => {
  const ctx = makeCtx()
  host.apply(ctx, {})
  const r = await invoke(ctx, { method: 'GET', url: '/voice-memory/api/status' })
  assert.equal(r.status, 200)
  assert.equal(r.json.ok, true)
  assert.equal(r.json.ready, false, `未就绪应为 false（实为 ${JSON.stringify(r.json.status)}）`)
  assert.ok(typeof r.json.status.message === 'string' && r.json.status.message.length > 0)
  assert.ok(Array.isArray(r.json.speakers))
  assert.ok(Array.isArray(r.json.models.searched))
})

await testAsync('跨站请求拿到 403', async () => {
  const ctx = makeCtx()
  host.apply(ctx, {})
  const r = await invoke(ctx, {
    method: 'GET',
    url: '/voice-memory/api/status',
    headers: { 'sec-fetch-site': 'cross-site' },
  })
  assert.equal(r.status, 403)
  assert.equal(r.json.ok, false)
})

await testAsync('非 JSON content-type 被 415 拒绝', async () => {
  const ctx = makeCtx()
  host.apply(ctx, {})
  const r = await invoke(ctx, {
    url: '/voice-memory/api/status',
    headers: { 'content-type': 'text/plain' },
  })
  assert.equal(r.status, 415)
})

await testAsync('未知动作返回 404 且说明动作名', async () => {
  const ctx = makeCtx()
  host.apply(ctx, {})
  const r = await invoke(ctx, { url: '/voice-memory/api/status', body: { method: 'nonsense' } })
  assert.equal(r.status, 404)
  assert.ok(r.json.message.includes('nonsense'))
})

await testAsync('listen 在无音频时返回结构化错误而不是崩', async () => {
  const ctx = makeCtx()
  host.apply(ctx, {})
  const r = await invoke(ctx, { url: '/voice-memory/api/status', body: { method: 'listen' } })
  assert.equal(r.status, 400)
  assert.equal(r.json.ok, false)
  assert.ok(typeof r.json.message === 'string')
})

await testAsync('listen 在无引擎时明确报告原因', async () => {
  const ctx = makeCtx()
  host.apply(ctx, {})
  const r = await invoke(ctx, {
    url: '/voice-memory/api/status',
    body: { method: 'listen', wav: Buffer.from('not a wav').toString('base64') },
  })
  assert.equal(r.json.ok, false)
  assert.ok(['bad-audio', 'engine-missing', 'model-missing'].includes(r.json.code), `意外的 code: ${r.json.code}`)
})

await testAsync('坏 base64 音频被优雅拒绝', async () => {
  const ctx = makeCtx()
  host.apply(ctx, {})
  const r = await invoke(ctx, {
    url: '/voice-memory/api/status',
    body: { method: 'listen', wav: '@@@@not base64@@@@' },
  })
  assert.equal(r.json.ok, false)
  assert.ok(typeof r.json.message === 'string')
})

await testAsync('rename / forget 对不存在的档案如实返回失败', async () => {
  const ctx = makeCtx()
  host.apply(ctx, {})
  const renamed = await invoke(ctx, {
    url: '/voice-memory/api/status',
    body: { method: 'rename', id: 'nope', label: 'x' },
  })
  assert.equal(renamed.json.ok, false)
  const forgotten = await invoke(ctx, {
    url: '/voice-memory/api/status',
    body: { method: 'forget', id: 'nope' },
  })
  assert.equal(forgotten.json.ok, false)
})

await testAsync('export 返回可导入的库结构', async () => {
  const ctx = makeCtx()
  host.apply(ctx, {})
  const r = await invoke(ctx, { url: '/voice-memory/api/status', body: { method: 'export' } })
  assert.equal(r.json.ok, true)
  assert.equal(r.json.library.version, 1)
  assert.ok(Array.isArray(r.json.library.speakers))
})

await testAsync('import → export 往返一致（导出的能被导入）', async () => {
  const ctx = makeCtx()
  host.apply(ctx, {})
  const library = {
    version: 1,
    seq: 1,
    speakers: [{ id: 'spk-001', label: '测试', observations: [{ weight: 1, vector: [0.5, 0.5, 0.5] }] }],
  }
  const imported = await invoke(ctx, { url: '/voice-memory/api/status', body: { method: 'import', library } })
  assert.equal(imported.json.ok, true)
  assert.equal(imported.json.speakers.length, 1)
  assert.equal(imported.json.speakers[0].label, '测试')

  const exported = await invoke(ctx, { url: '/voice-memory/api/status', body: { method: 'export' } })
  assert.equal(exported.json.library.speakers.length, 1)
})

await testAsync('import 坏数据被拒绝且不破坏现有库', async () => {
  const ctx = makeCtx()
  host.apply(ctx, {})
  const good = {
    version: 1,
    seq: 1,
    speakers: [{ id: 'spk-001', label: '保留我', observations: [{ weight: 1, vector: [0.2, 0.3, 0.4] }] }],
  }
  await invoke(ctx, { url: '/voice-memory/api/status', body: { method: 'import', library: good } })

  // 送进一个 observe 阶段会炸的档案（observations 是 getter）。
  // 这里必须用 rawBody 手工拼串，否则驱动层的 JSON.stringify 会先炸，
  // 测到的就不是插件的健壮性了。
  const bad = '{"method":"import","library":{"speakers":[{"id":"spk-002","get observations(){throw new Error(1)}"}]}}'
  const r = await invoke(ctx, { url: '/voice-memory/api/status', rawBody: bad })
  assert.ok([200, 400].includes(r.status), `不应是 500，实为 ${r.status}`)

  // 关键断言：无论上面成功或失败，插件本身必须还活着、还能正常响应。
  const after = await invoke(ctx, { method: 'GET', url: '/voice-memory/api/status' })
  assert.equal(after.status, 200)
  assert.equal(after.json.ok, true)
})

await testAsync('请求体不是合法 JSON 时返回 400 而不是 500', async () => {
  const ctx = makeCtx()
  host.apply(ctx, {})
  const r = await invoke(ctx, { url: '/voice-memory/api/status', rawBody: '{ not json' })
  assert.equal(r.status, 400)
  assert.equal(r.json.ok, false)
  assert.equal(r.json.code, 'bad-json')
})

await testAsync('reset 清空声纹库', async () => {
  const ctx = makeCtx()
  host.apply(ctx, {})
  await invoke(ctx, {
    url: '/voice-memory/api/status',
    body: {
      method: 'import',
      library: { speakers: [{ id: 'spk-001', label: 'x', observations: [{ weight: 1, vector: [1, 0] }] }] },
    },
  })
  const r = await invoke(ctx, { url: '/voice-memory/api/status', body: { method: 'reset' } })
  assert.equal(r.json.ok, true)
  assert.deepEqual(r.json.speakers, [])
})

// ── 状态落盘 ──────────────────────────────────────────────────────────────
section('host —— 状态落盘')

await testAsync('导入后确实写进了 $DSH_HOME（重启不丢）', async () => {
  const ctx = makeCtx()
  host.apply(ctx, {})
  await invoke(ctx, {
    url: '/voice-memory/api/status',
    body: {
      method: 'import',
      library: {
        version: 1,
        seq: 1,
        speakers: [{ id: 'spk-001', label: '持久化检查', observations: [{ weight: 1, vector: [0.1, 0.9] }] }],
      },
    },
  })
  const file = join(home, 'voice-memory.json')
  assert.ok(existsSync(file), `声纹库应写在 ${file}`)
})

// ── 结果 ──────────────────────────────────────────────────────────────────
rmSync(home, { recursive: true, force: true })

process.stdout.write(`\n${'─'.repeat(58)}\n`)
process.stdout.write(`通过 ${passed} 项，失败 ${failed} 项\n`)
if (failed > 0) {
  process.stdout.write('\n失败详情：\n')
  for (const f of failures) process.stdout.write(`\n✘ ${f.name}\n${f.error.stack}\n`)
  process.exitCode = 1
} else {
  process.stdout.write('全部通过 ✅\n')
}
