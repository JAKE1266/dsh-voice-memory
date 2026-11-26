/**
 * dsh-voice-memory — sherpa-onnx 桥接层。
 *
 * ## 为什么是 sherpa
 *
 * DSH 桌面端自己就带着 sherpa-onnx 的 Node 原生插件
 * （`app.asar.unpacked/dsh/node_modules/sherpa-onnx-<platform>/sherpa-onnx.node`，
 * 内含 onnxruntime + 声纹/分离/识别/VAD/TTS 共 104 个导出）。它是 DSH 安装包的
 * 一部分，不需要用户额外装任何东西，也不需要联网。
 *
 * 本插件只用到其中三件事：
 *   - `createSpeakerEmbeddingExtractor`  把一段音频压成一条 192 维声纹向量；
 *   - `createOfflineSpeakerDiarization`  把长音频切成「谁在什么时候说话」；
 *   - `readWave`                          读 WAV（免去自己写解码器）。
 *
 * ## 这个模块的核心职责是「不许炸」
 *
 * 原生模块可能因为平台、Electron ABI、安装不完整而加载失败。声纹模型是**数据**，
 * 默认根本不存在（本插件不随包分发模型）。这两种情况都必须在启动时被平静地吞掉，
 * 变成一个可读的 `degraded` 原因——绝不能让一个可选的语音插件把整个 DSH 拖崩。
 * 所以：`loadSherpa()` 永不抛异常，失败原因逐条记录，供设置页显示。
 *
 * @module lib/sherpa
 */

import { createRequire } from 'node:module'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

const require = createRequire(import.meta.url)

/** 平台 → 包名后缀，与 DSH 自己的命名一致。 */
const PLATFORM_PACKAGE = {
  'win32-x64': 'sherpa-onnx-win-x64',
  'win32-arm64': 'sherpa-onnx-win-arm64',
  'linux-x64': 'sherpa-onnx-linux-x64',
  'linux-arm64': 'sherpa-onnx-linux-arm64',
  'darwin-x64': 'sherpa-onnx-darwin-x64',
  'darwin-arm64': 'sherpa-onnx-darwin-arm64',
}

/** 当前平台对应的包名，未知平台返回 null。 */
export function sherpaPackageName(platform = process.platform, arch = process.arch) {
  return PLATFORM_PACKAGE[`${platform}-${arch}`] ?? null
}

/**
 * 在若干候选根目录下找出 sherpa 原生模块所在目录。
 *
 * 顺序体现了「谁的 sherpa 更该被信任」：宿主自带的 > 用户自己装的。
 * 之所以要把宿主目录传进来而不是硬编码路径，是因为 DSH 的安装位置随用户和
 * 版本而变，写死路径必然在某台机器上失效。
 *
 * @param {string[]} roots 候选根目录（通常是 `<resources>/app.asar.unpacked/dsh/node_modules`）。
 * @returns {{dir: string, source: string} | null}
 */
export function locateSherpa(roots = []) {
  const pkg = sherpaPackageName()
  if (pkg === null) return null
  for (const root of roots) {
    if (typeof root !== 'string' || root.length === 0) continue
    const dir = join(root, pkg)
    try {
      if (existsSync(join(dir, 'sherpa-onnx.node'))) return { dir, source: root }
    } catch {
      /* 权限等异常直接跳过这个候选根 */
    }
  }
  return null
}

/**
 * 推测 DSH 自带的 node_modules 位置。
 *
 * 这里**必须**足够宽容，因为 host 进程的形态比想象中多：Electron 桌面端、
 * 打包后的独立 CLI、以及开发态下用系统 node 跑的 loader（`process.execPath`
 * 会指向 `node.exe` 而不是 DSH 本身）。只从 `execPath` 推一层目录的做法在
 * 后两种形态下必然失效——这一点是被自测里那条「本机引擎可用性」抓出来的，
 * 当时它在本机明明装着引擎的情况下报了「未找到」。
 *
 * 于是改为「锚点 × 相对布局」的笛卡尔积，外加向上回溯：
 *   - 锚点：execPath 所在目录、Electron 的 resourcesPath、以及若干已知的
 *     桌面端安装根（Windows 的 LOCALAPPDATA/ProgramFiles、macOS 的
 *     /Applications）——桌面端是本插件的主场景，值得显式覆盖；
 *   - 布局：`resources/app.asar.unpacked/dsh/node_modules`（Win/Linux）与
 *     `Contents/Resources/app.asar.unpacked/dsh/node_modules`（macOS）。
 *
 * 这些都是**有限次 stat**，不做全盘遍历：启动时的全盘搜索会比找不到更糟。
 * 另外永远保留 `DSH_SHERPA_ROOT` 作为显式逃生口。
 *
 * @returns {string[]} 按可信度排序的候选根目录（已去重）。
 */
