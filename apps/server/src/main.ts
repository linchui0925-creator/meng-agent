/**
 * meng CLI —— 内核的唯一入口。
 *
 * 子命令:
 *   meng             起 HTTP(4721) + WS, 长驻
 *   meng chat "文本"  一次性对话, 打印到 stdout (不经 web, 用来验证内核)
 *   meng graph       状态图 JSON, 给 CI / 调试面板
 */

import type { LoopService } from '@meng/loop'
import { bootKernel, mockPatch, providersPatch } from './boot.ts'

const args = process.argv.slice(2)
const command = args.find((a) => !a.startsWith('-')) ?? 'serve'
const text = args.slice(args.indexOf(command) + 1).join(' ')

async function main(): Promise<void> {
  if (command === 'graph') return graph()
  if (command === 'chat') return chat(text)
  return serve()
}

async function serve(): Promise<void> {
  const kernel = await bootKernel({ web: true, patches: [providersPatch(), mockPatch()] })
  if (!kernel.ok) {
    process.exitCode = 1
    console.error('[meng] 启动不健康, 已关闭。请先处理上面的 failed / pending 节点。')
    await kernel.dispose()
    return
  }

  const stop = async () => {
    console.log('\n[meng] 关闭中...')
    await kernel.dispose()
    process.exit(0)
  }
  process.on('SIGINT', () => void stop())
  process.on('SIGTERM', () => void stop())
  // 没有 web 时进程会立刻退出, 这里明确一下: serve 是长驻的
}

async function chat(prompt: string): Promise<void> {
  if (!prompt) {
    console.error('用法: meng chat "要说的话"')
    process.exitCode = 1
    return
  }
  const kernel = await bootKernel({ patches: [providersPatch(), mockPatch()], quiet: true })
  // 用真类型而不是手抄一份结构: 手抄的那份不会随 LoopEvent 一起改,
  // 于是"新增一个 error 字段"在这里静默变成"读不到" (类型检查当场红)
  const loop = kernel.ctx.get<LoopService>('loop')
  if (!loop) throw new Error('loop 未就绪 (没装 plugins/loop-* 插件?)')

  const sessionId = 'cli'
  for await (const ev of loop.run({ sessionId, text: prompt })) {
    if (ev.type === 'text' && ev.text) process.stdout.write(ev.text)
    if (ev.type === 'tool' && ev.call) {
      process.stdout.write(`\n[工具 ${ev.call.name}] ${ev.result ?? ''}\n`)
    }
    if (ev.type === 'done' && ev.error) {
      console.error(`\n[失败] ${ev.error}`)
      process.exitCode = 1
    }
  }
  process.stdout.write('\n')
  await kernel.dispose()
}

async function graph(): Promise<void> {
  const kernel = await bootKernel({ patches: [providersPatch(), mockPatch()], quiet: true })
  console.log(JSON.stringify({
    ...kernel.graph.toJSON(),
    invariants: kernel.invariants,
  }, null, 2))
  await kernel.dispose()
}


main().catch((err) => {
  console.error('[meng] 启动失败:', err)
  process.exit(1)
})
