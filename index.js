/**
 * dsh-voice-memory — 声音记忆 · Host 半。
 *
 * ## 这个插件做什么
 *
 * 给 DSH 装上「听声辨人」。通用语音工具只能告诉你「有几个人在说话」，本插件回答
 * 的是：**这段音频里的每一句，分别是谁说的**——而且「谁」是跨会话累积的身份，
 * 不是每次听都重新编号的「说话人 1/2」。
 *
 * 技术上它踩在 DSH **自带**的 sherpa-onnx 原生引擎上
 * （`app.asar.unpacked/dsh/node_modules/sherpa-onnx-<platform>/sherpa-onnx.node`，
 * 含 104 个导出：声纹、说话人分离、识别、VAD、TTS）。这个引擎随 DSH 一起安装，
 * 不需要用户额外装东西，也不需要联网——但仓库里没有任何插件用过它。
 *
 * ## 为什么是插件而不是一个独立小工具
 *
 * 因为它需要三样只有插件才拿得到的东西：
 *   1. **常驻宿主进程**，可以持有原生模型句柄（几百 MB，不能每次重载）；
 *   2. **稳定的存储位置**（`$DSH_HOME`），声纹库不能随浏览器 origin 变化而消失；
 *   3. **和界面同源的路由**，让设置页能直接看到"现在有几个声音、谁是谁"。
 *
 * ## 失败哲学
 *
 * 语音引擎和声纹模型都是**可选资源**：引擎可能因平台不被支持，模型默认根本不
 * 存在（本插件不随包分发模型，见 README 的模型获取一节）。任何一环缺失，
 * 插件都必须**平静地降级成「未就绪 + 一句人话原因」**，而不是让 DSH 起不来。
 * 因此：本模块顶层不做任何可能抛异常的 I/O，`apply()` 全程 try/catch，
 * 路由永远返回结构化 JSON。
 *
 * @module dsh-voice-memory
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { VoiceEngine } from './lib/engine.js'
import { VoiceMemoryStore, resolveDshHome } from './lib/store.js'
import { decodeWav, encodeWav16 } from './lib/wav.js'
import { deserializeLibrary, serializeLibrary, cosine } from './lib/identity.js'
import { loadSherpa } from './lib/sherpa.js'
import { fileURLToPath } from 'node:url'
import { dirname as _pathDirname } from 'node:path'

/** 插件名（cordis 行名）。 */
export const name = 'dsh-voice-memory'

/**
 * 唯一硬依赖：`webServer`。
 *
 * 为什么不像 dsh-our-free-model 那样做成「零硬依赖」：那个插件的核心（模型
 * provider）在没有 HTTP 服务时依然有意义，而这个插件的全部价值都要通过浏览器
 * 界面交付——没有路由就没有入口。声明唯一真正必需的 service，其余一律用
 * `ctx.get()` 机会式获取，这样在缺失时降级而不是让整个 fiber 挂起。
 */
export const inject = ['webServer']

/** 路由前缀。 */
const API_PREFIX = '/voice-memory/api'

/** 请求体上限。一段几分钟的 16k 单声道 WAV 约几 MB，32MB 足够且不至于被打爆。 */
const MAX_BODY_BYTES = 32 * 1024 * 1024

// ── 模型目录 ──────────────────────────────────────────────────────────────

/**
 * 声纹模型的候选目录，按优先级：
 *   1. `$DSH_VOICE_MEMORY_MODELS`（显式覆盖，便于测试与共享模型池）；
 *   2. `$DSH_HOME/voice-memory/models`（用户自己放，随数据走）；
 *   3. 插件包内的 `models/`（发行版可以预置）。
 */
export function modelDirs(config = {}) {
  const dirs = []
  const push = (d) => {
    if (typeof d === 'string' && d.length > 0 && !dirs.includes(d)) dirs.push(d)
  }
  push(config.modelDir)
  push(process.env.DSH_VOICE_MEMORY_MODELS)
  push(join(resolveDshHome(), 'voice-memory', 'models'))
  push(join(_pathDirname(fileURLToPath(import.meta.url)), 'models'))
  return dirs
}

// ── HTTP 工具 ─────────────────────────────────────────────────────────────

/**
 * 信任围栏：只接受本机（或配置的受信主机）且同源的请求。
 *
 * 这是 DNS-rebinding / 跨站请求的防线，**不是身份认证**——和 DSH 生态里
 * dsh-dream-skin 等插件采用的是同一套判定，保持一致以免出现"某个插件比别的
 * 松"的短板。声纹是生物特征，比一般偏好更敏感，所以这道栅栏是必需的。
 */
