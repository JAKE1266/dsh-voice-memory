/**
 * dsh-voice-memory — 引擎层自测。
 *
 * 引擎是整个插件最需要被测的部分：它串起了「重采样 → 切分 → 声纹提取 → 会话内
 * 聚类 → 跨会话归因 → 落库」六步，其中任何一步静默出错，用户看到的都是「它好像
 * 没听懂」而不是一个报错。
 *
 * 真实声纹模型需要下载几十 MB，所以这里注入**假的 sherpa API**：假引擎不认人，
 * 但它把「音频内容 → 向量」的映射做得完全确定（同样的合成音频 → 同样的向量），
 * 于是引擎的编排逻辑、降级路径、持久化行为全部可测。
 *
 * 运行：node test/engine.test.mjs
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, existsSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { VoiceEngine, SAMPLE_RATE } from '../lib/engine.js'
import { VoiceMemoryStore } from '../lib/store.js'
import { normalize, createLibrary, observe } from '../lib/identity.js'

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

// ── 伪造的 sherpa ─────────────────────────────────────────────────────────
/**
 * 确定性的假提取器：向量的前若干维直接由音频的「音色特征」决定。
 *
 * 关键点：它必须对**同一段音频**稳定（同一人重复说话 → 同一向量），并且对
 * **不同基频**的音频给出足够不同的向量（不同人 → 不同向量）。这样才测得出
 * 「同一个人被认出来」和「换人被识别」这两条核心行为。
 *
 * 做法：把音频的加窗频谱统计（前 8 个频带的能量比）当作向量，再补零到 192 维。
 * 这是真的在「听」音频，不是按调用次序编号——后者会让测试永远通过却没有意义。
 */
function fakeExtractorApi() {
  const state = { created: 0, destroyed: 0, streams: 0, streamsDestroyed: 0 }
  const api = {
    onnxruntimeVersion: 'fake',
    createSpeakerEmbeddingExtractor() {
      state.created++
      return { __extractor: true }
    },
    destroySpeakerEmbeddingExtractor() {
      state.destroyed++
    },
    speakerEmbeddingExtractorDim() {
      return 192
    },
    createOfflineStream() {
      state.streams++
      return { samples: null, rate: 0 }
    },
    destroyOfflineStream() {
      state.streamsDestroyed++
    },
    acceptWaveformOffline(stream, rate, samples) {
      stream.samples = samples
      stream.rate = rate
    },
    speakerEmbeddingExtractorIsReady(extractor, stream) {
      return stream.samples !== null && stream.samples.length > 0
    },
    speakerEmbeddingExtractorComputeEmbedding(extractor, stream) {
      return spectrumVector(stream.samples)
    },
    createOfflineRecognizer() {
      return {}
    },
  }
  return { api, state }
}

/**
 * 用**真正的**滤波器组能量算出一条稳定、且能区分不同音色的向量。
 *
 * 第一版这里写错了，值得记下来：我用「每隔 bands 个点取一个样本算能量」当作
 * 频带特征，结果所有频率的声音都得到同一条向量（cos 恒等于 1），于是「换人」
 * 永远测不出来。原因很简单——抽取（decimation）不是滤波，它对频率毫无选择性。
 * 正确的做法是让每个频带真的只对一段频率敏感，所以这里改成一组二阶谐振器
 * （双二阶带通），每个频带的输出平方和就是该频带的能量。
 */
