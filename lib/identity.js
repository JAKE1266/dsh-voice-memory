/**
 * dsh-voice-memory — 纯算法层：声纹向量与说话人归并。
 *
 * 这一层刻意不 import 任何 node 内建、不碰 sherpa、不读文件：它只吃数组、
 * 只吐数组，因此可以在任何 runtime 里被单测直接跑。sherpa 只负责「把一段音频
 * 变成一条 192 维向量」，剩下的判断——两条向量算不算同一个人、新来的声音该
 * 归到哪个老档案、什么时候才算「换了个人」——全部在这里。
 *
 * 为什么要单独一层：声纹识别真正的难点不是模型，是**判定**。余弦相似度本身
 * 谁都会算，但一个可用的声纹库必须同时解决四件事：
 *
 *   1. 每个人的声纹不是一条向量，而是一族向量（音高、语速、麦克风、感冒都
 *      会让同一人漂移）。所以档案存的是**质心 + 离散度**，用马氏-ish 的距离
 *      判定，而不是拿新向量去和一条冷冰冰的均值比。
 *   2. 短音频不可信。0.4 秒的「嗯」和 8 秒的完整句子不该有同等投票权，所以
 *      每条观测带权重，质心是加权质心。
 *   3. 判定阈值必须随「这个人已知有多稳」自适应：刚认识的人容易误判，认识的
 *      观测越多越敢下结论（见 effectiveThreshold）。
 *   4. 得能说「都不是」。硬把陌生人塞给最像的老档案，是声纹系统最典型的
 *      失败方式——所以永远保留 OPEN_SET 这条路。
 *
 * @module lib/identity
 */

/** 余弦相似度。零向量（模型退化或静音）返回 0，绝不返回 NaN。 */
export function cosine(a, b) {
  if (!a || !b || a.length !== b.length || a.length === 0) return 0
  let dot = 0
  let na = 0
  let nb = 0
  for (let i = 0; i < a.length; i++) {
    const x = a[i]
    const y = b[i]
    dot += x * y
    na += x * x
    nb += y * y
  }
  if (na === 0 || nb === 0) return 0
  const value = dot / (Math.sqrt(na) * Math.sqrt(nb))
  return Number.isFinite(value) ? value : 0
}

/** L2 归一化；零向量原样返回（调用方靠 cosine 的 0 兜底）。 */
export function normalize(v) {
  let n = 0
  for (let i = 0; i < v.length; i++) n += v[i] * v[i]
  n = Math.sqrt(n)
  if (n === 0 || !Number.isFinite(n)) return Float64Array.from(v)
  const out = new Float64Array(v.length)
  for (let i = 0; i < v.length; i++) out[i] = v[i] / n
  return out
}

/**
 * 加权质心。观测按权重参与，权重天然表达「这段音频值多少信任」。
 *
 * 质心存在**未归一化**的原始尺度上，因为离散度（spread）必须和它同尺度才有
 * 意义；比较时再各自归一化（cosine 内部会做）。
 *
 * @param {Array<{vector: ArrayLike<number>, weight: number}>} observations
 * @returns {{centroid: Float64Array, spread: number, weight: number} | null}
 */
export function centroidOf(observations) {
  const usable = (observations ?? []).filter(
    (o) => o && o.vector && o.vector.length > 0 && Number.isFinite(o.weight) && o.weight > 0,
  )
  if (usable.length === 0) return null
  const dim = usable[0].vector.length
  const sum = new Float64Array(dim)
  let total = 0
  for (const o of usable) {
    if (o.vector.length !== dim) continue
    for (let i = 0; i < dim; i++) sum[i] += o.vector[i] * o.weight
    total += o.weight
  }
  if (total === 0) return null
  for (let i = 0; i < dim; i++) sum[i] /= total

  // 离散度：加权平均的 (1 - cosine)，即「这个人自己跟自己有多不像」。
  // 它直接决定判定的宽容度，所以必须由真实观测算出来，不能是常数。
  let spread = 0
  if (usable.length > 1) {
    const c = normalize(sum)
    for (const o of usable) {
      if (o.vector.length !== dim) continue
      spread += (1 - cosine(normalize(o.vector), c)) * o.weight
    }
    spread /= total
  }
  return { centroid: sum, spread, weight: total }
}

