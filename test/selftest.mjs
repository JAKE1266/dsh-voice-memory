/**
 * dsh-voice-memory — 离线自测。
 *
 * 全部用合成数据，不下载任何模型、不读任何真实音频，因此可以在 CI、在断网的
 * 机器上、在任何平台跑。这正是把算法层做成纯函数的目的。
 *
 * 运行：node test/selftest.mjs
 */

import assert from 'node:assert/strict'
import {
  cosine,
  normalize,
  centroidOf,
  effectiveThreshold,
  createLibrary,
  observe,
  rank,
  decide,
  mergeSpeakers,
  serializeLibrary,
  deserializeLibrary,
  refreshSpeaker,
} from '../lib/identity.js'
import {
  segmentByEnergy,
  observationWeight,
  resample,
  mergeRuns,
  clusterTurns,
  formatTime,
  slice,
} from '../lib/diarize.js'
import { decodeWav, encodeWav16 } from '../lib/wav.js'
import { sherpaPackageName, hostSherpaRoots } from '../lib/sherpa.js'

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

function section(title) {
  process.stdout.write(`\n${title}\n`)
}

/** 造一个确定性的单位向量：种子相同 → 向量相同。 */
function vec(seed, dim = 192) {
  let s = seed >>> 0
  const out = new Float64Array(dim)
  for (let i = 0; i < dim; i++) {
    s = (s * 1664525 + 1013904223) >>> 0
    out[i] = (s / 4294967296) * 2 - 1
  }
  return normalize(out)
}

/** 在基准向量上叠加噪声，模拟同一人的不同录音。 */
function jitter(base, amount, seed) {
  let s = seed >>> 0
  const out = new Float64Array(base.length)
  for (let i = 0; i < base.length; i++) {
    s = (s * 1664525 + 1013904223) >>> 0
    const n = (s / 4294967296) * 2 - 1
    out[i] = base[i] + n * amount
  }
  return normalize(out)
}

// ── 合成语音：一段正弦 + 静音间隔 + 另一段 ────────────────────────────────
function synthSpeech(segments, sampleRate = 16000, totalSeconds = 6) {
  const samples = new Float32Array(Math.round(totalSeconds * sampleRate))
  for (const seg of segments) {
    const a = Math.round(seg.start * sampleRate)
    const b = Math.min(samples.length, Math.round(seg.end * sampleRate))
    for (let i = a; i < b; i++) {
      const t = (i - a) / sampleRate
      const freq = seg.freq ?? 180
      samples[i] = (seg.gain ?? 0.35) * Math.sin(2 * Math.PI * freq * t)
    }
  }
  return samples
}

section('identity —— 向量与质心')

test('cosine: 同向量为 1，正交为 0', () => {
  const a = vec(1)
  assert.ok(Math.abs(cosine(a, a) - 1) < 1e-9)
  const x = normalize(Float64Array.from([1, 0, 0, 0]))
  const y = normalize(Float64Array.from([0, 1, 0, 0]))
  assert.ok(Math.abs(cosine(x, y)) < 1e-12)
})

test('cosine: 零向量/长度不符/空值都返回 0，绝不 NaN', () => {
  assert.equal(cosine(new Float64Array(4), new Float64Array(4)), 0)
  assert.equal(cosine([1, 2], [1, 2, 3]), 0)
  assert.equal(cosine(null, [1]), 0)
  assert.equal(cosine([], []), 0)
  assert.ok(!Number.isNaN(cosine(new Float64Array(3), new Float64Array(3))))
})

test('normalize: 零向量不产生 NaN', () => {
  const z = normalize(new Float64Array(5))
  assert.equal(z.length, 5)
  assert.ok([...z].every((x) => x === 0))
})

test('centroidOf: 空输入返回 null 而不是崩', () => {
  assert.equal(centroidOf([]), null)
  assert.equal(centroidOf(null), null)
  assert.equal(centroidOf([{ vector: [], weight: 1 }]), null)
  assert.equal(centroidOf([{ vector: [1, 2], weight: 0 }]), null)
})