function spectrumVector(samples) {
  const bands = 8
  const out = new Float64Array(192)
  const n = samples.length
  if (n === 0) return out
  const sr = SAMPLE_RATE
  // 8 个频带覆盖 80Hz–2kHz，这是人声基频与前几个共振峰所在的范围。
  const centers = []
  for (let b = 0; b < bands; b++) centers.push(80 * Math.pow(2000 / 80, b / (bands - 1)))
  for (let b = 0; b < bands; b++) {
    const f = centers[b] / sr
    // 归一化带通双二阶（RBJ cookbook），Q 取 4 让频带够窄、足以区分。
    const w0 = 2 * Math.PI * f
    const alpha = Math.sin(w0) / (2 * 4)
    const b0 = alpha
    const b1 = 0
    const b2 = -alpha
    const a0 = 1 + alpha
    const a1 = -2 * Math.cos(w0)
    const a2 = 1 - alpha
    let x1 = 0
    let x2 = 0
    let y1 = 0
    let y2 = 0
    let energy = 0
    for (let i = 0; i < n; i++) {
      const x0 = samples[i]
      const y0 = (b0 / a0) * x0 + (b1 / a0) * x1 + (b2 / a0) * x2 - (a1 / a0) * y1 - (a2 / a0) * y2
      x2 = x1
      x1 = x0
      y2 = y1
      y1 = y0
      energy += y0 * y0
    }
    out[b] = Math.sqrt(energy / n)
  }
  return normalize(out)
}

/** 合成一段「某人的声音」：基频 + 谐波，基频不同 = 不同人。 */
function voice(freq, seconds = 1.2, sampleRate = SAMPLE_RATE, gain = 0.4, phase = 0) {
  const n = Math.round(seconds * sampleRate)
  const out = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    const t = i / sampleRate
    out[i] =
      gain *
      (Math.sin(2 * Math.PI * freq * t + phase) +
        0.5 * Math.sin(2 * Math.PI * freq * 2 * t + phase) +
        0.25 * Math.sin(2 * Math.PI * freq * 3 * t + phase))
  }
  return out
}

/** 拼接多段语音，段间插入静音。 */
function conversation(parts, sampleRate = SAMPLE_RATE) {
  const chunks = []
  let gap = 0.6
  for (const part of parts) {
    chunks.push(new Float32Array(Math.round(gap * sampleRate)))
    chunks.push(voice(part.freq, part.seconds ?? 1.2, sampleRate, part.gain ?? 0.4))
    gap = part.gapAfter ?? 0.6
  }
  chunks.push(new Float32Array(Math.round(0.4 * sampleRate)))
  const total = chunks.reduce((a, c) => a + c.length, 0)
  const out = new Float32Array(total)
  let at = 0
  for (const c of chunks) {
    out.set(c, at)
    at += c.length
  }
  return out
}

/** 造一个带临时家目录的引擎。 */
function makeEngine(overrides = {}) {
  const home = mkdtempSync(join(tmpdir(), 'vm-test-'))
  const store = new VoiceMemoryStore({ home })
  const engine = new VoiceEngine({
    store,
    modelDirs: [home],
    logger: { warn() {} },
    ...overrides,
  })
  engine.engine = { ok: true, api: null, dir: '/fake', reason: '' }
  const fake = fakeExtractorApi()
  engine.engine.api = fake.api
  engine.models = { embedding: '/fake/speaker-embedding.onnx', segmentation: null, candidates: [home] }
  engine.status = { ready: true, code: 'ok', message: '就绪' }
  // 让 store 的 ready 判定也通过。
  return { engine, store, fake, home, cleanup: () => rmSync(home, { recursive: true, force: true }) }
}

// ── 引擎：降级路径 ────────────────────────────────────────────────────────
section('engine —— 降级路径（必须安静，绝不能炸）')

test('引擎缺失时 listen 返回结构化失败而不是抛异常', () => {
  const { engine, cleanup } = makeEngine()
  try {
    engine.engine = { ok: false, api: null, reason: '模拟：没装引擎' }
    const r = engine.listen({ samples: voice(150), sampleRate: SAMPLE_RATE })
    assert.equal(r.ok, false)
    assert.equal(r.code, 'engine-missing')
    assert.ok(r.message.includes('没装引擎'))
    assert.deepEqual(r.turns, [])
  } finally {
    cleanup()
  }
})

test('模型缺失时 listen 明确说是模型问题，而不是含糊失败', () => {
  const { engine, cleanup } = makeEngine()
  try {
    engine.models = { embedding: null, segmentation: null, candidates: ['/a', '/b'] }
    engine.status = { ready: false, code: 'model-missing', message: '未找到声纹模型' }
    const r = engine.listen({ samples: voice(150), sampleRate: SAMPLE_RATE })
    assert.equal(r.ok, false)
    assert.equal(r.code, 'model-missing')
  } finally {
    cleanup()
  }
})