/**
 * 自适应判定阈值。
 *
 * 基线来自配置（默认 0.62，是 3D-Speaker/ECAPA 这类中文声纹模型的经验区间），
 * 然后做两件事：
 *   - 观测越多、这个人越稳，允许放宽（最多往下走 `relax`）——认识久了不该还
 *     像刚见面那样苛刻，否则同一个人换了个麦克风就被拒之门外；
 *   - 这个人内部本来就散（spread 大，说明录音条件忽好忽坏），同样放宽。
 *
 * 但**绝不放宽到基线以下超过 relax**，也永远有硬下限：宁可判成陌生人让用户手
 * 动合并，也不要把两个人悄悄糊成一个人——后者会污染档案且很难被发现。
 *
 * @param {number} spread 该档案的离散度。
 * @param {number} weight 该档案累计观测权重。
 * @param {{base?: number, relax?: number, floor?: number}} tune
 * @returns {number} 生效阈值。
 */
export function effectiveThreshold(spread = 0, weight = 0, tune = {}) {
  const base = tune.base ?? 0.62
  const relax = tune.relax ?? 0.12
  const floor = tune.floor ?? 0.45
  // 观测权重 4 个单位（约等于几秒干净语音）算「见够了」。
  const maturity = Math.min(1, Math.max(0, weight) / 4)
  const observed = Math.min(0.05, Math.max(0, spread)) / 0.05 // 0..1
  const drop = relax * (0.6 * maturity + 0.4 * observed)
  return Math.max(floor, base - drop)
}

/**
 * 建立一个空档案库。
 * @param {{base?: number, relax?: number, floor?: number, maxObservations?: number}} tune
 */
export function createLibrary(tune = {}) {
  return {
    tune: {
      base: tune.base ?? 0.62,
      relax: tune.relax ?? 0.12,
      floor: tune.floor ?? 0.45,
    },
    maxObservations: tune.maxObservations ?? 24,
    /** @type {Map<string, any>} */
    speakers: new Map(),
    seq: 0,
  }
}

/** 新建一个说话人档案（不落库）。 */
export function newSpeaker(library, label, at = Date.now()) {
  library.seq += 1
  return {
    id: `spk-${String(library.seq).padStart(3, '0')}`,
    label: label ?? `说话人 ${library.seq}`,
    createdAt: at,
    updatedAt: at,
    /** @type {Array<{vector: Float64Array, weight: number, at: number}>} */
    observations: [],
    centroid: null,
    spread: 0,
    weight: 0,
    sessions: [],
    notes: '',
    pinned: false,
  }
}

/** 重算档案的质心/离散度/权重。任何观测变动后都必须调用。 */
export function refreshSpeaker(library, speaker) {
  // 只保留最近 N 条观测：声纹会随设备/时间漂移，无限累积会让质心僵化，
  // 反而认不出「现在的他」。这是在线学习里典型的遗忘窗口。
  if (speaker.observations.length > library.maxObservations) {
    speaker.observations = speaker.observations.slice(-library.maxObservations)
  }
  const agg = centroidOf(speaker.observations)
  if (agg === null) {
    speaker.centroid = null
    speaker.spread = 0
    speaker.weight = 0
    return speaker
  }
  speaker.centroid = agg.centroid
  speaker.spread = agg.spread
  speaker.weight = agg.weight
  return speaker
}

/**
 * 给一个（已提取向量的）声音观测做归属判定。
 *
 * 返回的 `decision` 只有三种，且**互不重叠**：
 *   - `matched`   命中已有档案（score ≥ 该档案的自适应阈值）；
 *   - `new`       库里根本没有可比的档案，或这个人第一次出现；
 *   - `ambiguous` 最像的那个没够着阈值，但已经接近——这是「可能是老熟人，
 *                 但这次录音条件不好」的情形。调用方应当标注成新说话人并提示
 *                 用户确认是否合并，而不是擅自合并（见模块头的第 4 条）。
 *
 * @param {ReturnType<typeof createLibrary>} library
 * @param {ArrayLike<number>} vector
 * @param {Array<{id: string, score: number, threshold: number, label: string}>} ranked
 * @returns {{decision: 'matched'|'new'|'ambiguous', speaker?: any, score: number, threshold: number, runnerUp?: number}}
 */
export function decide(library, vector, ranked) {
  if (!vector || vector.length === 0 || ranked.length === 0) {
    return { decision: 'new', score: 0, threshold: library.tune.base }
  }
  const best = ranked[0]
  if (best.score >= best.threshold) {
    return {
      decision: 'matched',
      speaker: best.speaker,
      score: best.score,
      threshold: best.threshold,
      ...(ranked[1] ? { runnerUp: ranked[1].score } : {}),
    }
  }
  // 接近阈值（差距在 1/3 个 relax 带宽内）视为存疑。
  const margin = Math.max(0.02, (library.tune.base - library.tune.floor) / 3)
  if (best.score >= best.threshold - margin) {
    return { decision: 'ambiguous', score: best.score, threshold: best.threshold }
  }
  return { decision: 'new', score: best.score, threshold: best.threshold }
}

