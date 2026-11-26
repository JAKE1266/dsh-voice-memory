/**
 * dsh-voice-memory — 说话人分段与归因引擎。
 *
 * 输入一段音频（Float32 单声道 + 采样率），输出「谁在第几秒到第几秒说了话」。
 * 这里不含任何 I/O 与全局状态，全部依赖通过参数注入，因此可以用合成音频直接
 * 单测——原生模型只在真正跑推理的那两个回调里出现。
 *
 * ## 分段策略：能量 + VAD 双轨
 *
 * 纯能量切分在安静环境够用，但把键盘声、风扇声也切进来会让声纹提取到的向量
 * 变成「房间的声纹」而不是「人的声纹」。所以：
 *   - 先用**自适应噪声底**做能量门限（底噪随片段滚动估计，不写死阈值）；
 *   - 若平台提供 VAD（sherpa 的 Silero VAD），再用它复核，两者取交集。
 *
 * 自适应底噪是关键：不同麦克风的绝对电平能差 20dB，任何写死的幅度阈值都会在
 * 一半的机器上失效。
 *
 * ## 权重：不是所有片段都值得信任
 *
 * 每条观测带 `weight`，由时长与语音占比共同决定（见 observationWeight）。
 * 0.3 秒的「嗯」和 6 秒的完整句子在声纹判定里**必须**有不同话语权，否则一个
 * 语气词就足以把陌生人粘到某个老档案上。
 *
 * @module lib/diarize
 */

import { normalize } from './identity.js'

/** 帧长（毫秒）与帧移（毫秒）。25/10 是语音处理的标准配置。 */
const FRAME_MS = 25
const HOP_MS = 10

/** 最短语音片段（毫秒）。比这短的通常是咳嗽、键盘、门响。 */
const MIN_SEGMENT_MS = 350
/** 片段间小于此间隔则合并（毫秒）——同一句话里的自然停顿不该切成两个人。 */
const MERGE_GAP_MS = 320
/** 片段两端保留的余量（毫秒），避免把起音/收音削掉影响声纹。 */
const PAD_MS = 120

/** 单帧 RMS 能量（dBFS）。 */
function frameDb(samples, start, length) {
  let sum = 0
  const end = Math.min(samples.length, start + length)
  if (end <= start) return -120
  for (let i = start; i < end; i++) sum += samples[i] * samples[i]
  const rms = Math.sqrt(sum / (end - start))
  if (rms <= 1e-9) return -120
  return 20 * Math.log10(rms)
}

/**
 * 用自适应噪声底把音频切成语音片段。
 *
 * @param {Float32Array} samples 单声道 PCM，[-1, 1]。
 * @param {number} sampleRate
 * @param {{noiseMarginDb?: number, minSegmentMs?: number, mergeGapMs?: number}} options
 * @returns {Array<{start: number, end: number, duration: number, voiceRatio: number}>}
 *          时间是**秒**，相对音频开头。
 */
