/**
 * dsh-voice-memory — 声音记忆 · 浏览器半。
 *
 * 由 dsh-client-modules 从 `/plugins/dsh-voice-memory/client.js` 加载，走
 * `window.__ModuleLoader__.load` 的懒加载 CJS 模块表（与官方 ui-* 包、以及
 * dsh-dream-skin 等第三方包完全同一套机制）。
 *
 * ## 界面做什么
 *
 * 在「设置」里加一栏「声音记忆」，交付三件事：
 *   1. **听一段**：浏览器直接录音（MediaRecorder）或拖入 WAV，交给宿主识别，
 *      当场用颜色标出「这句是谁说的」时间轴；
 *   2. **认人**：每个识别到的声音显示它跨会话累积的身份、置信度，以及
 *      「这其实是同一人」的合并入口；
 *   3. **声纹库**：改名、删除、导出/导入、清空，以及引擎为什么没就绪的真话。
 *
 * ## 为什么要这么小心地探测平台能力
 *
 * 宿主**不隔离** loader entry 工厂：任何一个工厂抛异常都会被聚合成
 * 「entries did not activate」，把整个 Web 壳带崩（dsh-dream-skin 的 issue #43
 * 就是这条blast radius）。所以这里所有平台种子都用 try 包裹、失败就退化成
 * 一个「隐形的哑模块」，而不是让 DSH 白屏。
 *
 * 另外 `locale` 是**有条件**声明的：ui-renderer 对声明了 locale 命名空间却
 * 没有对应 face 的 entry 会直接抛 SlotAssemblyError。所以只有在真的拿到
 * locale 服务时才带上这个字段——这条经验同样来自 dsh-theme-endfield。
 */

