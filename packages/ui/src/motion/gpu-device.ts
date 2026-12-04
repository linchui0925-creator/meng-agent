/**
 * 全页共享的 WebGPU 资源: 一个 device、编译好的 pipeline、回收复用的 canvas。
 *
 * 三个坑都在这里挡掉:
 *   1. 每处光晕各开一个 device → 显存和编译时间按处数线性增长。改成全页一个。
 *   2. device 丢了之后, 挂在 gpu.lost 上的回调会把已经卸载的组件连同 canvas 一起
 *      永久留住。改成注册/注销集合, 谁卸载谁退出。
 *   3. WebKit 一旦给 canvas 配过 WebGPU, 页面活多久它就占多久 —— 取消配置、销毁
 *      纹理、销毁 device 都释放不掉。所以 canvas 必须**回收复用**, 不能每次新建
 *      (agent-hud 实测每新建一次 web 进程涨 2.6MB)。
 *
 * WebGPU 的全局类型没有进 DOM lib, 这里用最小结构类型描述用到的那几个方法。
 */

export type GpuPipelineLike = { getBindGroupLayout(index: number): unknown }

export type GpuPassLike = {
  setPipeline(pipeline: unknown): void
  setBindGroup(index: number, group: unknown): void
  draw(vertices: number): void
  end(): void
}

export type GpuEncoderLike = {
  beginRenderPass(descriptor: unknown): GpuPassLike
  finish(): unknown
}

export type GpuBufferLike = { destroy(): void }

export type GpuDeviceLike = {
  createShaderModule(descriptor: { code: string }): unknown
  createRenderPipelineAsync(descriptor: unknown): Promise<GpuPipelineLike>
  createBuffer(descriptor: { size: number; usage: number }): GpuBufferLike
  createBindGroup(descriptor: unknown): unknown
  createCommandEncoder(): GpuEncoderLike
  queue: {
    writeBuffer(buffer: unknown, offset: number, data: Float32Array): void
    submit(commandBuffers: unknown[]): void
    onSubmittedWorkDone(): Promise<void>
  }
  lost: Promise<unknown>
}

export type GpuAdapterLike = { requestDevice(): Promise<GpuDeviceLike> }

export type GpuApiLike = {
  requestAdapter(): Promise<GpuAdapterLike | null>
  getPreferredCanvasFormat(): string
}

export type GpuContextLike = {
  configure(descriptor: unknown): void
  unconfigure(): void
  getCurrentTexture(): { createView(): unknown }
}

export interface SharedDevice {
  gpu: GpuDeviceLike
  /** 订阅 device 丢失的回调; 组件卸载时必须自己 delete。 */
  lost: Set<() => void>
  pipelines: Map<string, Promise<GpuPipelineLike>>
}

/** 浏览器里有没有 WebGPU。 */
export function gpuApi(): GpuApiLike | undefined {
  return (navigator as Navigator & { gpu?: GpuApiLike }).gpu
}

let shared: Promise<SharedDevice | null> | undefined

/** 全页一个 device; 丢了就在下次请求时重开。 */
export function device(): Promise<SharedDevice | null> {
  shared ??= (async () => {
    const adapter = await gpuApi()?.requestAdapter()
    const gpu = await adapter?.requestDevice()
    if (!gpu) return null
    const next: SharedDevice = { gpu, lost: new Set(), pipelines: new Map() }
    void gpu.lost.then(() => {
      shared = undefined
      for (const onLost of [...next.lost]) onLost()
      next.lost.clear()
    })
    return next
  })().catch(() => null)
  return shared
}

/** 画某段着色器的 pipeline: 每个 device + 格式 + 着色器只编译一次。 */
export function pipeline(
  sharedDevice: SharedDevice,
  code: string,
  format: string,
): Promise<GpuPipelineLike> {
  const key = `${format}\n${code}`
  let compiled = sharedDevice.pipelines.get(key)
  if (!compiled) {
    const module = sharedDevice.gpu.createShaderModule({ code })
    compiled = sharedDevice.gpu.createRenderPipelineAsync({
      layout: 'auto',
      vertex: { module, entryPoint: 'vertexMain' },
      fragment: { module, entryPoint: 'fragmentMain', targets: [{ format }] },
    })
    sharedDevice.pipelines.set(key, compiled)
    compiled.catch(() => sharedDevice.pipelines.delete(key))
  }
  return compiled
}

const spareCanvases: HTMLCanvasElement[] = []

/** 取一块 canvas: 优先用别人还回来的, 没有才新建。 */
export function takeCanvas(): HTMLCanvasElement {
  return spareCanvases.pop() ?? document.createElement('canvas')
}

/** 把 canvas 从页面摘下来留给下一处光晕用。 */
export function giveBack(canvas: HTMLCanvasElement): void {
  canvas.remove()
  spareCanvases.push(canvas)
}