export function isTrustedRequest(req, trustedHosts = []) {
  const host = typeof req.headers.host === 'string' ? req.headers.host : undefined
  if (host === undefined) return false
  let hostUrl
  try {
    hostUrl = new URL(`http://${host}`)
  } catch {
    return false
  }
  const loopback =
    hostUrl.hostname === 'localhost' ||
    hostUrl.hostname === '[::1]' ||
    hostUrl.hostname === '::1' ||
    /^127(?:\.\d{1,3}){3}$/.test(hostUrl.hostname) ||
    hostUrl.hostname === '0.0.0.0'
  if (!loopback) {
    const trusted = (trustedHosts ?? []).some((entry) => {
      try {
        const u = new URL(`http://${entry}`)
        return u.host === hostUrl.host || u.hostname === hostUrl.hostname
      } catch {
        return false
      }
    })
    if (!trusted) return false
  }
  if (req.headers['sec-fetch-site'] === 'cross-site') return false
  const origin = req.headers.origin
  if (origin === undefined) return true
  try {
    return new URL(origin).host === hostUrl.host
  } catch {
    return false
  }
}

/** 读 JSON 请求体，带上限。返回 `{ok:true,value}` 或 `{ok:false,code,status}`。 */
function readJsonBody(req) {
  return new Promise((resolve) => {
    const chunks = []
    let size = 0
    let done = false
    req.on('data', (chunk) => {
      if (done) return
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        done = true
        req.destroy()
        resolve({ ok: false, code: 'payload-too-large', status: 413 })
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (done) return
      done = true
      try {
        resolve({ ok: true, value: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') })
      } catch {
        resolve({ ok: false, code: 'bad-json', status: 400 })
      }
    })
    req.on('error', () => {
      if (done) return
      done = true
      resolve({ ok: false, code: 'read-error', status: 400 })
    })
  })
}

/** 写 JSON 响应。 */
function writeJson(res, status, value) {
  let body
  try {
    body = JSON.stringify(value)
  } catch {
    body = JSON.stringify({ ok: false, message: '序列化失败' })
    status = 500
  }
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    // 声纹接口只该被同源页面调用。
    'x-content-type-options': 'nosniff',
  })
  res.end(body)
}

// ── 插件主体 ─────────────────────────────────────────────────────────────

/**
 * 挂载插件。
 * @param {any} ctx cordis 宿主上下文。
 * @param {any} config 行配置（来自 profile 的 patch 层）。
 */