test('centroidOf: 加权质心偏向权重大的一侧', () => {
  const a = normalize(Float64Array.from([1, 0, 0, 0]))
  const b = normalize(Float64Array.from([0, 1, 0, 0]))
  const c = centroidOf([
    { vector: a, weight: 9 },
    { vector: b, weight: 1 },
  ])
  assert.ok(c !== null)
  assert.ok(cosine(c.centroid, a) > cosine(c.centroid, b), '质心应更靠近高权重样本')
})

test('centroidOf: 单一观测的 spread 为 0（尚无离散度可言）', () => {
  const c = centroidOf([{ vector: vec(3), weight: 2 }])
  assert.equal(c.spread, 0)
  assert.equal(c.weight, 2)
})

// ── 自适应阈值 ────────────────────────────────────────────────────────────
section('identity —— 自适应阈值')

test('effectiveThreshold: 新手（无观测）用最严的基线', () => {
  assert.equal(effectiveThreshold(0, 0, { base: 0.62 }), 0.62)
})

test('effectiveThreshold: 观测越多越宽容，但不低于硬下限', () => {
  const fresh = effectiveThreshold(0, 0, { base: 0.62, relax: 0.12, floor: 0.45 })
  const mature = effectiveThreshold(0, 100, { base: 0.62, relax: 0.12, floor: 0.45 })
  assert.ok(mature < fresh, '成熟档案应更宽容')
  assert.ok(mature >= 0.45, '无论如何不得低于硬下限')
})

test('effectiveThreshold: 内部离散度大 → 更宽容', () => {
  const tight = effectiveThreshold(0.001, 4, { base: 0.62 })
  const loose = effectiveThreshold(0.05, 4, { base: 0.62 })
  assert.ok(loose < tight, '录音条件忽好忽坏的档案应更宽容')
})

test('effectiveThreshold: 极端的 spread/weight 不产生越界值', () => {
  for (const spread of [-5, 0, 1e9]) {
    for (const weight of [-1, 0, 1e9]) {
      const t = effectiveThreshold(spread, weight, { base: 0.62, relax: 0.12, floor: 0.45 })
      assert.ok(t >= 0.45 && t <= 0.62, `越界: spread=${spread} weight=${weight} → ${t}`)
    }
  }
})

// ── 归并判定：本插件最核心的行为 ──────────────────────────────────────────
section('identity —— 归并判定（核心行为）')

test('同一个人的不同录音 → matched', () => {
  const lib = createLibrary()
  const base = vec(42)
  for (let i = 0; i < 5; i++) observe(lib, jitter(base, 0.05, i + 1), 2)
  const { verdict } = observe(lib, jitter(base, 0.05, 99), 2)
  assert.equal(verdict.decision, 'matched')
  assert.equal(lib.speakers.size, 1, '不应新建档案')
})

test('两个差异明显的声音 → 两个档案', () => {
  const lib = createLibrary()
  observe(lib, vec(1), 2)
  observe(lib, vec(2), 2)
  assert.equal(lib.speakers.size, 2)
})

test('陌生人不会被硬塞给最像的老档案（开放集）', () => {
  const lib = createLibrary()
  const known = vec(7)
  for (let i = 0; i < 6; i++) observe(lib, jitter(known, 0.02, i + 1), 3)
  const before = lib.speakers.size
  // 一个与已知声音几乎不相关的向量（不同种子）。
  observe(lib, vec(123456), 2)
  assert.equal(lib.speakers.size, before + 1, '陌生人必须开新档案')
})

test('临界相似（略低于阈值）判为 ambiguous 而不是强行合并', () => {
  const lib = createLibrary()
  const base = vec(5)
  // 单一观测 → 阈值最严（0.62），用一个中等噪声制造「像但不够像」。
  observe(lib, base, 1)
  const borderline = jitter(base, 0.9, 3)
  const r = rank(lib, borderline)
  const verdict = decide(lib, borderline, r)
  assert.ok(['ambiguous', 'new'].includes(verdict.decision), `应存疑或判新，实为 ${verdict.decision}`)
  assert.notEqual(verdict.decision, 'matched')
})

