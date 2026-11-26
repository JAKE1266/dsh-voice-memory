/**
 * dsh-voice-memory — 听辨引擎：把一段音频变成「谁在什么时候说了话」。
 *
 * 这个模块是纯逻辑与原生推理之间的粘合层。它持有 sherpa 的句柄（声纹提取器、
 * 可选的分离器），对外只暴露一个 `listen()`。
 *
 * ## 句柄生命周期
 *
 * sherpa 的句柄来自原生堆，**没有 GC 兜底**——`createSpeakerEmbeddingExtractor`
 * 建立的模型会一直占着几百 MB 内存直到进程退出。所以这里刻意让句柄在引擎实例
 * 上长期持有并复用（而不是每次听都重新建），并显式暴露 `dispose()`；重复建句柄
 * 是本类插件最容易犯、也最难察觉的资源泄漏。
 *
 * ## 必须显式重采样到 16k
 *
 * 声纹模型固定吃 16kHz。把 44.1kHz 的音频直接喂进去**不会报错**，只会安静地
 * 输出一个错误的向量——然后整个声纹库都是错的。这是本项目里最危险的一个静默
 * 失败点，所以 resample 是硬编码在流程里的，不是可选项。
 *
 * @module lib/engine
 */

import { createLibrary, observe, rank, decide, refreshSpeaker, mergeSpeakers } from './identity.js'
import { segmentByEnergy, observationWeight, resample, mergeRuns, clusterTurns, slice } from './diarize.js'
import { loadSherpa, findModels } from './sherpa.js'

/**
 * 声纹模型要求的采样率。
 *
 * 这个常量是**契约的一部分**：引擎在 listen() 里强制把任何输入重采样到它。
 * 见模块头关于「静默错误」的说明。
 */
const EMBEDDING_SAMPLE_RATE = 16000
export { EMBEDDING_SAMPLE_RATE as SAMPLE_RATE, EMBEDDING_SAMPLE_RATE }

/**
 * 听辨引擎。
 */
export class VoiceEngine {
  /**
   * @param {{store: any, modelDirs: string[], logger?: any,
   *          tune?: object, useVad?: boolean, maxSeconds?: number}} options
   */
  constructor(options) {
    this.store = options.store
    this.logger = options.logger ?? null
    this.modelDirs = options.modelDirs ?? []
    this.tune = options.tune ?? {}
    this.useVad = options.useVad !== false
    /** 单次听辨的音频上限（秒）。超过就只在开头这段里找——不静默截断，要如实报告。 */
    this.maxSeconds = options.maxSeconds ?? 600
    this.engine = loadSherpa({ logger: this.logger })
    this.models = findModels(this.modelDirs)
    this.extractor = null
    this.extractorDim = 0
    this.vad = null
    /** 最近一次的真实原因，供设置页显示，而不是让用户猜为什么没反应。 */
    this.status = this.#describeStatus()
  }

  /** 引擎当前能不能真的干活。 */
  get ready() {
    return this.engine.ok && this.extractor !== null
  }

