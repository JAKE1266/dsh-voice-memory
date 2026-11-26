/**
 * 一次跑完三套测试。
 *
 * 分开跑而不是合并成一个文件：算法层（纯函数、无 I/O）、引擎层（有临时目录）、
 * 宿主层（会改 process.env）彼此的环境假设不同，混在一起跑会互相干扰。
 * 这里用子进程隔离，任何一套失败都会让总退出码非 0。
 *
 * 运行：npm test
 */

import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))

const SUITES = [
  ['算法层（声纹向量与判定）', 'selftest.mjs'],
  ['引擎层（听辨编排与持久化）', 'engine.test.mjs'],
  ['宿主层（路由与信任围栏）', 'host.test.mjs'],
]

function run(file) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [join(here, file)], {
      stdio: 'inherit',
      cwd: join(here, '..'),
    })
    child.on('exit', (code) => resolve(code ?? 1))
    child.on('error', () => resolve(1))
  })
}

let failedSuites = 0

for (const [label, file] of SUITES) {
  process.stdout.write(`\n${'═'.repeat(58)}\n▶ ${label}\n${'═'.repeat(58)}\n`)
  const code = await run(file)
  if (code !== 0) failedSuites++
}

process.stdout.write(`\n${'═'.repeat(58)}\n`)
if (failedSuites === 0) {
  process.stdout.write('✅ 三套测试全部通过\n')
} else {
  process.stdout.write(`❌ 有 ${failedSuites} 套测试未通过\n`)
  process.exitCode = 1
}