test('空音频 / 非法采样率被拒绝且不崩', () => {
  const { engine, cleanup } = makeEngine()
  try {
    for (const bad of [
      { samples: new Float32Array(0), sampleRate: SAMPLE_RATE },
      { samples: null, sampleRate: SAMPLE_RATE },
      { samples: voice(150), sampleRate: 0 },
      { samples: voice(150), sampleRate: -1 },
      {},
      null,
    ]) {
      const r = engine.listen(bad)
      assert.equal(r.ok, false)
      assert.equal(r.code, 'bad-audio')
    }
  } finally {
    cleanup()
  }
})

test('纯静音 → ok 但零轮次，并给出可读说明', () => {
  const { engine, cleanup } = makeEngine()
  try {
    const r = engine.listen({ samples: new Float32Array(SAMPLE_RATE * 2), sampleRate: SAMPLE_RATE })
    assert.equal(r.ok, true)
    assert.equal(r.turns.length, 0)
    assert.ok(r.message.includes('没有检测到语音'))
  } finally {
    cleanup()
  }
})

// ── 引擎：核心行为 ────────────────────────────────────────────────────────
section('engine —— 听辨核心行为')

test('单人一段话 → 识别出一个说话人', () => {
  const { engine, cleanup } = makeEngine()
  try {
    const r = engine.listen({ samples: conversation([{ freq: 150 }]), sampleRate: SAMPLE_RATE })
    assert.equal(r.ok, true)
    assert.ok(r.turns.length >= 1, `应有轮次，实为 ${r.turns.length}`)
    assert.equal(r.speakers.length, 1, `应只有 1 个说话人，实为 ${r.speakers.length}`)
    assert.equal(r.turns[0].isNew, true, '第一次听到应标为新')
  } finally {
    cleanup()
  }
})

test('两个人先后说话 → 两个说话人（这就是"换人"）', () => {
  const { engine, cleanup } = makeEngine()
  try {
    const r = engine.listen({
      samples: conversation([{ freq: 110 }, { freq: 320 }]),
      sampleRate: SAMPLE_RATE,
    })
    assert.equal(r.ok, true)
    assert.equal(r.speakers.length, 2, `应识别出 2 人，实为 ${r.speakers.length}`)
  } finally {
    cleanup()
  }
})

test('跨会话记忆：同一人第二次说话被认出来（不再算新）', () => {
  const { engine, cleanup } = makeEngine()
  try {
    const a = conversation([{ freq: 165 }])
    const first = engine.listen({ samples: a, sampleRate: SAMPLE_RATE, sessionId: 's1' })
    assert.equal(first.speakers.length, 1)
    assert.equal(first.speakers[0].isNew, true)

    const second = engine.listen({ samples: a, sampleRate: SAMPLE_RATE, sessionId: 's2' })
    assert.equal(second.speakers.length, 1, '第二次不应新建档案')
    assert.equal(second.speakers[0].isNew, false, '应认出是老熟人')
    assert.equal(second.store?.speakers?.length ?? engine.store.speakers().length, 1)
  } finally {
    cleanup()
  }
})

test('remember=false 时不落库、不调用 store.save', () => {
  const { engine, store, cleanup } = makeEngine()
  try {
    let saves = 0
    const original = store.save.bind(store)
    store.save = () => {
      saves++
      return original()
    }
    const r = engine.listen({
      samples: conversation([{ freq: 180 }]),
      sampleRate: SAMPLE_RATE,
      remember: false,
    })
    assert.equal(r.ok, true)
    assert.equal(saves, 0, '不记忆模式绝不能写盘')
    assert.equal(store.speakers().length, 0)
    assert.ok(r.turns.every((t) => t.speakerId === null))
    assert.ok(r.unknownTurns > 0)
  } finally {
    cleanup()
  }
})