  #describeStatus() {
    if (!this.engine.ok) {
      return { ready: false, code: 'engine-missing', message: this.engine.reason }
    }
    if (this.models.embedding === null) {
      return {
        ready: false,
        code: 'model-missing',
        message: '未找到声纹模型（speaker-embedding.onnx）。请把 sherpa 的声纹模型放进模型目录后重试。',
        searched: this.models.candidates,
      }
    }
    return { ready: true, code: 'ok', message: '就绪' }
  }

  /**
   * 惰性建立声纹提取器。第一次听辨时才建，避免插件启动就吃掉几百 MB 内存——
   * 一个用户可能装了插件但从不使用它。
   * @returns {boolean} 是否可用。
   */
  ensureExtractor() {
    if (this.extractor !== null) return true
    if (!this.engine.ok || this.models.embedding === null) return false
    try {
      this.extractor = this.engine.api.createSpeakerEmbeddingExtractor({
        model: this.models.embedding,
        numThreads: 2,
        debug: false,
        provider: 'cpu',
      })
      this.extractorDim =
        typeof this.engine.api.speakerEmbeddingExtractorDim === 'function'
          ? this.engine.api.speakerEmbeddingExtractorDim(this.extractor)
          : 0
      this.status = this.#describeStatus()
      return true
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.extractor = null
      this.status = { ready: false, code: 'model-load-failed', message: `声纹模型加载失败：${message}` }
      this.logger?.warn?.(`[voice-memory] ${this.status.message}`)
      return false
    }
  }

  /**
   * 对一段 16k 单声道 PCM 提取声纹向量。
   * @returns {Float64Array | null} 失败返回 null（调用方跳过这一段，不中断整批）。
   */
  embed(samples16k) {
    if (!this.ensureExtractor()) return null
    if (!samples16k || samples16k.length < EMBEDDING_SAMPLE_RATE * 0.2) return null
    try {
      const api = this.engine.api
      const stream = api.createOfflineStream()
      try {
        // sherpa 的 acceptWaveformOffline(stream, sampleRate, samples)
        api.acceptWaveformOffline(stream, EMBEDDING_SAMPLE_RATE, samples16k)
        if (!api.speakerEmbeddingExtractorIsReady(this.extractor, stream)) return null
        const embedding = api.speakerEmbeddingExtractorComputeEmbedding(this.extractor, stream)
        if (!embedding || embedding.length === 0) return null
        return Float64Array.from(embedding)
      } finally {
        // 原生流必须显式释放，否则每段音频泄漏一份。
        try {
          api.destroyOfflineStream?.(stream)
        } catch {
          /* 老版本可能没有该导出，忽略 */
        }
      }
    } catch (error) {
      this.logger?.warn?.(`[voice-memory] 声纹提取失败：${String(error)}`)
      return null
    }
  }

  /**
   * 听一段音频。
   *
   * @param {{samples: Float32Array, sampleRate: number, sessionId?: string,
   *          remember?: boolean, label?: string}} input
   * @returns {{
   *   ok: boolean, code: string, message: string,
   *   sampleRate: number, duration: number, analyzedSeconds: number, truncated: boolean,
   *   turns: Array<{start:number,end:number,duration:number,cluster:number,
   *                 speakerId:string|null,speakerLabel:string,score:number,
   *                 decision:string,isNew:boolean}>,
   *   speakers: Array<{id:string|null,label:string,firstAt:number,totalDuration:number,turns:number,isNew:boolean}>,
   *   unknownTurns: number
   * }}
   */
  listen(input) {
    const started = Date.now()
    const raw = input?.samples
    const rate = input?.sampleRate
    if (!raw || raw.length === 0 || !(rate > 0)) {
      return fail('bad-audio', '没有可分析的音频数据。')
    }
    if (!this.engine.ok) return fail('engine-missing', this.engine.reason)
    if (this.models.embedding === null) return fail('model-missing', this.status.message)

    // 1) 统一到 16k 单声道（静默错误的头号来源，必须显式做）。
    let samples = rate === EMBEDDING_SAMPLE_RATE ? raw : resample(raw, rate, EMBEDDING_SAMPLE_RATE)
    const fullDuration = samples.length / EMBEDDING_SAMPLE_RATE
    let truncated = false
    if (fullDuration > this.maxSeconds) {
      samples = samples.subarray(0, Math.round(this.maxSeconds * EMBEDDING_SAMPLE_RATE))
      truncated = true
    }

    // 2) 切分语音。
    const segments = segmentByEnergy(samples, EMBEDDING_SAMPLE_RATE)
    if (segments.length === 0) {
      return {
        ...ok(),
        sampleRate: EMBEDDING_SAMPLE_RATE,
        duration: fullDuration,
        analyzedSeconds: samples.length / EMBEDDING_SAMPLE_RATE,
        truncated,
        turns: [],
        speakers: [],
        unknownTurns: 0,
        message: '这段音频里没有检测到语音（可能只有静音或噪声）。',
        elapsedMs: Date.now() - started,
      }
    }

    // 3) 逐段提取声纹。提取失败的段落保留时间信息但不参与身份判定。
    let extracted = 0
    for (const seg of segments) {
      const chunk = slice(samples, EMBEDDING_SAMPLE_RATE, seg.start, seg.end)
      seg.vector = this.embed(chunk)
      if (seg.vector !== null) extracted++
    }
    if (extracted === 0) {
      return fail('embed-failed', '语音已切分，但声纹向量提取失败（模型可能不匹配）。')
    }

    // 4) 先按声纹把相邻片段并成「说话轮次」。
    const runs = mergeRuns(segments)

    // 5) 会话内聚类：即使不认识任何人，也要能回答「有几个人」。
    const clustered = clusterTurns(
      runs
        .filter((r) => r.vector !== null)
        .map((r) => ({ start: r.start, end: r.end, duration: r.duration, vector: r.vector })),
    )

    // 6) 跨会话归因：交给声纹库判断「这是不是某个老熟人」。
    const remember = input?.remember !== false
    const library = this.store?.library ?? createLibrary(this.tune)
    const sessionId = typeof input?.sessionId === 'string' ? input.sessionId : 'default'
    const turns = []
    const summary = new Map()
    let unknownTurns = 0

    for (const turn of clustered) {
      const ranked = rank(library, turn.vector)
      const verdict = decide(library, turn.vector, ranked)
      let speakerId = null
      let speakerLabel = ''
      let isNew = false

      if (remember) {
        const weight = observationWeight(turn.duration, 1)
        const outcome = observe(library, turn.vector, weight, Date.now(), input?.label)
        speakerId = outcome.speaker.id
        isNew = outcome.created
        // 存疑（ambiguous）时不静默合并：observe 会为它开一个新档案，这里如实
        // 报告该轮次属于哪个档案，并把「最像谁、差多少」一并回传，让用户自己
        // 在设置页决定要不要合并。自动归并永远有上限，人工确认没有。
        speakerLabel = outcome.speaker.label
        if (!outcome.speaker.sessions.includes(sessionId)) outcome.speaker.sessions.push(sessionId)
        const entry = summary.get(speakerId) ?? {
          id: speakerId,
          label: speakerLabel,
          firstAt: turn.start,
          totalDuration: 0,
          turns: 0,
          isNew,
          bestScore: 0,
        }
        entry.totalDuration += turn.duration
        entry.turns += 1
        entry.isNew = entry.isNew || isNew
        entry.bestScore = Math.max(entry.bestScore, verdict.score)
        summary.set(speakerId, entry)
      } else {
        // 不记忆模式：只做会话内聚类，绝不落库。
        unknownTurns++
        speakerLabel = `说话人 ${turn.cluster + 1}`
      }

      turns.push({
        start: round3(turn.start),
        end: round3(turn.end),
        duration: round3(turn.duration),
        cluster: turn.cluster,
        speakerId,
        speakerLabel,
        score: round3(verdict.score),
        threshold: round3(verdict.threshold),
        decision: verdict.decision,
        // 存疑时把最像的那个档案也带上，供界面提供「就是 TA / 不是 TA」的操作。
        nearMiss:
          verdict.decision === 'ambiguous' && ranked[0] !== undefined
            ? { id: ranked[0].id, label: ranked[0].label, score: round3(ranked[0].score) }
            : null,
        isNew,
      })
    }

    if (remember && input?.persist !== false) this.store?.save?.()

    return {
      ...ok(),
      sampleRate: EMBEDDING_SAMPLE_RATE,
      duration: fullDuration,
      analyzedSeconds: samples.length / EMBEDDING_SAMPLE_RATE,
      truncated,
      turns,
      speakers: [...summary.values()]
        .sort((a, b) => a.firstAt - b.firstAt)
        .map((s) => ({
          id: s.id,
          label: s.label,
          firstAt: round3(s.firstAt),
          totalDuration: round3(s.totalDuration),
          turns: s.turns,
          isNew: s.isNew,
          bestScore: round3(s.bestScore),
        })),
      unknownTurns,
      message:
        turns.length === 0
          ? '没有识别到有效的说话轮次。'
          : `识别到 ${turns.length} 个说话轮次，涉及 ${summary.size || new Set(clustered.map((t) => t.cluster)).size} 个声音。`,
      elapsedMs: Date.now() - started,
    }
  }

  /**
   * 让用户确认「这其实是同一个人」，把两个档案合并。
   * 这是把判定权最终交还给人：自动归并永远有上限，人工确认没有。
   */
  merge(targetId, sourceId) {
    const merged = mergeSpeakers(this.store.library, targetId, sourceId)
    if (merged === null) return { ok: false, message: '合并失败：档案不存在或指向同一个档案。' }
    this.store.save()
    return { ok: true, message: `已合并到「${merged.label}」。`, speaker: merged.id }
  }

  /** 给档案改名。 */
  rename(id, label) {
    const speaker = this.store.library.speakers.get(id)
    if (!speaker) return { ok: false, message: '档案不存在。' }
    const clean = String(label ?? '').trim().slice(0, 60)
    if (clean.length === 0) return { ok: false, message: '名字不能为空。' }
    speaker.label = clean
    speaker.updatedAt = Date.now()
    this.store.save()
    return { ok: true, message: `已改名为「${clean}」。` }
  }

  /** 删除档案。 */
  forget(id) {
    const library = this.store.library
    if (!library.speakers.has(id)) return { ok: false, message: '档案不存在。' }
    library.speakers.delete(id)
    this.store.save()
    return { ok: true, message: '已删除该声音档案。' }
  }

  /** 再算一次所有档案的质心（导入后 / 手工调整后）。 */
  refresh() {
    for (const speaker of this.store.library.speakers.values()) refreshSpeaker(this.store.library, speaker)
    this.store.save()
    return { ok: true }
  }

  /** 释放原生句柄。 */
  dispose() {
    try {
      if (this.extractor !== null) {
        this.engine.api?.destroySpeakerEmbeddingExtractor?.(this.extractor)
      }
    } catch {
      /* 释放失败不该影响卸载流程 */
    }
    this.extractor = null
    try {
      if (this.vad !== null) this.engine.api?.destroyVoiceActivityDetector?.(this.vad)
    } catch {
      /* 同上 */
    }
    this.vad = null
  }
}

function ok() {
  return { ok: true, code: 'ok' }
}

function fail(code, message) {
  return { ok: false, code, message, turns: [], speakers: [], unknownTurns: 0 }
}

function round3(x) {
  return Number.isFinite(x) ? Math.round(x * 1000) / 1000 : 0
}
