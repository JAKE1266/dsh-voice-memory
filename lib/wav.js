/**
 * dsh-voice-memory — 最小 WAV 读取器。
 *
 * 为什么不直接用 sherpa 的 `readWave`：那个函数只吃**文件路径**，而本插件要处理
 * 的是浏览器录音（MediaRecorder 产出的 Blob，走 HTTP 上传）和内存里的片段。
 * 与其为了解码先把字节写进临时文件，不如自己解——WAV 是极简格式，解析它比管理
 * 临时文件的生命周期安全得多（临时文件会残留、会被并发覆盖、要考虑清理）。
 *
 * 支持：RIFF/WAVE、PCM 8/16/24/32 位整数、32/64 位浮点、多声道（自动下混单声道）。
 * 不支持的格式返回 null，由调用方决定如何提示——绝不抛异常。
 *
 * @module lib/wav
 */

/** 读 ASCII 四字符标识。 */
function tag(view, offset) {
  return String.fromCharCode(
    view.getUint8(offset),
    view.getUint8(offset + 1),
    view.getUint8(offset + 2),
    view.getUint8(offset + 3),
  )
}

/** 16 位小端。 */
function u16(view, offset) {
  return view.getUint16(offset, true)
}

/** 32 位小端。 */
function u32(view, offset) {
  return view.getUint32(offset, true)
}

/**
 * 解析 WAV 字节流。
 * @param {Uint8Array|ArrayBuffer} input
 * @returns {{sampleRate: number, samples: Float32Array, channels: number,
 *            bitsPerSample: number, duration: number} | null} 失败返回 null。
 */
export function decodeWav(input) {
  try {
    const bytes = input instanceof Uint8Array ? input : new Uint8Array(input)
    if (bytes.byteLength < 44) return null
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    if (tag(view, 0) !== 'RIFF' || tag(view, 8) !== 'WAVE') return null

    let audioFormat = 1
    let channels = 1
    let sampleRate = 16000
    let bitsPerSample = 16
    let dataOffset = -1
    let dataLength = 0

    let offset = 12
    while (offset + 8 <= bytes.byteLength) {
      const id = tag(view, offset)
      const size = u32(view, offset + 4)
      const body = offset + 8
      if (id === 'fmt ') {
        if (body + 16 > bytes.byteLength) return null
        audioFormat = u16(view, body)
        channels = u16(view, body + 2)
        sampleRate = u32(view, body + 4)
        bitsPerSample = u16(view, body + 14)
        // WAVE_FORMAT_EXTENSIBLE：真实格式在 SubFormat GUID 的头两个字节里。
        if (audioFormat === 0xfffe && body + 26 <= bytes.byteLength) {
          audioFormat = u16(view, body + 24)
        }
      } else if (id === 'data') {
        dataOffset = body
        dataLength = Math.min(size, bytes.byteLength - body)
        // 不 break：有些文件 data 之后还有 LIST 块，但我们已经拿到需要的了。
        break
      }
      // 块长度为奇数时补一个字节对齐。
      offset = body + size + (size % 2)
    }

    if (dataOffset < 0 || dataLength <= 0) return null
    if (channels < 1 || channels > 8) return null
    if (!(sampleRate > 0) || sampleRate > 384000) return null

    const bytesPerSample = bitsPerSample / 8
    if (![1, 2, 3, 4, 8].includes(bytesPerSample)) return null
    const frameBytes = bytesPerSample * channels
    const frames = Math.floor(dataLength / frameBytes)
    if (frames <= 0) return null

    const samples = new Float32Array(frames)
    for (let f = 0; f < frames; f++) {
      let acc = 0
      const base = dataOffset + f * frameBytes
      for (let c = 0; c < channels; c++) {
        const p = base + c * bytesPerSample
        acc += readSample(view, p, audioFormat, bitsPerSample)
      }
      samples[f] = acc / channels
    }

    return {
      sampleRate,
      samples,
      channels,
      bitsPerSample,
      duration: frames / sampleRate,
    }
  } catch {
    return null
  }
}

/** 按位深与格式读一个样点到 [-1, 1]。 */
function readSample(view, p, format, bits) {
  if (format === 3) {
    if (bits === 32) return view.getFloat32(p, true)
    if (bits === 64) return view.getFloat64(p, true)
    return 0
  }
  switch (bits) {
    case 8:
      // 8 位 WAV 是无符号的。
      return (view.getUint8(p) - 128) / 128
    case 16: {
      const v = view.getInt16(p, true)
      return v / 32768
    }
    case 24: {
      const b0 = view.getUint8(p)
      const b1 = view.getUint8(p + 1)
      const b2 = view.getUint8(p + 2)
      let v = (b2 << 16) | (b1 << 8) | b0
      if (v & 0x800000) v -= 0x1000000
      return v / 8388608
    }
    case 32:
      return view.getInt32(p, true) / 2147483648
    default:
      return 0
  }
}

/**
 * 把 Float32 PCM 编码成 16 位 WAV（用于把切片发回浏览器试听）。
 * @param {Float32Array} samples
 * @param {number} sampleRate
 * @returns {Uint8Array}
 */
export function encodeWav16(samples, sampleRate) {
  const frames = samples.length
  const buffer = new ArrayBuffer(44 + frames * 2)
  const view = new DataView(buffer)
  const writeTag = (offset, text) => {
    for (let i = 0; i < 4; i++) view.setUint8(offset + i, text.charCodeAt(i))
  }
  writeTag(0, 'RIFF')
  view.setUint32(4, 36 + frames * 2, true)
  writeTag(8, 'WAVE')
  writeTag(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  writeTag(36, 'data')
  view.setUint32(40, frames * 2, true)
  for (let i = 0; i < frames; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]))
    view.setInt16(44 + i * 2, s < 0 ? s * 32768 : s * 32767, true)
  }
  return new Uint8Array(buffer)
}