test('空库 → 必然 new，且不会抛异常', () => {
  const lib = createLibrary()
  const v = vec(9)
  const verdict = decide(lib, v, rank(lib, v))
  assert.equal(verdict.decision, 'new')
})

test('observe 返回 created 标志且归到同一档案', () => {
  const lib = createLibrary()
  const first = observe(lib, vec(11), 2)
  assert.equal(first.created, true)
  const second = observe(lib, jitter(vec(11), 0.01, 1), 2)
  assert.equal(second.created, false)
  assert.equal(second.speaker.id, first.speaker.id)
})

// ── 管理操作 ──────────────────────────────────────────────────────────────
section('identity —— 档案管理')

test('mergeSpeakers: 合并后向量池与元数据都归并', () => {
  const lib = createLibrary()
  const a = observe(lib, vec(21), 2).speaker
  const b = observe(lib, vec(22), 3).speaker
  a.sessions.push('s1')
  b.sessions.push('s2')
  b.notes = '备注'
  const merged = mergeSpeakers(lib, a.id, b.id)
  assert.ok(merged !== null)
  assert.equal(lib.speakers.size, 1)
  assert.equal(merged.observations.length, 2)
  assert.deepEqual(merged.sessions.sort(), ['s1', 's2'])
  assert.equal(merged.notes, '备注')
})

test('mergeSpeakers: 自合并/不存在的 id 返回 null', () => {
  const lib = createLibrary()
  const a = observe(lib, vec(31), 1).speaker
  assert.equal(mergeSpeakers(lib, a.id, a.id), null)
  assert.equal(mergeSpeakers(lib, a.id, 'nope'), null)
})

test('refreshSpeaker: 观测超出上限时保留最近的（声纹漂移）', () => {
  const lib = createLibrary({ maxObservations: 3 })
  const base = vec(41)
  for (let i = 0; i < 8; i++) observe(lib, jitter(base, 0.05, i + 1), 1)
  const spk = [...lib.speakers.values()][0]
  assert.equal(spk.observations.length, 3)
})

// ── 序列化往返 ────────────────────────────────────────────────────────────
section('identity —— 声纹库导出/导入')

test('serialize → deserialize 往返后判定结果一致', () => {
  const lib = createLibrary()
  const base = vec(51)
  for (let i = 0; i < 4; i++) observe(lib, jitter(base, 0.05, i + 1), 2)
  observe(lib, vec(52), 2)

  const json = JSON.parse(JSON.stringify(serializeLibrary(lib)))
  const back = deserializeLibrary(json)

  assert.equal(back.speakers.size, lib.speakers.size)
  const probe = jitter(base, 0.05, 777)
  const a = rank(lib, probe)
  const b = rank(back, probe)
  assert.equal(a[0].id, b[0].id)
  assert.ok(Math.abs(a[0].score - b[0].score) < 1e-5, '分数应几乎一致')
})

test('deserialize: 坏观测被跳过，不因一条烂数据丢掉整库', () => {
  const raw = {
    version: 1,
    seq: 2,
    speakers: [
      {
        id: 'spk-001',
        label: '张三',
        observations: [
          { weight: 1, vector: [0.1, 0.2, 0.3] },
          { weight: 1, vector: ['bad', null, 3] },
          { weight: 1, vector: [] },
          null,
        ],
      },
      { id: 12345 },
      null,
    ],
  }
  const lib = deserializeLibrary(raw)
  assert.equal(lib.speakers.size, 1)
  const spk = lib.speakers.get('spk-001')
  assert.equal(spk.observations.length, 1)
  assert.equal(spk.label, '张三')
})

test('deserialize: seq 会越过已有的最大 id，不会撞号', () => {
  const lib = deserializeLibrary({ seq: 1, speakers: [{ id: 'spk-009', observations: [] }] })
  const fresh = observe(lib, vec(61), 1).speaker
  assert.notEqual(fresh.id, 'spk-009')
  assert.equal(fresh.id, 'spk-010')
})