test('44.1k 输入被正确重采样（不重采样会静默给出错误向量）', () => {
  const { engine, cleanup } = makeEngine()
  try {
    // 用 44.1k 合成同样音色的声音，引擎应把它归一到 16k 后仍认得出。
    const high = conversation([{ freq: 150 }], 44100)
    const r = engine.listen({ samples: high, sampleRate: 44100 })
    assert.equal(r.ok, true)
    assert.equal(r.sampleRate, 16000, '结果应统一报 16k')
    assert.ok(r.turns.length >= 1, '44.1k 输入也应能识别')
  } finally {
    cleanup()
  }
})

test('超长音频被截断并如实标记 truncated（不静默丢弃）', () => {
  const { engine, cleanup } = makeEngine({ maxSeconds: 1 })
  try {
    const long = conversation([{ freq: 150, seconds: 4 }])
    const r = engine.listen({ samples: long, sampleRate: SAMPLE_RATE })
    assert.equal(r.ok, true)
    assert.equal(r.truncated, true, '必须如实报告被截断')
    assert.ok(r.analyzedSeconds <= 1.05, `分析时长应受限，实为 ${r.analyzedSeconds}`)
    assert.ok(r.duration > 3, '原始时长仍应如实回报')
  } finally {
    cleanup()
  }
})

test('轮次的时间轴单调不重叠', () => {
  const { engine, cleanup } = makeEngine()
  try {
    const r = engine.listen({
      samples: conversation([{ freq: 130 }, { freq: 260 }, { freq: 130 }]),
      sampleRate: SAMPLE_RATE,
    })
    assert.ok(r.turns.length >= 2)
    for (let i = 1; i < r.turns.length; i++) {
      assert.ok(r.turns[i].start >= r.turns[i - 1].start, '起点应单调')
      assert.ok(r.turns[i].end >= r.turns[i].start, '终点不应早于起点')
    }
  } finally {
    cleanup()
  }
})

test('每次 listen 都释放原生流（不泄漏原生句柄）', () => {
  const { engine, fake, cleanup } = makeEngine()
  try {
    engine.listen({ samples: conversation([{ freq: 150 }]), sampleRate: SAMPLE_RATE })
    assert.equal(fake.state.streams, fake.state.streamsDestroyed, '原生流必须成对释放')
  } finally {
    cleanup()
  }
})

test('声纹提取器只建一次（复用而非每次重建，避免内存泄漏）', () => {
  const { engine, fake, cleanup } = makeEngine()
  try {
    engine.listen({ samples: conversation([{ freq: 150 }]), sampleRate: SAMPLE_RATE })
    engine.listen({ samples: conversation([{ freq: 150 }]), sampleRate: SAMPLE_RATE })
    assert.equal(fake.state.created, 1, '提取器应被复用')
  } finally {
    cleanup()
  }
})

test('dispose 释放原生句柄且可重复调用', () => {
  const { engine, fake, cleanup } = makeEngine()
  try {
    engine.listen({ samples: conversation([{ freq: 150 }]), sampleRate: SAMPLE_RATE })
    engine.dispose()
    engine.dispose()
    assert.equal(fake.state.destroyed, 1, '只释放一次')
    assert.equal(engine.extractor, null)
  } finally {
    cleanup()
  }
})

test('提取全部失败时返回 embed-failed，而不是假装成功', () => {
  const { engine, fake, cleanup } = makeEngine()
  try {
    fake.api.speakerEmbeddingExtractorComputeEmbedding = () => new Float32Array(0)
    const r = engine.listen({ samples: conversation([{ freq: 150 }]), sampleRate: SAMPLE_RATE })
    assert.equal(r.ok, false)
    assert.equal(r.code, 'embed-failed')
  } finally {
    cleanup()
  }
})

// ── 档案管理 ──────────────────────────────────────────────────────────────
section('engine —— 档案管理')

test('rename 生效并落库；空名被拒', () => {
  const { engine, store, cleanup } = makeEngine()
  try {
    engine.listen({ samples: conversation([{ freq: 150 }]), sampleRate: SAMPLE_RATE })
    const id = store.speakers()[0].id
    assert.equal(engine.rename(id, '老板').ok, true)
    assert.equal(store.speakers()[0].label, '老板')
    assert.equal(engine.rename(id, '   ').ok, false)
    assert.equal(engine.rename('nope', 'x').ok, false)
  } finally {
    cleanup()
  }
})

