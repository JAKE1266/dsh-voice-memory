/**
 * dsh-voice-memory — 声纹库持久化。
 *
 * 两个刻意的设计决定，都来自 DSH 生态里已经踩过的坑：
 *
 * 1. **状态放 `$DSH_HOME`，不放 localStorage。** DSH 桌面端每次启动都绑一个
 *    随机端口，浏览器 origin 因此每次都变，localStorage 里的东西看起来会「自己
 *    消失」（dsh-dream-skin 为此专门写了宿主半来绕开）。声纹库是用户长期积累的
 *    资产，绝不能因为重启而丢，所以必须由 host 半持有。
 *
 * 2. **原子写。** 声纹库是一个会不断被追加的文件，写入过程被中断（关窗、崩溃）
 *    会留下半个 JSON。用「写临时文件 + rename」保证任何时刻磁盘上都有一份完整
 *    可解析的状态；rename 在 Windows 上偶发被占用而失败，所以保留直接写入兜底。
 *
 * @module lib/store
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { deserializeLibrary, serializeLibrary } from './identity.js'

/** DSH 主目录。 */
export function resolveDshHome(env = process.env) {
  if (typeof env.DSH_HOME === 'string' && env.DSH_HOME.length > 0) return env.DSH_HOME
  return join(homedir(), '.dsh')
}

/** 声纹库文件名。 */
export const STATE_FILENAME = 'voice-memory.json'

/** 声纹库的绝对路径。 */
export function statePath(home = resolveDshHome()) {
  return join(home, STATE_FILENAME)
}

/** 会话归档目录：每次「听」的结果按会话落盘，便于回溯。 */
export function sessionsDir(home = resolveDshHome()) {
  return join(home, 'voice-memory', 'sessions')
}

/**
 * 读写声纹库。**构造时永不抛异常**；损坏的状态退回空库并把原因记在 `lastError`。
 */
export class VoiceMemoryStore {
  /**
   * @param {{home?: string, logger?: any, tune?: object}} options
   */
  constructor(options = {}) {
    this.home = options.home ?? resolveDshHome()
    this.logger = options.logger ?? null
    this.file = statePath(this.home)
    this.tune = options.tune ?? {}
    this.lastError = ''
    this.library = this.#load()
  }

  #load() {
    try {
      if (!existsSync(this.file)) return deserializeLibrary(null, this.tune)
      const text = readFileSync(this.file, 'utf8')
      const raw = JSON.parse(text)
      return deserializeLibrary(raw, this.tune)
    } catch (error) {
      // 损坏的库不该让插件消失：把坏文件改名留存，用户还能手工抢救。
      const message = error instanceof Error ? error.message : String(error)
      this.lastError = `声纹库读取失败（已从空库开始）：${message}`
      this.#quarantine()
      return deserializeLibrary(null, this.tune)
    }
  }

  /** 把无法解析的状态文件挪到一边，避免下次启动继续失败。 */
  #quarantine() {
    try {
      if (!existsSync(this.file)) return
      const backup = `${this.file}.corrupt-${Date.now()}`
      renameSync(this.file, backup)
      this.lastError += `（原文件已备份为 ${backup}）`
    } catch {
      /* 备份失败不影响继续跑 */
    }
  }

  /** 原子落盘。返回是否成功——调用方（HTTP 路由）据此如实回报。 */
  save() {
    try {
      const file = this.file
      mkdirSync(dirname(file), { recursive: true })
      const body = JSON.stringify(serializeLibrary(this.library), null, 2)
      const tmp = `${file}.tmp`
      // 权限 0600：声纹是生物特征，等同敏感个人信息，不该让同机其它用户读到。
      writeFileSync(tmp, body, { encoding: 'utf8', mode: 0o600 })
      try {
        renameSync(tmp, file)
      } catch {
        writeFileSync(file, body, { encoding: 'utf8', mode: 0o600 })
      }
      return true
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.lastError = `声纹库写入失败：${message}`
      this.logger?.warn?.(`[voice-memory] ${this.lastError}`)
      return false
    }
  }

  /** 面向界面的档案摘要（不含向量，避免几十 KB 的数组塞进 HTTP 响应）。 */
  speakers() {
    return [...this.library.speakers.values()]
      .sort((a, b) => b.weight - a.weight || a.createdAt - b.createdAt)
      .map((s) => ({
        id: s.id,
        label: s.label,
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
        observations: s.observations.length,
        weight: Math.round(s.weight * 1000) / 1000,
        spread: Math.round(s.spread * 1e5) / 1e5,
        sessions: s.sessions.length,
        notes: s.notes,
        pinned: s.pinned,
      }))
  }

  /** 写入一次听辨的归档，便于日后回溯（而不是只有一个不断被覆盖的库）。 */
  saveSession(sessionId, payload) {
    try {
      const dir = sessionsDir(this.home)
      mkdirSync(dir, { recursive: true })
      const file = join(dir, `${String(sessionId).replace(/[^a-zA-Z0-9_-]/g, '_')}.json`)
      writeFileSync(file, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 })
      return file
    } catch (error) {
      this.logger?.warn?.(`[voice-memory] 会话归档失败：${String(error)}`)
      return null
    }
  }
}