export function hostSherpaRoots() {
  const roots = []
  const push = (p) => {
    if (typeof p === 'string' && p.length > 0 && !roots.includes(p)) roots.push(p)
  }
  const layouts = [
    ['resources', 'app.asar.unpacked', 'dsh', 'node_modules'],
    ['Contents', 'Resources', 'app.asar.unpacked', 'dsh', 'node_modules'],
  ]

  // 0) 显式覆盖：逃生口，永远排第一。
  if (process.env.DSH_SHERPA_ROOT) push(process.env.DSH_SHERPA_ROOT)

  // 1) 从 execPath 向上回溯若干层，逐层套用每种布局。
  const exec = process.execPath
  if (typeof exec === 'string' && exec.length > 0) {
    let dir = join(exec, '..')
    for (let up = 0; up < 4; up++) {
      for (const layout of layouts) push(join(dir, ...layout))
      const parent = join(dir, '..')
      if (parent === dir) break
      dir = parent
    }
  }

  // 2) Electron 主进程的 resourcesPath。
  const resources = process.resourcesPath
  if (typeof resources === 'string' && resources.length > 0) {
    push(join(resources, 'app.asar.unpacked', 'dsh', 'node_modules'))
  }

  // 3) 已知桌面端安装根。Windows 上 Electron 应用常见的三个位置。
  if (process.platform === 'win32') {
    for (const base of [process.env.LOCALAPPDATA, process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)']]) {
      if (typeof base !== 'string' || base.length === 0) continue
      push(join(base, 'Programs', 'DeepSeek Harness', 'resources', 'app.asar.unpacked', 'dsh', 'node_modules'))
      push(join(base, 'DeepSeek Harness', 'resources', 'app.asar.unpacked', 'dsh', 'node_modules'))
    }
  } else if (process.platform === 'darwin') {
    for (const name of ['DeepSeek Harness', 'DeepSeekHarness']) {
      push(join('/Applications', `${name}.app`, 'Contents', 'Resources', 'app.asar.unpacked', 'dsh', 'node_modules'))
    }
  }

  // 4) 兜底：DSH_HOME 下的运行时，以及本插件自己的 vendor 目录
  //    （用户手动 `npm i sherpa-onnx-win-x64` 到插件里时走这条）。
  if (typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.length > 0) {
    push(join(process.env.DSH_HOME, 'dsh-runtimes', 'node_modules'))
  }
  push(join(process.cwd(), 'node_modules'))
  return roots
}

let cached = null

/**
 * 加载 sherpa 原生模块。**永不抛异常。**
 *
 * @param {{roots?: string[], logger?: any}} options
 * @returns {{ok: true, api: any, dir: string, attempts: string[]}
 *         | {ok: false, reason: string, attempts: string[], api: null, dir: null}}
 */
export function loadSherpa(options = {}) {
  if (cached !== null && options.roots === undefined) return cached
  const attempts = []
  const api = { ok: false, reason: 'not-attempted', attempts, api: null, dir: null }

  const roots = options.roots ?? hostSherpaRoots()
  const pkg = sherpaPackageName()
  if (pkg === null) {
    api.reason = `不支持的平台：${process.platform}-${process.arch}`
    if (options.roots === undefined) cached = api
    return api
  }

  const found = locateSherpa(roots)
  if (found === null) {
    attempts.push(...roots.map((r) => `未找到 ${join(r, pkg, 'sherpa-onnx.node')}`))
    api.reason = `未在本机找到 DSH 自带的 ${pkg}（离线语音引擎不可用）`
    if (options.roots === undefined) cached = api
    return api
  }

  // 直接 require .node：这是唯一可靠的入口，包内没有 index.js。
  const entry = join(found.dir, 'sherpa-onnx.node')
  try {
    const mod = require(entry)
    if (mod === null || typeof mod !== 'object' || typeof mod.createOfflineRecognizer !== 'function') {
      throw new Error('模块已加载但缺少预期导出')
    }
    api.ok = true
    api.reason = ''
    api.api = mod
    api.dir = found.dir
    api.attempts = attempts
    api.onnxruntimeVersion = mod.onnxruntimeVersion
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    attempts.push(`${entry}: ${message}`)
    api.reason = `离线语音引擎加载失败：${message}`
  }
  if (options.roots === undefined) cached = api
  return api
}

/**
 * 在插件目录与用户数据目录里找出一个目录下的模型文件。
 *
 * 约定（与 sherpa 官方模型包的目录名保持一致，用户从官方 releases 解压即可用）：
 *   - `<dir>/speaker-embedding.onnx`                         声纹模型（必需）
 *   - `<dir>/segmentation.onnx`                              说话人分离（可选）
 *   - `<dir>/tokens.txt` + `<dir>/*.onnx`                    识别模型（可选）
 *
 * 为了让用户「扔进文件夹就行」，这里还接受官方包里那种带前缀的文件名
 * （例如 `3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx`、`model.onnx`、
 * `*segmentation*.onnx`），做一次宽松匹配。
 *
 * @param {string[]} dirs 候选目录，按优先级排列。
 * @returns {{dir: string|null, embedding: string|null, segmentation: string|null,
 *            tokens: string|null, recognizer: string|null, candidates: string[]}}
 */
export function findModels(dirs = []) {
  const result = {
    dir: null,
    embedding: null,
    segmentation: null,
    tokens: null,
    recognizer: null,
    candidates: [],
  }
  for (const dir of dirs) {
    if (typeof dir !== 'string' || dir.length === 0) continue
    result.candidates.push(dir)
    let files
    try {
      if (!existsSync(dir) || !statSync(dir).isDirectory()) continue
      files = readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.onnx'))
    } catch {
      continue
    }
    const pick = (test) => {
      const hit = files.find(test)
      return hit === undefined ? null : join(dir, hit)
    }
    const embedding = pick(
      (f) =>
        /speaker[-_]?embedding/i.test(f) ||
        /(campplus|eres2net|3dspeaker|wespeaker|ecapa)/i.test(f),
    )
    if (embedding === null) continue // 没有声纹模型的目录直接跳过
    result.dir = dir
    result.embedding = embedding
    result.segmentation = pick((f) => /segment/i.test(f))
    result.tokens = null
    result.recognizer = null
    try {
      const tokens = readdirSync(dir).find((f) => /tokens\.txt$/i.test(f))
      if (tokens !== undefined) result.tokens = join(dir, tokens)
      const asr = files.find((f) => /(paraformer|whisper|zipformer|sensevoice|moonshine)/i.test(f))
      if (asr !== undefined) result.recognizer = join(dir, asr)
    } catch {
      /* tokens 是可选增强，读不到就算了 */
    }
    return result
  }
  return result
}