test('forget 删除档案；重复删除返回失败而不是崩', () => {
  const { engine, store, cleanup } = makeEngine()
  try {
    engine.listen({ samples: conversation([{ freq: 150 }]), sampleRate: SAMPLE_RATE })
    const id = store.speakers()[0].id
    assert.equal(engine.forget(id).ok, true)
    assert.equal(store.speakers().length, 0)
    assert.equal(engine.forget(id).ok, false)
  } finally {
    cleanup()
  }
})

test('merge 把两个档案合成一个，并保留其一', () => {
  const { engine, store, cleanup } = makeEngine()
  try {
    engine.listen({ samples: conversation([{ freq: 120 }]), sampleRate: SAMPLE_RATE })
    engine.listen({ samples: conversation([{ freq: 300 }]), sampleRate: SAMPLE_RATE })
    const all = store.speakers()
    assert.equal(all.length, 2)
    const r = engine.merge(all[0].id, all[1].id)
    assert.equal(r.ok, true)
    assert.equal(store.speakers().length, 1)
    assert.equal(engine.merge(all[0].id, all[0].id).ok, false, '自合并应被拒')
  } finally {
    cleanup()
  }
})

// ── 持久化 ────────────────────────────────────────────────────────────────
section('store —— 持久化与容错')

test('声纹库落盘后能被新实例读回（重启不丢）', () => {
  const home = mkdtempSync(join(tmpdir(), 'vm-store-'))
  try {
    const s1 = new VoiceMemoryStore({ home })
    observe(s1.library, normalize(Float64Array.from([1, 2, 3, 4])), 2, Date.now(), '阿May')
    s1.save()

    const s2 = new VoiceMemoryStore({ home })
    assert.equal(s2.speakers().length, 1)
    assert.equal(s2.speakers()[0].label, '阿May')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('损坏的状态文件被隔离备份，插件照常启动（不丢用户的抢救机会）', () => {
  const home = mkdtempSync(join(tmpdir(), 'vm-corrupt-'))
  try {
    const file = join(home, 'voice-memory.json')
    writeFileSync(file, '{ this is not json', 'utf8')
    const store = new VoiceMemoryStore({ home })
    assert.equal(store.speakers().length, 0, '坏库应退回空库')
    assert.ok(store.lastError.length > 0, '必须记录原因')
    // 原文件应被改名保留，而不是被删除——用户的声纹数据可能是几个月积累的，
    // 一个解析不了的文件不值得直接丢掉。
    const kept = readdirSync(home).some((f) => f.startsWith('voice-memory.json.corrupt-'))
    assert.ok(kept, '坏文件应被备份保留')
    assert.ok(!existsSync(file), '原文件名应已被让出')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('没有状态文件时安静地从空库开始', () => {
  const home = mkdtempSync(join(tmpdir(), 'vm-empty-'))
  try {
    const store = new VoiceMemoryStore({ home })
    assert.equal(store.speakers().length, 0)
    assert.equal(store.lastError, '')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('DSH_HOME 环境变量被尊重，否则退回 ~/.dsh', async () => {
  const { resolveDshHome } = await import('../lib/store.js')
  assert.equal(resolveDshHome({ DSH_HOME: 'C:\\custom\\home' }), 'C:\\custom\\home')
  assert.ok(resolveDshHome({}).endsWith('.dsh'))
})

// ── 结果 ──────────────────────────────────────────────────────────────────
process.stdout.write(`\n${'─'.repeat(58)}\n`)
process.stdout.write(`通过 ${passed} 项，失败 ${failed} 项\n`)
if (failed > 0) {
  process.stdout.write('\n失败详情：\n')
  for (const f of failures) process.stdout.write(`\n✘ ${f.name}\n${f.error.stack}\n`)
  process.exitCode = 1
} else {
  process.stdout.write('全部通过 ✅\n')
}