test('deserialize: 垃圾输入不崩', () => {
  for (const bad of [null, undefined, {}, { speakers: 'nope' }, { speakers: [{}] }]) {
    const lib = deserializeLibrary(bad)
    assert.equal(typeof lib.speakers.size, 'number')
  }
})

// ── 分段 ──────────────────────────────────────────────────────────────────
section('diarize —— 语音分段')

test('segmentByEnergy: 纯静音 → 无片段', () => {
  const silence = new Float32Array(16000 * 3)
  assert.equal(segmentByEnergy(silence, 16000).length, 0)
})

test('segmentByEnergy: 两段被静音隔开的语音 → 两个片段', () => {
  const samples = synthSpeech([
    { start: 1.0, end: 2.0, freq: 200 },
    { start: 4.0, end: 5.0, freq: 300 },
  ])
  const segs = segmentByEnergy(samples, 16000)
  assert.ok(segs.length >= 2, `应至少切出 2 段，实为 ${segs.length}`)
  assert.ok(segs[0].start > 0.7 && segs[0].start < 1.4, `首段起点异常: ${segs[0].start}`)
})

test('segmentByEnergy: 相邻语音被合并成一段（不因换气切断）', () => {
  const samples = synthSpeech([
    { start: 1.0, end: 2.0, freq: 200 },
    { start: 2.05, end: 3.0, freq: 200 },
  ])
  const segs = segmentByEnergy(samples, 16000)
  assert.equal(segs.length, 1, `0.05s 间隙应合并，实为 ${segs.length} 段`)
})

test('segmentByEnergy: 极短爆音被丢弃', () => {
  const samples = new Float32Array(16000 * 2)
  for (let i = 16000; i < 16000 + 800; i++) samples[i] = 0.5 // 50ms
  assert.equal(segmentByEnergy(samples, 16000).length, 0)
})

test('segmentByEnergy: 高底噪下仍能切出语音（自适应噪声底）', () => {
  const samples = synthSpeech([{ start: 1, end: 2.5, freq: 220, gain: 0.25 }])
  // 叠加一个不小的底噪：写死阈值在这里会完全失效。
  let s = 12345
  for (let i = 0; i < samples.length; i++) {
    s = (s * 1664525 + 1013904223) >>> 0
    samples[i] += ((s / 4294967296) * 2 - 1) * 0.02
  }
  const segs = segmentByEnergy(samples, 16000)
  assert.ok(segs.length >= 1, '自适应底噪应仍能切出语音')
})

test('segmentByEnergy: 非法输入返回空数组', () => {
  assert.deepEqual(segmentByEnergy(null, 16000), [])
  assert.deepEqual(segmentByEnergy(new Float32Array(10), 0), [])
  assert.deepEqual(segmentByEnergy(new Float32Array(0), 16000), [])
})

test('segmentByEnergy: 恒定音量的连续音不产生 NaN', () => {
  const samples = synthSpeech([{ start: 0, end: 3, freq: 200, gain: 0.4 }])
  for (const seg of segmentByEnergy(samples, 16000)) {
    assert.ok(Number.isFinite(seg.start) && Number.isFinite(seg.end))
    assert.ok(Number.isFinite(seg.voiceRatio))
  }
})

// ── 权重与重采样 ──────────────────────────────────────────────────────────
section('diarize —— 权重与重采样')

test('observationWeight: 长片段权重更高，但有上限', () => {
  const short = observationWeight(0.4, 1)
  const mid = observationWeight(2, 1)
  const long = observationWeight(60, 1)
  assert.ok(short < mid, '2 秒应比 0.4 秒重')
  assert.ok(mid <= long)
  assert.ok(long <= 4, '权重上限为 4')
  assert.ok(short > 0)
})

test('observationWeight: 静音占比高则打折', () => {
  assert.ok(observationWeight(3, 0.2) < observationWeight(3, 1))
})

test('observationWeight: 零/负时长不产生 0 或负权重', () => {
  assert.ok(observationWeight(0, 1) > 0)
  assert.ok(observationWeight(-5, 1) > 0)
  assert.ok(Number.isFinite(observationWeight(0, 0)))
})