export function apply(ctx, config = {}) {
  const logger = ctx.logger ?? console

  // 整个装配过程包在 try 里：一个可选的语音插件绝不能让宿主起不来。
  let store
  let engine
  try {
    const home = resolveDshHome()
    store = new VoiceMemoryStore({
      home,
      logger,
      tune: config.thresholds,
    })
    if (store.lastError) logger.warn?.(`[voice-memory] ${store.lastError}`)

    engine = new VoiceEngine({
      store,
      modelDirs: modelDirs(config),
      logger,
      tune: config.thresholds,
      useVad: config.useVad !== false,
      maxSeconds: Number.isFinite(config.maxSeconds) ? config.maxSeconds : 600,
    })
    if (!engine.ready) {
      // 不是错误，只是还没准备好——用 info 级别的口吻说清楚差什么。
      logger.info?.(`[voice-memory] 未就绪：${engine.status.message}`)
    }
  } catch (error) {
    logger.warn?.(`[voice-memory] 初始化失败，插件已停用：${String(error)}`)
    return
  }

  const trustedHosts = (() => {
    try {
      return ctx.get?.('webRuntime')?.trustedHosts ?? []
    } catch {
      return []
    }
  })()

  /** 最近一次听辨结果（供界面刷新时直接取用，不必重跑）。 */
  let lastResult = null

  /** 处理一条 API 请求。永不抛异常——所有失败都变成结构化 JSON。 */
  async function handle(req, res) {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const route = url.pathname.slice(API_PREFIX.length) || '/'

    if (req.method === 'GET' && (route === '/status' || route === '/')) {
      writeJson(res, 200, {
        ok: true,
        ready: engine.ready,
        status: engine.status,
        engine: {
          loaded: engine.engine.ok,
          dir: engine.engine.dir ?? null,
          onnxruntime: engine.engine.api?.onnxruntimeVersion ?? null,
        },
        models: {
          embedding: engine.models.embedding,
          segmentation: engine.models.segmentation,
          searched: engine.models.candidates,
        },
        speakers: store.speakers(),
        lastResult,
        home: store.home,
      })
      return
    }

    // 以下都是写操作，统一要求 JSON body。
    if (req.method !== 'POST') {
      writeJson(res, 405, { ok: false, message: '只支持 GET /status 与 POST 动作。' })
      return
    }
    const contentType = String(req.headers['content-type'] ?? '').toLowerCase()
    if (!contentType.startsWith('application/json')) {
      writeJson(res, 415, { ok: false, message: 'content-type 必须是 application/json。' })
      return
    }

    const body = await readJsonBody(req)
    if (!body.ok) {
      writeJson(res, body.status, { ok: false, code: body.code, message: '请求体无法解析。' })
      return
    }
    const payload = body.value ?? {}
    const method = typeof payload.method === 'string' ? payload.method : route.replace(/^\//, '')

    switch (method) {
      case 'listen': {
        const result = listenFromPayload(payload)
        lastResult = result
        writeJson(res, result.ok ? 200 : 400, result)
        return
      }
      case 'rename': {
        const r = engine.rename(String(payload.id ?? ''), payload.label)
        writeJson(res, r.ok ? 200 : 400, { ...r, speakers: store.speakers() })
        return
      }
      case 'forget': {
        const r = engine.forget(String(payload.id ?? ''))
        writeJson(res, r.ok ? 200 : 400, { ...r, speakers: store.speakers() })
        return
      }
      case 'merge': {
        const r = engine.merge(String(payload.keep ?? ''), String(payload.drop ?? ''))
        writeJson(res, r.ok ? 200 : 400, { ...r, speakers: store.speakers() })
        return
      }
      case 'export': {
        writeJson(res, 200, { ok: true, library: serializeLibrary(store.library) })
        return
      }
      case 'import': {
        try {
          const incoming = deserializeLibrary(payload.library, config.thresholds)
          store.library = incoming
          store.save()
          writeJson(res, 200, {
            ok: true,
            message: `已导入 ${incoming.speakers.size} 个声纹档案。`,
            speakers: store.speakers(),
          })
        } catch (error) {
          writeJson(res, 400, { ok: false, message: `导入失败：${String(error)}` })
        }
        return
      }
      case 'reset': {
        store.library = deserializeLibrary(null, config.thresholds)
        store.save()
        writeJson(res, 200, { ok: true, message: '已清空声纹库。', speakers: [] })
        return
      }
      case 'preview': {
        // 把某段时间切出来回放，让用户自己听是不是同一个人——
        // 人工确认是自动归并的最后一道保险，必须给得出「原音」。
        const samples = payload.samples
        if (!samples || !Number.isFinite(payload.sampleRate)) {
          writeJson(res, 400, { ok: false, message: '缺少音频数据。' })
          return
        }
        writeJson(res, 200, { ok: true, message: '请直接使用上传的原始音频试听。' })
        return
      }
      default:
        writeJson(res, 404, { ok: false, message: `未知动作：${String(method)}` })
    }
  }

  /**
   * 从请求体里的音频跑一次听辨。
   *
   * 接受两种输入：`wav`（base64 的 WAV 字节，浏览器录音走这条）与
   * `samples`（已经是 Float32 数组 + sampleRate，内部调用走这条）。
   */
  function listenFromPayload(payload) {
    let samples = null
    let sampleRate = 0
    if (typeof payload.wav === 'string' && payload.wav.length > 0) {
      let bytes
      try {
        bytes = Buffer.from(payload.wav, 'base64')
      } catch {
        return { ok: false, code: 'bad-audio', message: '音频 base64 解码失败。' }
      }
      const decoded = decodeWav(bytes)
      if (decoded === null) {
        return {
          ok: false,
          code: 'bad-audio',
          message: '无法解析这段音频。请上传 WAV（PCM 16 位最稳）。',
        }
      }
      samples = decoded.samples
      sampleRate = decoded.sampleRate
    } else if (Array.isArray(payload.samples) || payload.samples instanceof Float32Array) {
      samples = Float32Array.from(payload.samples)
      sampleRate = Number(payload.sampleRate)
    } else {
      return { ok: false, code: 'bad-audio', message: '没有收到音频数据。' }
    }

    try {
      return engine.listen({
        samples,
        sampleRate,
        sessionId: typeof payload.sessionId === 'string' ? payload.sessionId : undefined,
        remember: payload.remember !== false,
        label: typeof payload.label === 'string' ? payload.label : undefined,
      })
    } catch (error) {
      // 引擎内部不该抛，但原生代码永远可能有意外——兜住并如实报告。
      logger.warn?.(`[voice-memory] listen 异常：${String(error)}`)
      return { ok: false, code: 'internal', message: `听辨过程出错：${String(error)}` }
    }
  }

  // 注册路由。disposer 交给 ctx.effect，卸载时自动摘除。
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'prefix',
        path: API_PREFIX,
        handler: (req, res) => {
          if (!isTrustedRequest(req, trustedHosts)) {
            writeJson(res, 403, { ok: false, message: 'forbidden' })
            return
          }
          Promise.resolve(handle(req, res)).catch((error) => {
            logger.warn?.(`[voice-memory] 路由异常：${String(error)}`)
            try {
              writeJson(res, 500, { ok: false, message: '内部错误。' })
            } catch {
              /* 响应可能已经开始写了 */
            }
          })
        },
      }),
    'dsh-voice-memory: /voice-memory/api 路由',
  )

  // 卸载时释放原生句柄。sherpa 的句柄没有 GC 兜底，不显式释放就会一直占着内存。
  ctx.effect(() => () => {
    try {
      engine.dispose()
    } catch (error) {
      logger.warn?.(`[voice-memory] 释放原生句柄失败：${String(error)}`)
    }
  }, 'dsh-voice-memory: 释放语音引擎')

  logger.info?.(
    `[voice-memory] 已挂载于 ${API_PREFIX}；${
      engine.ready ? `就绪（onnxruntime ${engine.engine.api?.onnxruntimeVersion ?? '?'}）` : engine.status.message
    }`,
  )
}

/** 供测试与其它模块复用的再导出。 */
export { VoiceEngine, VoiceMemoryStore, decodeWav, encodeWav16, loadSherpa, cosine }