export function segmentByEnergy(samples, sampleRate, options = {}) {
  const margin = options.noiseMarginDb ?? 9
  const minMs = options.minSegmentMs ?? MIN_SEGMENT_MS
  const mergeMs = options.mergeGapMs ?? MERGE_GAP_MS
  if (!samples || samples.length === 0 || !(sampleRate > 0)) return []

  const frameLen = Math.max(1, Math.round((FRAME_MS / 1000) * sampleRate))
  const hopLen = Math.max(1, Math.round((HOP_MS / 1000) * sampleRate))
  const frameCount = Math.max(1, Math.floor((samples.length - frameLen) / hopLen) + 1)

  const db = new Float64Array(frameCount)
  for (let f = 0; f < frameCount; f++) db[f] = frameDb(samples, f * hopLen, frameLen)

  // 噪声底：取能量的低分位数。用 20% 分位而不是最小值，避免一个爆音把底噪
  // 抬上去；也不用均值，因为均值在有语音时会被语音本身拉高。
  const sorted = Array.from(db).sort((a, b) => a - b)
  const noise = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.2))] ?? -120
  const peak = sorted[sorted.length - 1] ?? -120
  // 整段都接近静音：没有语音，直接返回空。
  if (peak - noise < 6) return []
  const threshold = noise + margin

  const flags = new Uint8Array(frameCount)
  for (let f = 0; f < frameCount; f++) flags[f] = db[f] >= threshold ? 1 : 0

  // 形态学闭运算：填掉短于 mergeMs 的静音缝隙（说话人换气、塞音）。
  const gapFrames = Math.max(1, Math.round(mergeMs / HOP_MS))
  let run = 0
  for (let f = 0; f < frameCount; f++) {
    if (flags[f] === 0) {
      run++
    } else {
      if (run > 0 && run <= gapFrames) for (let k = f - run; k < f; k++) flags[k] = 1
      run = 0
    }
  }

  const segments = []
  let start = -1
  for (let f = 0; f <= frameCount; f++) {
    const active = f < frameCount && flags[f] === 1
    if (active && start < 0) start = f
    if (!active && start >= 0) {
      const voiced = countVoiced(flags, start, f)
      const padFrames = Math.max(0, Math.round(PAD_MS / HOP_MS))
      const s = Math.max(0, start - padFrames)
      const e = Math.min(frameCount, f + padFrames)
      const startSec = (s * hopLen) / sampleRate
      const endSec = Math.min(samples.length, (e - 1) * hopLen + frameLen) / sampleRate
      const duration = endSec - startSec
      if (duration * 1000 >= minMs) {
        segments.push({
          start: startSec,
          end: endSec,
          duration,
          voiceRatio: f > start ? voiced / (f - start) : 1,
        })
      }
      start = -1
    }
  }
  return segments
}

function countVoiced(flags, from, to) {
  let n = 0
  for (let i = from; i < to; i++) if (flags[i] === 1) n++
  return n
}

/**
 * 观测权重：这一段音频该在声纹库里占多少话语权。
 *
 * 设计依据：声纹向量的可信度近似随时长对数增长，2 秒左右接近饱和；同时被静音
 * 稀释的片段要打折（voiceRatio）。上限压在 4，避免一段超长录音把库的质心锁死。
 *
 * @param {number} duration 秒
 * @param {number} voiceRatio 0..1
 */
export function observationWeight(duration, voiceRatio = 1) {
  const d = Math.max(0, duration)
  const base = Math.log1p(d) / Math.log1p(2) // 2 秒 → 1.0
  const quality = 0.4 + 0.6 * Math.min(1, Math.max(0, voiceRatio))
  return Math.max(0.05, Math.min(4, base * quality))
}

/**
 * 取出 [start, end) 的 PCM 切片（秒）。
 */
export function slice(samples, sampleRate, start, end) {
  const a = Math.max(0, Math.floor(start * sampleRate))
  const b = Math.min(samples.length, Math.ceil(end * sampleRate))
  if (b <= a) return new Float32Array(0)
  return samples.subarray(a, b)
}

/**
 * 线性重采样到目标采样率。
 *
 * 声纹模型固定吃 16k；用户的录音可能是 44.1k/48k。直接把 44.1k 喂给 16k 模型
 * 不会报错，只会**安静地给出错误的向量**，是最难查的一类 bug——所以这里显式做。
 */
export function resample(samples, fromRate, toRate) {
  if (!(fromRate > 0) || !(toRate > 0) || samples.length === 0) return new Float32Array(0)
  if (fromRate === toRate) return samples
  const ratio = toRate / fromRate
  const outLength = Math.max(1, Math.floor(samples.length * ratio))
  const out = new Float32Array(outLength)
  for (let i = 0; i < outLength; i++) {
    const src = i / ratio
    const i0 = Math.floor(src)
    const i1 = Math.min(samples.length - 1, i0 + 1)
    const t = src - i0
    out[i] = samples[i0] * (1 - t) + samples[i1] * t
  }
  return out
}

/**
 * 合并相邻且声纹足够接近的片段，得到最终的「说话轮次」。
 *
 * 这是把「一堆孤立片段」变成「一个对话」的地方，也是本插件相对通用语音工具的
 * 差异所在：我们不只回答「有几个人」，还回答**「谁在什么时候、以何种顺序说话，
 * 并且这些声音和历史上哪些声音是同一个人」**。
 *
 * @param {Array<{start:number,end:number,duration:number,voiceRatio:number,vector?:Float32Array}>} segments
 * @param {{joinThreshold?: number}} options
 * @returns {Array<{start:number,end:number,duration:number,segments:number[],vector:Float32Array|null}>}
 */