window.__ModuleLoader__.load({
  id: 'dsh-voice-memory',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    // ── 平台种子：任何一个失败都不能带崩外壳 ────────────────────────────
    const probe = { lastError: null }
    const seed = (id) => {
      try {
        return require(id)
      } catch (error) {
        probe.lastError = error
        return null
      }
    }

    const jsxRuntime = seed('react/jsx-runtime')
    const React = seed('react')

    if (jsxRuntime === null || React === null) {
      try {
        console.warn('[voice-memory] 宿主模块不可用，插件本会话停用：', probe.lastError && probe.lastError.message)
      } catch {}
      exports.name = 'dsh-voice-memory'
      exports.inject = []
      exports.apply = () => {}
      return module.exports
    }

    const { jsx, jsxs } = jsxRuntime
    const { useState, useEffect, useRef, useCallback, useMemo } = React

    const API = '/voice-memory/api'
    const NS = 'settings.voiceMemory'

    // ── 文案 ────────────────────────────────────────────────────────────
    const DICT = {
      zh: {
        nav: '声音记忆',
        title: '声音记忆',
        tagline: '听声辨人：记住每个声音，标注每句话是谁说的。',
        engineReady: '引擎就绪',
        engineNotReady: '引擎未就绪',
        devnote: '只在本机处理与保存，音频不会离开这台电脑。',
        record: '开始听',
        recording: '正在听…',
        stop: '停止',
        upload: '或者拖入 WAV 文件',
        dropHere: '把 WAV 松开即可',
        noMic: '拿不到麦克风权限，可以用下面的方式拖入 WAV 文件。',
        retry: '重试',
        play: '试听这一段',
        timeline: '说话时间轴',
        detected: '识别到 {n} 个说话轮次',
        noVoice: '这段音频里没有检测到语音。',
        who: '谁在说',
        confidence: '相似度 {v}',
        thresholdHint: '判定线 {v}',
        newVoice: '新声音',
        known: '已认识',
        maybe: '可能认识',
        maybeWho: '这听起来像「{name}」（相似度 {v}）',
        confirmMerge: '就是 TA',
        rejectMerge: '不是 TA',
        roster: '声纹档案（{n}）',
        rosterEmpty: '还没有任何声音档案。听一段之后就有人了。',
        rename: '改名',
        renamePrompt: '给这个声音起个名字',
        forget: '删除',
        forgetConfirm: '确定删除这个声音档案吗？无法撤销。',
        observations: '{n} 次',
        sessions: '{n} 个会话',
        exportLib: '导出声纹库',
        importLib: '导入声纹库',
        resetLib: '清空声纹库',
        resetConfirm: '确定清空全部声纹档案吗？无法撤销。',
        imported: '已导入。',
        memoryOn: '记住这些声音',
        memoryOff: '只听不记',
        memoryHint: '关闭后只做会话内区分（说话人 1/2），不会写入声纹库。',
        setupTitle: '还差一个声纹模型',
        setupBody:
          '识别引擎已经就绪（DSH 自带），但还需要一个声纹模型文件。把 sherpa-onnx 的说话人声纹模型（如 3D-Speaker / CAM++ 的 .onnx）放进下面任意一个目录，然后重启 DSH 即可。',
        setupDirs: '候选目录',
        setupSearched: '已查找',
        copy: '复制',
        copied: '已复制',
        error: '出错了',
        ok: '完成',
        seconds: '{n} 秒',
      },
      en: {
        nav: 'Voice Memory',
        title: 'Voice Memory',
        tagline: 'Tell voices apart: remember each one, label who said what.',
        engineReady: 'Engine ready',
        engineNotReady: 'Engine not ready',
        devnote: 'Everything is processed and stored on this machine. Audio never leaves it.',
        record: 'Start listening',
        recording: 'Listening…',
        stop: 'Stop',
        upload: 'or drop a WAV file',
        dropHere: 'Drop a WAV anywhere',
        noMic: 'Microphone unavailable — you can drop a WAV file instead.',
        retry: 'Retry',
        play: 'Play this turn',
        timeline: 'Speaker timeline',
        detected: '{n} speaking turns detected',
        noVoice: 'No speech detected in this audio.',
        who: 'Who spoke',
        confidence: 'similarity {v}',
        thresholdHint: 'threshold {v}',
        newVoice: 'New voice',
        known: 'Known',
        maybe: 'Possibly known',
        maybeWho: 'This sounds like "{name}" ({v})',
        confirmMerge: 'That is them',
        rejectMerge: 'Not them',
        roster: 'Voice profiles ({n})',
        rosterEmpty: 'No voice profiles yet. Listen to something to start.',
        rename: 'Rename',
        renamePrompt: 'Name this voice',
        forget: 'Delete',
        forgetConfirm: 'Delete this voice profile? This cannot be undone.',
        observations: '{n} samples',
        sessions: '{n} sessions',
        exportLib: 'Export library',
        importLib: 'Import library',
        resetLib: 'Reset library',
        resetConfirm: 'Erase every voice profile? This cannot be undone.',
        imported: 'Imported.',
        memoryOn: 'Remember these voices',
        memoryOff: 'Listen only',
        memoryHint: 'When off, voices are only separated within a session and never saved.',
        setupTitle: 'One voiceprint model needed',
        setupBody:
          'The recognition engine is ready (bundled with DSH), but a speaker-embedding model file is still required. Drop a sherpa-onnx speaker model (e.g. 3D-Speaker / CAM++ .onnx) into any of the directories below, then restart DSH.',
        setupDirs: 'Candidate directories',
        setupSearched: 'Searched',
        copy: 'Copy',
        copied: 'Copied',
        error: 'Something went wrong',
        ok: 'Done',
        seconds: '{n}s',
      },
    }

    function makeT(locale) {
      let lang = 'zh'
      try {
        const bound = locale?.bind?.(NS)
        if (typeof bound === 'function') {
          return (key, vars) => {
            const table = DICT[lang] ?? DICT.zh
            let text = table[key] ?? DICT.zh[key] ?? key
            for (const [k, v] of Object.entries(vars ?? {})) text = text.split(`{${k}}`).join(String(v))
            return text
          }
        }
        const current = locale?.current?.()
        if (typeof current === 'string' && current.startsWith('en')) lang = 'en'
      } catch {
        /* 语言探测失败就用中文，不影响功能 */
      }
      return (key, vars) => {
        const table = DICT[lang] ?? DICT.zh
        let text = table[key] ?? DICT.zh[key] ?? key
        for (const [k, v] of Object.entries(vars ?? {})) text = text.split(`{${k}}`).join(String(v))
        return text
      }
    }

    // ── 与宿主通信 ──────────────────────────────────────────────────────
    async function api(action, payload = {}) {
      const response = await fetch(action === 'status' ? `${API}/status` : `${API}/status`, {
        method: action === 'status' ? 'GET' : 'POST',
        headers: action === 'status' ? undefined : { 'content-type': 'application/json' },
        body: action === 'status' ? undefined : JSON.stringify({ method: action, ...payload }),
        credentials: 'same-origin',
      })
      let data = null
      try {
        data = await response.json()
      } catch {
        throw new Error(`宿主返回了无法解析的响应（HTTP ${response.status}）`)
      }
      if (!response.ok && data && data.ok !== true) return data
      return data
    }

    // ── 录音 → 16k 单声道 WAV ───────────────────────────────────────────
    /**
     * 把任意采样率的 Float32 重采样到 16k 并编码成 WAV。
     *
     * 浏览器拿到的 AudioBuffer 通常是 44.1k/48k，而声纹模型固定吃 16k。
     * **必须**在这里（或宿主里）转掉——直接喂 48k 不会报错，只会安静地给出
     * 错误的声纹向量。宿主侧也有一次兜底重采样，这里是第一道。
     */
    function encodeWav16k(channels, sampleRate) {
      const target = 16000
      const frames = channels[0].length
      const outLength = Math.max(1, Math.floor((frames * target) / sampleRate))
      const out = new Float32Array(outLength)
      const ratio = sampleRate / target
      const channelCount = channels.length
      for (let i = 0; i < outLength; i++) {
        const src = i * ratio
        const i0 = Math.floor(src)
        const i1 = Math.min(frames - 1, i0 + 1)
        const t = src - i0
        let acc = 0
        for (let c = 0; c < channelCount; c++) {
          const data = channels[c]
          acc += data[i0] * (1 - t) + data[i1] * t
        }
        out[i] = acc / channelCount
      }
      const buffer = new ArrayBuffer(44 + outLength * 2)
      const view = new DataView(buffer)
      const tag = (o, s) => {
        for (let i = 0; i < s.length; i++) view.setUint8(o + i, s.charCodeAt(i))
      }
      tag(0, 'RIFF')
      view.setUint32(4, 36 + outLength * 2, true)
      tag(8, 'WAVE')
      tag(12, 'fmt ')
      view.setUint32(16, 16, true)
      view.setUint16(20, 1, true)
      view.setUint16(22, 1, true)
      view.setUint32(24, target, true)
      view.setUint32(28, target * 2, true)
      view.setUint16(32, 2, true)
      view.setUint16(34, 16, true)
      tag(36, 'data')
      view.setUint32(40, outLength * 2, true)
      for (let i = 0; i < outLength; i++) {
        const s = Math.max(-1, Math.min(1, out[i]))
        view.setInt16(44 + i * 2, s < 0 ? s * 32768 : s * 32767, true)
      }
      return new Uint8Array(buffer)
    }

    function toBase64(bytes) {
      let binary = ''
      const chunk = 0x8000
      for (let i = 0; i < bytes.length; i += chunk) {
        binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk))
      }
      return btoa(binary)
    }

    /** 把 WAV 字节直接解成 Float32 + 采样率（拖入的文件走这条）。 */
    async function decodeWavBytes(bytes) {
      const ctx = new (window.AudioContext || window.webkitAudioContext)()
      try {
        const buffer = await ctx.decodeAudioData(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength))
        const channels = []
        for (let c = 0; c < buffer.numberOfChannels; c++) channels.push(buffer.getChannelData(c))
        return { channels, sampleRate: buffer.sampleRate }
      } finally {
        ctx.close?.()
      }
    }

    // ── 样式 ────────────────────────────────────────────────────────────
    const CSS = `
.vm-root { display:flex; flex-direction:column; gap:18px; max-width:920px; }
.vm-head { display:flex; flex-direction:column; gap:6px; }
.vm-title { font-size:17px; font-weight:600; color:var(--dsh-text-primary,#e8eaed); }
.vm-tagline { font-size:12.5px; color:var(--dsh-text-secondary,#9aa0a6); line-height:1.55; }
.vm-badge { display:inline-flex; align-items:center; gap:6px; font-size:11.5px; padding:2px 8px; border-radius:999px; border:1px solid var(--dsh-border,#33383f); }
.vm-badge.ok { color:#34d399; border-color:rgba(52,211,153,.4); background:rgba(52,211,153,.08); }
.vm-badge.bad { color:#fbbf24; border-color:rgba(251,191,36,.4); background:rgba(251,191,36,.08); }
.vm-card { border:1px solid var(--dsh-border,#33383f); border-radius:12px; padding:14px; display:flex; flex-direction:column; gap:12px; background:var(--dsh-surface,rgba(255,255,255,.02)); }
.vm-row { display:flex; align-items:center; gap:10px; flex-wrap:wrap; }
.vm-btn { font-size:12.5px; padding:6px 13px; border-radius:8px; border:1px solid var(--dsh-border,#33383f); background:var(--dsh-surface-2,rgba(255,255,255,.04)); color:var(--dsh-text-primary,#e8eaed); cursor:pointer; transition:.15s; }
.vm-btn:hover:not(:disabled) { border-color:var(--dsh-accent,#5b8def); background:rgba(91,141,239,.12); }
.vm-btn:disabled { opacity:.45; cursor:not-allowed; }
.vm-btn.primary { background:var(--dsh-accent,#5b8def); border-color:var(--dsh-accent,#5b8def); color:#fff; }
.vm-btn.primary:hover:not(:disabled) { filter:brightness(1.12); }
.vm-btn.danger:hover:not(:disabled) { border-color:#ef4444; background:rgba(239,68,68,.12); color:#fca5a5; }
.vm-rec { display:inline-flex; align-items:center; gap:8px; }
.vm-dot { width:8px; height:8px; border-radius:50%; background:#ef4444; animation:vm-pulse 1.1s ease-in-out infinite; }
@keyframes vm-pulse { 0%,100%{opacity:1;transform:scale(1)} 50%{opacity:.35;transform:scale(.75)} }
.vm-drop { border:1.5px dashed var(--dsh-border,#33383f); border-radius:12px; padding:22px; text-align:center; font-size:12.5px; color:var(--dsh-text-secondary,#9aa0a6); transition:.15s; }
.vm-drop.hot { border-color:var(--dsh-accent,#5b8def); background:rgba(91,141,239,.07); color:var(--dsh-text-primary,#e8eaed); }
.vm-track { display:flex; height:34px; border-radius:9px; overflow:hidden; border:1px solid var(--dsh-border,#33383f); background:var(--dsh-surface,rgba(255,255,255,.02)); }
.vm-seg { position:relative; min-width:2px; display:flex; align-items:center; justify-content:center; font-size:10.5px; color:#fff; overflow:hidden; white-space:nowrap; cursor:pointer; transition:filter .15s; }
.vm-seg:hover { filter:brightness(1.2); }
.vm-scale { display:flex; justify-content:space-between; font-size:10.5px; color:var(--dsh-text-tertiary,#6b7280); }
.vm-turn { display:flex; align-items:center; gap:10px; font-size:12.5px; padding:7px 2px; border-bottom:1px solid var(--dsh-border,#33383f); }
.vm-turn:last-child { border-bottom:none; }
.vm-chip { width:9px; height:9px; border-radius:3px; flex:none; }
.vm-time { font-variant-numeric:tabular-nums; color:var(--dsh-text-tertiary,#6b7280); font-size:11.5px; min-width:92px; }
.vm-name { font-weight:550; color:var(--dsh-text-primary,#e8eaed); }
.vm-meta { margin-left:auto; display:flex; align-items:center; gap:9px; font-size:11.5px; color:var(--dsh-text-secondary,#9aa0a6); }
.vm-tag { font-size:10.5px; padding:1px 7px; border-radius:999px; border:1px solid var(--dsh-border,#33383f); }
.vm-tag.new { color:#60a5fa; border-color:rgba(96,165,250,.4); }
.vm-tag.known { color:#34d399; border-color:rgba(52,211,153,.4); }
.vm-tag.maybe { color:#fbbf24; border-color:rgba(251,191,36,.45); }
.vm-list { display:flex; flex-direction:column; }
.vm-empty { font-size:12.5px; color:var(--dsh-text-secondary,#9aa0a6); padding:10px 0; }
.vm-err { font-size:12.5px; color:#fca5a5; background:rgba(239,68,68,.08); border:1px solid rgba(239,68,68,.3); border-radius:9px; padding:9px 11px; line-height:1.55; }
.vm-note { font-size:11.5px; color:var(--dsh-text-tertiary,#6b7280); line-height:1.6; }
.vm-code { font-family:ui-monospace,Menlo,Consolas,monospace; font-size:11.5px; background:rgba(127,127,127,.12); padding:6px 9px; border-radius:7px; display:flex; justify-content:space-between; gap:10px; align-items:center; word-break:break-all; }
.vm-switch { display:flex; align-items:center; gap:8px; font-size:12.5px; color:var(--dsh-text-primary,#e8eaed); cursor:pointer; user-select:none; }
.vm-switch input { accent-color:var(--dsh-accent,#5b8def); }
`

    const PALETTE = ['#5b8def', '#34d399', '#fbbf24', '#f472b6', '#a78bfa', '#22d3ee', '#fb923c', '#4ade80']

    function fmt(seconds) {
      const s = Math.max(0, Number(seconds) || 0)
      const m = Math.floor(s / 60)
      const rest = s - m * 60
      return `${m}:${rest < 10 ? '0' : ''}${rest.toFixed(1)}`
    }

    // ── 主面板 ──────────────────────────────────────────────────────────

    function VoiceMemorySection(props) {
      const t = props?.t ?? ((k) => k)
      const [status, setStatus] = useState(null)
      const [busy, setBusy] = useState(false)
      const [recording, setRecording] = useState(false)
      const [result, setResult] = useState(null)
      const [error, setError] = useState('')
      const [remember, setRemember] = useState(true)
      const [hot, setHot] = useState(false)
      const [targetId, setTargetId] = useState('')
      const [lastWav, setLastWav] = useState(null)

      const recorderRef = useRef(null)
      const chunksRef = useRef([])
      const audioRef = useRef(null)

      // 样式只注入一次。
      useEffect(() => {
        if (document.getElementById('vm-style') !== null) return
        const style = document.createElement('style')
        style.id = 'vm-style'
        style.textContent = CSS
        document.head.appendChild(style)
      }, [])

      const refresh = useCallback(async () => {
        try {
          const data = await api('status')
          if (data && data.ok) {
            setStatus(data)
            setError('')
          } else {
            setError((data && data.message) || t('error'))
          }
        } catch (err) {
          setError(String(err && err.message ? err.message : err))
        }
      }, [])

      useEffect(() => {
        refresh()
      }, [refresh])

      // 目标说话人（合并的"保留哪一个"）。
      useEffect(() => {
        const list = status?.speakers ?? []
        if (list.length === 0) {
          setTargetId('')
          return
        }
        if (!list.some((s) => s.id === targetId)) setTargetId(list[0].id)
      }, [status, targetId])

      /** 把一段音频送去识别。 */
      const analyze = useCallback(
        async (channels, sampleRate, sessionId) => {
          setBusy(true)
          setError('')
          try {
            const wav = encodeWav16k(channels, sampleRate)
            setLastWav(wav)
            const data = await api('listen', {
              wav: toBase64(wav),
              sessionId: sessionId ?? `ui-${Date.now()}`,
              remember,
            })
            if (!data || data.ok !== true) {
              setError((data && data.message) || t('error'))
              setResult(null)
            } else {
              setResult(data)
            }
            await refresh()
          } catch (err) {
            setError(String(err && err.message ? err.message : err))
          } finally {
            setBusy(false)
          }
        },
        [remember, refresh, t],
      )

      /** 开始/停止录音。 */
      const toggleRecording = useCallback(async () => {
        if (recording) {
          try {
            recorderRef.current?.stop()
          } catch {
            /* 已经停了 */
          }
          setRecording(false)
          return
        }
        if (!navigator.mediaDevices?.getUserMedia) {
          setError(t('noMic'))
          return
        }
        let stream
        try {
          stream = await navigator.mediaDevices.getUserMedia({ audio: true })
        } catch {
          setError(t('noMic'))
          return
        }
        try {
          const recorder = new MediaRecorder(stream)
          chunksRef.current = []
          recorder.ondataavailable = (event) => {
            if (event.data && event.data.size > 0) chunksRef.current.push(event.data)
          }
          recorder.onstop = async () => {
            for (const track of stream.getTracks()) track.stop()
            setRecording(false)
            setBusy(true)
            try {
              const blob = new Blob(chunksRef.current, { type: recorder.mimeType || 'audio/webm' })
              const bytes = new Uint8Array(await blob.arrayBuffer())
              const decoded = await decodeWavBytes(bytes)
              await analyze(decoded.channels, decoded.sampleRate)
            } catch (err) {
              setError(
                `无法解码这段录音（浏览器多半给的是 webm/opus）。${String(
                  err && err.message ? err.message : err,
                )} 建议改用「拖入 WAV 文件」。`,
              )
              setBusy(false)
            }
          }
          recorder.start()
          recorderRef.current = recorder
          setRecording(true)
        } catch (err) {
          for (const track of stream.getTracks()) track.stop()
          setError(String(err && err.message ? err.message : err))
        }
      }, [recording, analyze, t])

      /** 拖入 WAV。 */
      const onDrop = useCallback(
        async (event) => {
          event.preventDefault()
          setHot(false)
          const file = event.dataTransfer?.files?.[0]
          if (!file) return
          setBusy(true)
          setError('')
          try {
            const bytes = new Uint8Array(await file.arrayBuffer())
            const decoded = await decodeWavBytes(bytes)
            await analyze(decoded.channels, decoded.sampleRate)
          } catch (err) {
            setError(`无法读取这个文件：${String(err && err.message ? err.message : err)}`)
            setBusy(false)
          }
        },
        [analyze],
      )

      const doAction = useCallback(
        async (method, payload, confirmKey) => {
          if (confirmKey !== undefined && !window.confirm(t(confirmKey))) return
          setBusy(true)
          try {
            const data = await api(method, payload)
            if (data && data.message) setError(data.ok ? '' : data.message)
            await refresh()
          } catch (err) {
            setError(String(err && err.message ? err.message : err))
          } finally {
            setBusy(false)
          }
        },
        [refresh, t],
      )

      /** 播放一段切下来的音频（人工确认"是不是同一个人"的最后依据）。 */
      const playTurn = useCallback(
        (turn) => {
          if (!lastWav) return
          try {
            // 从已编码的 16k WAV 里切出该轮次，直接用 Blob 播放。
            const header = 44
            const from = header + Math.max(0, Math.floor(turn.start * 16000)) * 2
            const to = header + Math.min(lastWav.length - header, Math.floor(turn.end * 16000) * 2)
            if (to <= from) return
            const slice = new Uint8Array(header + (to - from))
            slice.set(lastWav.subarray(0, header), 0)
            slice.set(lastWav.subarray(from, to), header)
            const view = new DataView(slice.buffer)
            view.setUint32(4, 36 + (to - from), true)
            view.setUint32(40, to - from, true)
            const url = URL.createObjectURL(new Blob([slice], { type: 'audio/wav' }))
            const audio = audioRef.current ?? new Audio()
            audioRef.current = audio
            audio.src = url
            audio.play().catch(() => {})
          } catch {
            /* 试听失败不影响主流程 */
          }
        },
        [lastWav],
      )

      const speakers = status?.speakers ?? []
      const ready = status?.ready === true
      const needsModel = status !== null && status.ready !== true && status.status?.code === 'model-missing'
      const turns = result?.turns ?? []
      const totalDuration = result?.duration ?? 0

      const colorOf = useMemo(() => {
        const map = new Map()
        const ids = []
        for (const turn of turns) {
          const key = turn.speakerId ?? `cluster-${turn.cluster}`
          if (!map.has(key)) {
            map.set(key, PALETTE[ids.length % PALETTE.length])
            ids.push(key)
          }
        }
        return map
      }, [turns])

      const keyOfTurn = (turn) => turn.speakerId ?? `cluster-${turn.cluster}`

      return jsxs('div', {
        className: 'vm-root',
        children: [
          jsxs('div', {
            className: 'vm-head',
            children: [
              jsx('div', { className: 'vm-title', children: t('title') }),
              jsx('div', { className: 'vm-tagline', children: t('tagline') }),
              jsxs('div', {
                className: 'vm-row',
                children: [
                  jsx('span', {
                    className: `vm-badge ${ready ? 'ok' : 'bad'}`,
                    children: ready
                      ? t('engineReady')
                      : `${t('engineNotReady')}${status?.status?.message ? ` · ${status.status.message}` : ''}`,
                  }),
                  jsx('span', { className: 'vm-note', children: t('devnote') }),
                ],
              }),
            ],
          }),

          error ? jsx('div', { className: 'vm-err', children: error }) : null,

          // 缺模型时给出明确的"差什么、放哪里"。
          needsModel
            ? jsxs('div', {
                className: 'vm-card',
                children: [
                  jsx('div', { className: 'vm-title', children: t('setupTitle') }),
                  jsx('div', { className: 'vm-note', children: t('setupBody') }),
                  jsx('div', {
                    className: 'vm-note',
                    style: { marginTop: '4px', fontWeight: 600 },
                    children: t('setupDirs'),
                  }),
                  ...[
                    ...(status?.models?.searched ?? []),
                  ].map((dir) =>
                    jsxs(
                      'div',
                      {
                        className: 'vm-code',
                        children: [
                          jsx('span', { children: dir }),
                          jsx('button', {
                            className: 'vm-btn',
                            onClick: () => navigator.clipboard?.writeText(dir),
                            children: t('copy'),
                          }),
                        ],
                      },
                      dir,
                    ),
                  ),
                ],
              })
            : null,

          // 听一段
          jsxs('div', {
            className: 'vm-card',
            children: [
              jsxs('div', {
                className: 'vm-row',
                children: [
                  jsx('button', {
                    className: `vm-btn ${recording ? 'danger' : 'primary'}`,
                    onClick: toggleRecording,
                    disabled: busy && !recording,
                    children: recording
                      ? jsxs('span', {
                          className: 'vm-rec',
                          children: [jsx('span', { className: 'vm-dot' }), t('recording')],
                        })
                      : t('record'),
                  }),
                  busy && !recording ? jsx('span', { className: 'vm-note', children: '…' }) : null,
                  jsx('label', {
                    className: 'vm-switch',
                    children: [
                      jsx('input', {
                        type: 'checkbox',
                        checked: remember,
                        onChange: (e) => setRemember(e.target.checked),
                      }),
                      t(remember ? 'memoryOn' : 'memoryOff'),
                    ],
                  }),
                ],
              }),
              jsx('div', { className: 'vm-note', children: t('memoryHint') }),
              jsx('div', {
                className: `vm-drop ${hot ? 'hot' : ''}`,
                onDragOver: (e) => {
                  e.preventDefault()
                  setHot(true)
                },
                onDragLeave: () => setHot(false),
                onDrop,
                children: t(hot ? 'dropHere' : 'upload'),
              }),
            ],
          }),

          // 结果
          result
            ? jsxs('div', {
                className: 'vm-card',
                children: [
                  jsxs('div', {
                    className: 'vm-row',
                    children: [
                      jsx('div', {
                        className: 'vm-title',
                        children:
                          turns.length > 0
                            ? t('detected', { n: turns.length })
                            : t('noVoice'),
                      }),
                      jsx('span', {
                        className: 'vm-note',
                        children: t('seconds', { n: (totalDuration || 0).toFixed(1) }),
                      }),
                      result.truncated
                        ? jsx('span', {
                            className: 'vm-tag maybe',
                            children: `truncated → ${result.analyzedSeconds?.toFixed(0)}s`,
                          })
                        : null,
                    ],
                  }),

                  turns.length > 0
                    ? jsxs('div', {
                        children: [
                          jsx('div', {
                            className: 'vm-track',
                            children: turns.map((turn, index) =>
                              jsx(
                                'div',
                                {
                                  className: 'vm-seg',
                                  style: {
                                    flexGrow: Math.max(0.02, (turn.end - turn.start) / Math.max(0.001, totalDuration)),
                                    background: colorOf.get(keyOfTurn(turn)),
                                  },
                                  title: `${fmt(turn.start)}–${fmt(turn.end)} · ${turn.speakerLabel}`,
                                  onClick: () => playTurn(turn),
                                  children: turn.speakerLabel,
                                },
                                index,
                              ),
                            ),
                          }),
                          jsxs('div', {
                            className: 'vm-scale',
                            children: [
                              jsx('span', { children: fmt(0) }),
                              jsx('span', { children: fmt(totalDuration) }),
                            ],
                          }),
                        ],
                      })
                    : null,

                  turns.length > 0
                    ? jsx('div', {
                        className: 'vm-list',
                        children: turns.map((turn, index) =>
                          jsxs(
                            'div',
                            {
                              className: 'vm-turn',
                              children: [
                                jsx('span', {
                                  className: 'vm-chip',
                                  style: { background: colorOf.get(keyOfTurn(turn)) },
                                }),
                                jsx('span', {
                                  className: 'vm-time',
                                  children: `${fmt(turn.start)} – ${fmt(turn.end)}`,
                                }),
                                jsx('span', { className: 'vm-name', children: turn.speakerLabel }),
                                jsxs('span', {
                                  className: 'vm-meta',
                                  children: [
                                    turn.decision === 'ambiguous' && turn.nearMiss
                                      ? jsx('span', {
                                          className: 'vm-tag maybe',
                                          children: t('maybeWho', {
                                            name: turn.nearMiss.label,
                                            v: turn.score.toFixed(2),
                                          }),
                                        })
                                      : null,
                                    turn.decision === 'ambiguous' && turn.nearMiss
                                      ? jsx('button', {
                                          className: 'vm-btn',
                                          onClick: () =>
                                            doAction('merge', {
                                              keep: turn.nearMiss.id,
                                              drop: turn.speakerId,
                                            }),
                                          children: t('confirmMerge'),
                                        })
                                      : null,
                                    jsx('span', {
                                      className: `vm-tag ${
                                        turn.isNew ? 'new' : turn.decision === 'matched' ? 'known' : 'maybe'
                                      }`,
                                      children: turn.isNew ? t('newVoice') : t('known'),
                                    }),
                                    jsx('span', {
                                      className: 'vm-note',
                                      children: t('confidence', { v: turn.score.toFixed(2) }),
                                    }),
                                    jsx('button', {
                                      className: 'vm-btn',
                                      onClick: () => playTurn(turn),
                                      children: t('play'),
                                    }),
                                  ],
                                }),
                              ],
                            },
                            index,
                          ),
                        ),
                      })
                    : null,
                ],
              })
            : null,

          // 声纹库
          jsxs('div', {
            className: 'vm-card',
            children: [
              jsxs('div', {
                className: 'vm-row',
                children: [
                  jsx('div', {
                    className: 'vm-title',
                    children: t('roster', { n: speakers.length }),
                  }),
                  jsx('span', { style: { flex: 1 } }),
                  jsx('button', {
                    className: 'vm-btn',
                    disabled: busy || speakers.length === 0,
                    onClick: async () => {
                      try {
                        const data = await api('export', {})
                        const blob = new Blob([JSON.stringify(data.library, null, 2)], {
                          type: 'application/json',
                        })
                        const url = URL.createObjectURL(blob)
                        const a = document.createElement('a')
                        a.href = url
                        a.download = `voice-memory-${new Date().toISOString().slice(0, 10)}.json`
                        a.click()
                        URL.revokeObjectURL(url)
                      } catch (err) {
                        setError(String(err && err.message ? err.message : err))
                      }
                    },
                    children: t('exportLib'),
                  }),
                  jsx('button', {
                    className: 'vm-btn',
                    disabled: busy,
                    onClick: () => {
                      const input = document.createElement('input')
                      input.type = 'file'
                      input.accept = 'application/json,.json'
                      input.onchange = async () => {
                        const file = input.files?.[0]
                        if (!file) return
                        try {
                          const library = JSON.parse(await file.text())
                          await doAction('import', { library })
                        } catch (err) {
                          setError(`导入失败：${String(err && err.message ? err.message : err)}`)
                        }
                      }
                      input.click()
                    },
                    children: t('importLib'),
                  }),
                  jsx('button', {
                    className: 'vm-btn danger',
                    disabled: busy || speakers.length === 0,
                    onClick: () => doAction('reset', {}, 'resetConfirm'),
                    children: t('resetLib'),
                  }),
                ],
              }),

              speakers.length === 0
                ? jsx('div', { className: 'vm-empty', children: t('rosterEmpty') })
                : jsx('div', {
                    className: 'vm-list',
                    children: speakers.map((speaker) =>
                      jsxs(
                        'div',
                        {
                          className: 'vm-turn',
                          children: [
                            jsx('span', { className: 'vm-chip', style: { background: '#5b8def' } }),
                            jsx('span', { className: 'vm-name', children: speaker.label }),
                            jsxs('span', {
                              className: 'vm-meta',
                              children: [
                                jsx('span', {
                                  className: 'vm-note',
                                  children: t('observations', { n: speaker.observations }),
                                }),
                                jsx('span', {
                                  className: 'vm-note',
                                  children: t('sessions', { n: speaker.sessions }),
                                }),
                                speakers.length > 1
                                  ? jsx('button', {
                                      className: 'vm-btn',
                                      disabled: targetId === speaker.id,
                                      title: targetId === speaker.id ? '这是当前的合并目标' : `并入「${speakers.find((s) => s.id === targetId)?.label ?? ''}」`,
                                      onClick: () =>
                                        doAction('merge', { keep: targetId, drop: speaker.id }),
                                      children: '合并',
                                    })
                                  : null,
                                jsx('button', {
                                  className: 'vm-btn',
                                  onClick: () => {
                                    const label = window.prompt(t('renamePrompt'), speaker.label)
                                    if (label !== null) doAction('rename', { id: speaker.id, label })
                                  },
                                  children: t('rename'),
                                }),
                                jsx('button', {
                                  className: 'vm-btn danger',
                                  onClick: () => doAction('forget', { id: speaker.id }, 'forgetConfirm'),
                                  children: t('forget'),
                                }),
                              ],
                            }),
                          ],
                        },
                        speaker.id,
                      ),
                    ),
                  }),
            ],
          }),
        ],
      })
    }

    // ── 插件接线 ────────────────────────────────────────────────────────

    /**
     * `slots` 是必需的（没有它就没有设置入口）；`locale` 是**机会式**的，
     * 因为声明了 locale 命名空间却没有对应 face 会让 ui-renderer 抛错。
     */
    const inject = ['slots']

    function apply(ctx) {
      let t = makeT(null)
      let localeReady = false
      try {
        const locale = ctx.get?.('locale')
        if (locale !== undefined && locale !== null) {
          t = makeT(locale)
          localeReady = true
          try {
            ctx.effect(
              () => locale.register?.(NS, { zh: DICT.zh, en: DICT.en }),
              'dsh-voice-memory: locale',
            )
          } catch {
            /* 注册不上就用内置默认表 */
          }
        }
      } catch {
        /* 没有 locale 服务照样能用 */
      }

      const slots = ctx.get?.('slots')
      if (slots === undefined || slots === null) return

      try {
        slots.inject('settings.section', () => {
          try {
            const descriptor = {
              name: 'settings.section',
              id: 'voice-memory',
              order: 42,
              label: () => t('nav'),
              inject: () => ({ t }),
            }
            // 只有真的存在 locale face 时才声明命名空间（见文件头说明）。
            if (localeReady) descriptor.locale = NS
            return slots.register(descriptor, VoiceMemorySection)
          } catch (error) {
            console.warn('[voice-memory] 设置栏注册失败：', error && error.message)
          }
        })
      } catch (error) {
        console.warn('[voice-memory] 无法注入设置栏：', error && error.message)
      }
    }

    exports.name = 'dsh-voice-memory'
    exports.apply = apply
    exports.inject = inject
    return module.exports
  },
})