test('resample: 44.1k → 16k 长度与内容正确', () => {
  const src = new Float32Array(44100)
  for (let i = 0; i < src.length; i++) src[i] = Math.sin((2 * Math.PI * 440 * i) / 44100)
  const out = resample(src, 44100, 16000)
  assert.ok(Math.abs(out.length - 16000) <= 1, `长度应约 16000，实为 ${out.length}`)
  assert.ok(Math.abs(out[100] - src[Math.round(100 * (44100 / 16000))]) < 0.02)
})

test('resample: 同采样率原样返回；非法输入返回空', () => {
  const src = new Float32Array([1, 2, 3])
  assert.equal(resample(src, 16000, 16000), src)
  assert.equal(resample(src, 0, 16000).length, 0)
  assert.equal(resample(new Float32Array(0), 16000, 8000).length, 0)
})

// ── 轮次归并与在线聚类 ────────────────────────────────────────────────────
section('diarize —— 说话轮次')

test('mergeRuns: 相邻且同声纹 → 合成一轮', () => {
  const v = vec(71)
  const runs = mergeRuns([
    { start: 0, end: 1, duration: 1, voiceRatio: 1, vector: v },
    { start: 1.1, end: 2, duration: 0.9, voiceRatio: 1, vector: jitter(v, 0.01, 1) },
  ])
  assert.equal(runs.length, 1)
  assert.ok(Math.abs(runs[0].end - 2) < 1e-9)
  assert.equal(runs[0].segments.length, 2)
})

test('mergeRuns: 不同声纹 → 保持两轮（这就是"换人"）', () => {
  const runs = mergeRuns([
    { start: 0, end: 1, duration: 1, voiceRatio: 1, vector: vec(81) },
    { start: 1.1, end: 2, duration: 0.9, voiceRatio: 1, vector: vec(82) },
  ])
  assert.equal(runs.length, 2)
})

test('mergeRuns: 时间上不相邻则绝不合并（即便声纹相同）', () => {
  const v = vec(91)
  const runs = mergeRuns([
    { start: 0, end: 1, duration: 1, voiceRatio: 1, vector: v },
    { start: 30, end: 31, duration: 1, voiceRatio: 1, vector: v },
  ])
  assert.equal(runs.length, 2)
})

test('mergeRuns: 无向量的轮次不会互相合并（避免错误吸附）', () => {
  const runs = mergeRuns([
    { start: 0, end: 1, duration: 1, voiceRatio: 1, vector: null },
    { start: 1.05, end: 2, duration: 1, voiceRatio: 1, vector: null },
  ])
  assert.equal(runs.length, 2)
})

test('clusterTurns: 两个不同声纹 → 两个簇', () => {
  const out = clusterTurns([
    { start: 0, end: 1, duration: 1, vector: vec(101) },
    { start: 1, end: 2, duration: 1, vector: vec(102) },
  ])
  assert.equal(out[0].cluster, 0)
  assert.equal(out[1].cluster, 1)
})

test('clusterTurns: 同一个人的三段 → 同一个簇', () => {
  const base = vec(111)
  const out = clusterTurns([
    { start: 0, end: 1, duration: 1, vector: jitter(base, 0.02, 1) },
    { start: 1, end: 2, duration: 1, vector: jitter(base, 0.02, 2) },
    { start: 2, end: 3, duration: 1, vector: jitter(base, 0.02, 3) },
  ])
  assert.equal(new Set(out.map((t) => t.cluster)).size, 1)
})

test('clusterTurns: 簇满了仍不丢轮次（降级为最像的簇）', () => {
  const turns = Array.from({ length: 6 }, (_, i) => ({
    start: i,
    end: i + 1,
    duration: 1,
    vector: vec(200 + i * 1000),
  }))
  const out = clusterTurns(turns, { maxSpeakers: 2 })
  assert.equal(out.length, 6, '不得丢轮次')
  assert.ok(out.every((t) => t.cluster >= 0 && t.cluster < 2))
})