export function mergeRuns(segments, options = {}) {
  const join = options.joinThreshold ?? 0.75
  const usable = segments.filter((s) => s && s.end > s.start)
  const runs = []
  for (const seg of usable) {
    const last = runs[runs.length - 1]
    const contiguous = last !== undefined && seg.start - last.end <= 0.45
    const sameVoice =
      contiguous &&
      last.vector !== null &&
      seg.vector !== undefined &&
      seg.vector !== null &&
      cosineOf(last.vector, seg.vector) >= join
    if (sameVoice) {
      last.end = seg.end
      last.duration += seg.duration
      last.segments.push(seg)
      // 用能量加权重算轮次向量，短片段不会主导。
      last.vector = blendVectors(last.segments)
    } else {
      runs.push({
        start: seg.start,
        end: seg.end,
        duration: seg.duration,
        segments: [seg],
        vector: seg.vector ? Float64Array.from(seg.vector) : null,
      })
    }
  }
  return runs
}

function blendVectors(segments) {
  const ok = segments.filter((s) => s.vector && s.vector.length > 0)
  if (ok.length === 0) return null
  const dim = ok[0].vector.length
  const sum = new Float64Array(dim)
  let total = 0
  for (const s of ok) {
    const w = Math.max(0.05, s.duration)
    for (let i = 0; i < dim; i++) sum[i] += s.vector[i] * w
    total += w
  }
  if (total === 0) return null
  for (let i = 0; i < dim; i++) sum[i] /= total
  return normalize(sum)
}

function cosineOf(a, b) {
  if (!a || !b || a.length !== b.length || a.length === 0) return 0
  let dot = 0
  let na = 0
  let nb = 0
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i]
    na += a[i] * a[i]
    nb += b[i] * b[i]
  }
  if (na === 0 || nb === 0) return 0
  const v = dot / (Math.sqrt(na) * Math.sqrt(nb))
  return Number.isFinite(v) ? v : 0
}

/**
 * 在线归并（无监督）：把一轮的向量归到最多 `maxSpeakers` 个簇里。
 *
 * 用于**单次会话内部**的「有几个人」——此时还没有跨会话声纹库可用（或者用户
 * 关掉了记忆）。用增量式：新向量和已有簇心够像就并入，否则开新簇。
 *
 * @param {Array<{vector: Float64Array, duration: number, start: number, end: number}>} turns
 * @param {{threshold?: number, maxSpeakers?: number}} options
 * @returns {Array<{cluster: number, vector: Float64Array, duration: number, start: number, end: number}>}
 */
export function clusterTurns(turns, options = {}) {
  const threshold = options.threshold ?? 0.68
  const maxSpeakers = options.maxSpeakers ?? 8
  const clusters = []
  const out = []
  for (const turn of turns) {
    if (!turn.vector || turn.vector.length === 0) {
      out.push({ ...turn, cluster: -1 })
      continue
    }
    let best = -1
    let bestScore = -1
    for (let i = 0; i < clusters.length; i++) {
      const score = cosineOf(turn.vector, clusters[i].vector)
      if (score > bestScore) {
        bestScore = score
        best = i
      }
    }
    if (best >= 0 && bestScore >= threshold) {
      const c = clusters[best]
      const w = Math.max(0.05, turn.duration)
      const dim = c.vector.length
      const sum = new Float64Array(dim)
      for (let i = 0; i < dim; i++) sum[i] = c.vector[i] * c.weight + turn.vector[i] * w
      for (let i = 0; i < dim; i++) sum[i] /= c.weight + w
      c.vector = normalize(sum)
      c.weight += w
      out.push({ ...turn, cluster: best })
    } else if (clusters.length < maxSpeakers) {
      clusters.push({ vector: Float64Array.from(turn.vector), weight: Math.max(0.05, turn.duration) })
      out.push({ ...turn, cluster: clusters.length - 1 })
    } else {
      // 簇满了：宁可归到最像的那个，也不静默丢弃这一轮。
      out.push({ ...turn, cluster: best >= 0 ? best : 0 })
    }
  }
  return out
}

/** 把秒格式化成 `m:ss.s`，给时间轴用。 */
export function formatTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00.0'
  const m = Math.floor(seconds / 60)
  const s = seconds - m * 60
  return `${m}:${s < 10 ? '0' : ''}${s.toFixed(1)}`
}