/**
 * 对一条向量给全库打分，从高到低。
 * @returns {Array<{id:string, label:string, score:number, threshold:number, speaker:any}>}
 */
export function rank(library, vector) {
  const out = []
  for (const speaker of library.speakers.values()) {
    if (!speaker.centroid) continue
    out.push({
      id: speaker.id,
      label: speaker.label,
      speaker,
      score: cosine(vector, speaker.centroid),
      threshold: effectiveThreshold(speaker.spread, speaker.weight, library.tune),
    })
  }
  out.sort((a, b) => b.score - a.score)
  return out
}

/**
 * 记住一次观测。`weight` 由音频时长与置信度决定（见 lib/diarize.js）。
 * @returns {{speaker: any, created: boolean}}
 */
export function observe(library, vector, weight, at = Date.now(), label) {
  const ranked = rank(library, vector)
  const verdict = decide(library, vector, ranked)
  let speaker
  let created = false
  if (verdict.decision === 'matched') {
    speaker = verdict.speaker
  } else {
    speaker = newSpeaker(library, label, at)
    library.speakers.set(speaker.id, speaker)
    created = true
  }
  speaker.observations.push({ vector: Float64Array.from(vector), weight, at })
  speaker.updatedAt = at
  refreshSpeaker(library, speaker)
  return { speaker, created, verdict }
}

/** 把两个档案合并（用户手工确认「这其实是同一个人」）。保留 target 的 id/label。 */
export function mergeSpeakers(library, targetId, sourceId) {
  const target = library.speakers.get(targetId)
  const source = library.speakers.get(sourceId)
  if (!target || !source || target === source) return null
  target.observations.push(...source.observations)
  target.updatedAt = Date.now()
  for (const s of source.sessions) if (!target.sessions.includes(s)) target.sessions.push(s)
  if (source.pinned) target.pinned = true
  if (source.notes) target.notes = [target.notes, source.notes].filter(Boolean).join('\n')
  refreshSpeaker(library, target)
  library.speakers.delete(sourceId)
  return target
}

/** 序列化（声纹库要能导出/导入，且必须是纯 JSON）。 */
export function serializeLibrary(library) {
  return {
    version: 1,
    tune: { ...library.tune },
    seq: library.seq,
    speakers: [...library.speakers.values()].map((s) => ({
      id: s.id,
      label: s.label,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
      spread: s.spread,
      weight: s.weight,
      sessions: s.sessions,
      notes: s.notes,
      pinned: s.pinned,
      observations: s.observations.map((o) => ({
        weight: o.weight,
        at: o.at,
        vector: Array.from(o.vector, (x) => Math.round(x * 1e6) / 1e6),
      })),
    })),
  }
}

/** 反序列化。任何一条坏观测被跳过，绝不因为一个坏档案丢掉整库。 */
export function deserializeLibrary(raw, tune = {}) {
  const library = createLibrary({ ...tune, ...(raw?.tune ?? {}) })
  library.seq = Number.isSafeInteger(raw?.seq) ? raw.seq : 0
  for (const s of raw?.speakers ?? []) {
    if (!s || typeof s.id !== 'string') continue
    const speaker = {
      id: s.id,
      label: typeof s.label === 'string' && s.label ? s.label : s.id,
      createdAt: s.createdAt ?? Date.now(),
      updatedAt: s.updatedAt ?? Date.now(),
      observations: [],
      centroid: null,
      spread: 0,
      weight: 0,
      sessions: Array.isArray(s.sessions) ? s.sessions.filter((x) => typeof x === 'string') : [],
      notes: typeof s.notes === 'string' ? s.notes : '',
      pinned: s.pinned === true,
    }
    for (const o of s.observations ?? []) {
      if (!o || !Array.isArray(o.vector) || o.vector.length === 0) continue
      if (!o.vector.every((x) => typeof x === 'number' && Number.isFinite(x))) continue
      speaker.observations.push({
        vector: Float64Array.from(o.vector),
        weight: Number.isFinite(o.weight) && o.weight > 0 ? o.weight : 1,
        at: o.at ?? Date.now(),
      })
    }
    refreshSpeaker(library, speaker)
    library.speakers.set(speaker.id, speaker)
    // seq 必须越过所有已存在的 id，否则新建档案会撞 id。
    const n = Number.parseInt(speaker.id.replace(/^spk-/, ''), 10)
    if (Number.isSafeInteger(n) && n > library.seq) library.seq = n
  }
  return library
}