test('clusterTurns: 空向量轮次标 -1 且不崩', () => {
  const out = clusterTurns([{ start: 0, end: 1, duration: 1, vector: null }])
  assert.equal(out[0].cluster, -1)
})

test('slice: 越界被裁剪，不产生负数长度', () => {
  const s = new Float32Array(16000)
  assert.equal(slice(s, 16000, -5, 0.5).length, 8000)
  assert.equal(slice(s, 16000, 10, 20).length, 0)
  assert.equal(slice(s, 16000, 0.5, 999).length, 8000)
})

test('formatTime: 正常与异常输入', () => {
  assert.equal(formatTime(0), '0:00.0')
  assert.equal(formatTime(65.25), '1:05.3')
  assert.equal(formatTime(NaN), '0:00.0')
  assert.equal(formatTime(-1), '0:00.0')
})

// ── WAV ───────────────────────────────────────────────────────────────────
section('wav —— 解码与编码')

test('encodeWav16 → decodeWav 往返一致', () => {
  const src = new Float32Array(1600)
  for (let i = 0; i < src.length; i++) src[i] = Math.sin((2 * Math.PI * 300 * i) / 16000) * 0.8
  const bytes = encodeWav16(src, 16000)
  const back = decodeWav(bytes)
  assert.ok(back !== null)
  assert.equal(back.sampleRate, 16000)
  assert.equal(back.channels, 1)
  assert.equal(back.samples.length, src.length)
  for (let i = 0; i < src.length; i++) {
    assert.ok(Math.abs(back.samples[i] - src[i]) < 0.001, `样本 ${i} 不一致`)
  }
})

test('decodeWav: 非 WAV 字节返回 null 而不是抛异常', () => {
  assert.equal(decodeWav(new Uint8Array([1, 2, 3])), null)
  assert.equal(decodeWav(new Uint8Array(100)), null)
  assert.equal(decodeWav(new Uint8Array(0)), null)
})

test('decodeWav: 头部被截断的 WAV 返回 null', () => {
  const bytes = encodeWav16(new Float32Array(1000), 16000)
  assert.equal(decodeWav(bytes.subarray(0, 30)), null)
})

test('decodeWav: 声明的 data 长度超过实际字节时被裁剪', () => {
  const bytes = encodeWav16(new Float32Array(500), 16000)
  const view = new DataView(bytes.buffer)
  view.setUint32(40, 999999, true)
  const back = decodeWav(bytes)
  assert.ok(back !== null)
  assert.equal(back.samples.length, 500)
})

test('decodeWav: 立体声下混为单声道', () => {
  // 手工构造一个双声道 16bit WAV：左 0.5，右 -0.5 → 下混应约 0。
  const frames = 100
  const buffer = new ArrayBuffer(44 + frames * 4)
  const view = new DataView(buffer)
  const tag = (o, t) => {
    for (let i = 0; i < 4; i++) view.setUint8(o + i, t.charCodeAt(i))
  }
  tag(0, 'RIFF')
  view.setUint32(4, 36 + frames * 4, true)
  tag(8, 'WAVE')
  tag(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 2, true)
  view.setUint32(24, 16000, true)
  view.setUint32(28, 16000 * 4, true)
  view.setUint16(32, 4, true)
  view.setUint16(34, 16, true)
  tag(36, 'data')
  view.setUint32(40, frames * 4, true)
  for (let i = 0; i < frames; i++) {
    view.setInt16(44 + i * 4, 16384, true)
    view.setInt16(44 + i * 4 + 2, -16384, true)
  }
  const back = decodeWav(new Uint8Array(buffer))
  assert.ok(back !== null)
  assert.equal(back.channels, 2)
  assert.ok(Math.abs(back.samples[0]) < 0.001, '左右反相应抵消')
})

// ── sherpa 桥接（不需要模型，只验证发现逻辑） ────────────────────────────
section('sherpa —— 定位与降级')

