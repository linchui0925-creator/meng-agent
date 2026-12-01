/**
 * 输入框后面的低亮度动态光晕。
 *
 * WebGPU 可用时画一层很轻的流动光；不可用时保留同位置的 CSS 柔光。
 * 它只负责氛围，不承载任何可点区域，也不抢正文对比度。
 */

import { useEffect, useRef } from 'react'

import styles from './App.module.css'

type GpuPass = {
  setPipeline(pipeline: unknown): void
  setBindGroup(index: number, bindGroup: unknown): void
  draw(vertices: number): void
  end(): void
}

type GpuEncoder = {
  beginRenderPass(descriptor: unknown): GpuPass
  finish(): unknown
}

type GpuDevice = {
  createShaderModule(descriptor: { code: string }): unknown
  createRenderPipeline(descriptor: unknown): unknown
  createBuffer(descriptor: { size: number; usage: number }): unknown
  createBindGroup(descriptor: unknown): unknown
  createCommandEncoder(): GpuEncoder
  queue: {
    writeBuffer(buffer: unknown, offset: number, data: Float32Array): void
    submit(commandBuffers: unknown[]): void
  }
}

type GpuAdapter = {
  requestDevice(): Promise<GpuDevice>
}

type GpuApi = {
  requestAdapter(): Promise<GpuAdapter | null>
  getPreferredCanvasFormat(): string
}

type GpuCanvasContext = {
  configure(descriptor: unknown): void
  getCurrentTexture(): { createView(): unknown }
}

const SHADER = `
struct VSOut { @builtin(position) pos: vec4f, @location(0) uv: vec2f };

@vertex
fn vs(@builtin(vertex_index) i: u32) -> VSOut {
  var p = array<vec2f, 6>(
    vec2f(-1, -1), vec2f(1, -1), vec2f(-1, 1),
    vec2f(-1, 1), vec2f(1, -1), vec2f(1, 1)
  );
  var out: VSOut;
  out.pos = vec4f(p[i], 0, 1);
  out.uv = p[i] * .5 + .5;
  return out;
}

@group(0) @binding(0) var<uniform> time: f32;

@fragment
fn fs(in: VSOut) -> @location(0) vec4f {
  let t = time;
  let p = in.uv;
  let drift = .5 + .5 * sin(t * .42);
  let d1 = length(p - vec2(.14 + .06 * drift, .52));
  let d2 = length(p - vec2(.78, .62 + .07 * sin(t * .37)));
  let d3 = length(p - vec2(.94 - .05 * drift, .30));
  let blue = exp(-d1 * d1 * 18.) * vec3(.18, .43, .92);
  let mint = exp(-d2 * d2 * 23.) * vec3(.22, .78, .72);
  let warm = exp(-d3 * d3 * 27.) * vec3(1., .61, .42);
  let edge = smoothstep(.02, .28, p.x) * smoothstep(1., .74, p.x);
  let halo = (blue + mint + warm) * edge * .62;
  return vec4f(halo, max(max(halo.r, halo.g), halo.b) * .58);
}
`

export function ComposerGlow() {
  const canvasRef = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    const canvasNode = canvasRef.current
    if (canvasNode === null) return
    const canvas: HTMLCanvasElement = canvasNode

    let disposed = false
    let frameId = 0
    let resizeObserver: ResizeObserver | undefined

    async function mount(): Promise<void> {
      const gpu = (navigator as Navigator & { gpu?: GpuApi }).gpu
      if (gpu === undefined) return
      const adapter = await gpu.requestAdapter()
      if (adapter === null || disposed) return
      const device = await adapter.requestDevice()
      if (disposed) return

      const context = canvas.getContext('webgpu') as unknown as GpuCanvasContext | null
      if (context === null) return

      const format = gpu.getPreferredCanvasFormat()
      const usage = (globalThis as typeof globalThis & {
        GPUBufferUsage?: { UNIFORM: number; COPY_DST: number }
      }).GPUBufferUsage
      if (usage === undefined) return

      const shader = device.createShaderModule({ code: SHADER })
      const pipeline = device.createRenderPipeline({
        layout: 'auto',
        vertex: { module: shader, entryPoint: 'vs' },
        fragment: {
          module: shader,
          entryPoint: 'fs',
          targets: [{
            format,
            blend: {
              color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
              alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
            },
          }],
        },
        primitive: { topology: 'triangle-list' },
      })
      const uniform = device.createBuffer({ size: 4, usage: usage.UNIFORM | usage.COPY_DST })
      const bindGroup = device.createBindGroup({
        layout: (pipeline as { getBindGroupLayout(index: number): unknown }).getBindGroupLayout(0),
        entries: [{ binding: 0, resource: { buffer: uniform } }],
      })

      const resize = (): void => {
        const dpr = Math.min(devicePixelRatio || 1, 2)
        const width = Math.max(1, Math.floor(canvas.clientWidth * dpr))
        const height = Math.max(1, Math.floor(canvas.clientHeight * dpr))
        if (canvas.width !== width || canvas.height !== height) {
          canvas.width = width
          canvas.height = height
        }
        context.configure({ device, format, alphaMode: 'premultiplied' })
      }

      resize()
      resizeObserver = new ResizeObserver(resize)
      resizeObserver.observe(canvas)

      const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches
      const startedAt = performance.now()
      let lastFrame = 0

      const draw = (now: number): void => {
        if (disposed) return
        if (!reducedMotion && document.hidden) {
          frameId = requestAnimationFrame(draw)
          return
        }
        if (!reducedMotion && now - lastFrame < 32) {
          frameId = requestAnimationFrame(draw)
          return
        }
        lastFrame = now
        const seconds = reducedMotion ? 1.6 : (now - startedAt) / 1000
        device.queue.writeBuffer(uniform, 0, new Float32Array([seconds]))
        const encoder = device.createCommandEncoder()
        const pass = encoder.beginRenderPass({
          colorAttachments: [{
            view: context.getCurrentTexture().createView(),
            clearValue: { r: 0, g: 0, b: 0, a: 0 },
            loadOp: 'clear',
            storeOp: 'store',
          }],
        })
        pass.setPipeline(pipeline)
        pass.setBindGroup(0, bindGroup)
        pass.draw(6)
        pass.end()
        device.queue.submit([encoder.finish()])
        if (!reducedMotion) frameId = requestAnimationFrame(draw)
      }

      frameId = requestAnimationFrame(draw)
      canvas.dataset.webgpu = 'on'
    }

    void mount().catch(() => {
      delete canvas.dataset.webgpu
    })

    return () => {
      disposed = true
      cancelAnimationFrame(frameId)
      resizeObserver?.disconnect()
    }
  }, [])

  return <canvas ref={canvasRef} className={styles.composerGlow} aria-hidden="true" />
}