test('sherpaPackageName: 已知平台返回包名，未知返回 null', () => {
  assert.equal(sherpaPackageName('win32', 'x64'), 'sherpa-onnx-win-x64')
  assert.equal(sherpaPackageName('darwin', 'arm64'), 'sherpa-onnx-darwin-arm64')
  assert.equal(sherpaPackageName('sunos', 'sparc'), null)
})

test('hostSherpaRoots: 至少返回一个候选且不含重复', () => {
  const roots = hostSherpaRoots()
  assert.ok(Array.isArray(roots) && roots.length > 0)
  assert.equal(new Set(roots).size, roots.length)
})

test('hostSherpaRoots: 覆盖多种宿主形态（回归：曾因只看 execPath 而失效）', () => {
  const roots = hostSherpaRoots()
  // 桌面端安装根必须被覆盖——这是本插件的主场景。
  const hasDesktop = roots.some((r) => /app\.asar\.unpacked[\\/]dsh[\\/]node_modules$/.test(r))
  assert.ok(hasDesktop, '必须包含 app.asar.unpacked 布局的候选')
  // macOS 的 .app 布局也要有一份，否则跨平台一上来就是瞎的。
  const hasMac = roots.some((r) => /Contents[\\/]Resources/.test(r))
  assert.ok(hasMac, '必须包含 macOS .app 布局的候选')
})

test('hostSherpaRoots: DSH_SHERPA_ROOT 逃生口排在最前', () => {
  const previous = process.env.DSH_SHERPA_ROOT
  process.env.DSH_SHERPA_ROOT = 'C:\\escape\\hatch'
  try {
    assert.equal(hostSherpaRoots()[0], 'C:\\escape\\hatch')
  } finally {
    if (previous === undefined) delete process.env.DSH_SHERPA_ROOT
    else process.env.DSH_SHERPA_ROOT = previous
  }
})

test('locate/load 的降级契约：找不到时返回结构化原因而不是抛异常', async () => {
  const { locateSherpa, loadSherpa } = await import('../lib/sherpa.js')
  assert.equal(locateSherpa(['C:\\definitely\\not\\here']), null)
  const r = loadSherpa({ roots: ['C:\\definitely\\not\\here'] })
  assert.equal(r.ok, false)
  assert.equal(r.api, null)
  assert.ok(typeof r.reason === 'string' && r.reason.length > 0)
  assert.ok(Array.isArray(r.attempts))
})

test('findModels: 空目录/不存在目录返回全 null 而不是抛异常', async () => {
  const { findModels } = await import('../lib/sherpa.js')
  const r = findModels(['C:\\definitely\\not\\here', '', null])
  assert.equal(r.dir, null)
  assert.equal(r.embedding, null)
  assert.equal(r.segmentation, null)
})

// ── 真实 sherpa：本机若有就做一次端到端 ──────────────────────────────────
section('sherpa —— 本机引擎可用性（有则验证）')

test('若本机有 DSH 自带引擎，则能加载并暴露预期 API', async () => {
  const { loadSherpa } = await import('../lib/sherpa.js')
  const r = loadSherpa()
  if (!r.ok) {
    process.stdout.write(`      （跳过：${r.reason}）\n`)
    return
  }
  assert.equal(typeof r.api.createSpeakerEmbeddingExtractor, 'function')
  assert.equal(typeof r.api.createOfflineSpeakerDiarization, 'function')
  assert.equal(typeof r.api.readWave, 'function')
  process.stdout.write(`      （已加载：${r.dir}，onnxruntime ${r.api.onnxruntimeVersion}）\n`)
})

// ── 结果 ──────────────────────────────────────────────────────────────────
process.stdout.write(`\n${'─'.repeat(58)}\n`)
process.stdout.write(`通过 ${passed} 项，失败 ${failed} 项\n`)
if (failed > 0) {
  process.stdout.write('\n失败详情：\n')
  for (const f of failures) {
    process.stdout.write(`\n✘ ${f.name}\n${f.error.stack}\n`)
  }
  process.exitCode = 1
} else {
  process.stdout.write('全部通过 ✅\n')
}
