/**
 * 一段 WGSL 画在透明 canvas 上, **只在值变了的时候**重画一帧。
 *
 * 「脏值重绘」是这个内核的全部意义: 状态岛的轮廓、颜色、等级都来自 props,
 * 它们不变的时候一帧都不画; 变的时候只画一帧。没有数据、页面隐藏、用户开了
 * 减动效时, 压根不启 GPU。
 *
 * 画函数的写法: 通过名字拿到每个数字与颜色 (uniform) 和 uv (0..1, 左上原点),
 * 返回**非预乘**的线性 sRGB 颜色; 编码回 sRGB 与预乘由框架统一做。
 */
import {
  device,
  giveBack,
  gpuApi,
  pipeline,
  takeCanvas,
  type GpuContextLike,
} from './gpu-device.ts'

export type PaintValues = Record<string, number | string>

export interface GpuPaint {
  /** 只发送变了的值; 有变化才画一帧。now=true 表示调用方已经在帧里, 立刻画。 */
  update(values: PaintValues, now?: boolean): void
  /** 停画并把 canvas 还回池子。 */
  dispose(): void
}

export interface GpuPaintOptions {
  /** canvas 铺满的那个元素。 */
  host: HTMLElement
  numbers: readonly string[]
  colors: readonly string[]
  /** WGSL 画函数体。 */
  paint: string
  values: PaintValues
  /** 第一帧真的到了 GPU 之后。 */
  onReady(): void
  /** 没有 WebGPU / 着色器编译失败 / device 丢了。 */
  onUnavailable(): void
}

// GPUBufferUsage 的标志位; DOM lib 里没有这个命名空间。
const UNIFORM = 0x40
const COPY_DST = 0x08

function layout(numbers: readonly string[], colors: readonly string[]) {
  // 颜色在前 (16 字节对齐), 然后是画布尺寸, 最后是数字。
  const resolution = colors.length * 4
  const offsets = new Map<string, number>()
  colors.forEach((name, index) => offsets.set(name, index * 4))
  numbers.forEach((name, index) => offsets.set(name, resolution + 2 + index))
  const floats = Math.ceil((resolution + 2 + numbers.length) / 4) * 4
  const fields = [
    ...colors.map((name) => `${name}: vec4f,`),
    'resolution: vec2f,',
    ...numbers.map((name) => `${name}: f32,`),
  ].join('\n  ')
  const names = [...colors, ...numbers]
    .map((name) => `let ${name} = paintUniforms.${name};`)
    .join('\n  ')
  return { offsets, resolution, floats, fields, names }
}

function shader(fields: string, names: string, paint: string): string {
  return /* wgsl */ `
struct PaintUniforms {
  ${fields}
}
@group(0) @binding(0) var<uniform> paintUniforms: PaintUniforms;

@vertex fn vertexMain(@builtin(vertex_index) index: u32) -> @builtin(position) vec4f {
  var corners = array<vec2f, 3>(vec2f(-1.0, -3.0), vec2f(-1.0, 1.0), vec2f(3.0, 1.0));
  return vec4f(corners[index], 0.0, 1.0);
}

fn paintAt(uv: vec2f) -> vec4f {
  ${names}
  ${paint}
}

fn encodeSrgb(color: vec3f) -> vec3f {
  return select(pow(color, vec3f(0.41666)) * 1.055 - 0.055, color * 12.92, color <= vec3f(0.0031308));
}

@fragment fn fragmentMain(@builtin(position) at: vec4f) -> @location(0) vec4f {
  let color = paintAt(at.xy / paintUniforms.resolution);
  return vec4f(encodeSrgb(color.rgb) * color.a, color.a);
}
`
}

/** 用一个 1×1 的 2D canvas 把 CSS 颜色解成 0~255 的通道值。 */
export function cssChannels(css: string): Uint8ClampedArray {
  const probe = document.createElement('canvas')
  probe.width = probe.height = 1
  const context = probe.getContext('2d', { willReadFrequently: true })
  if (!context) return new Uint8ClampedArray([0, 0, 0, 0])
  context.fillStyle = css
  context.fillRect(0, 0, 1, 1)
  return context.getImageData(0, 0, 1, 1).data
}

/** CSS 颜色 → 线性 sRGB。 */
function linearColor(css: string): [number, number, number, number] {
  const channels = cssChannels(css)
  const decode = (channel: number): number => {
    const c = channel / 255
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  }
  return [decode(channels[0] ?? 0), decode(channels[1] ?? 0), decode(channels[2] ?? 0), (channels[3] ?? 0) / 255]
}

export function startGpuPaint(options: GpuPaintOptions): GpuPaint {
  const { host, numbers, colors, paint } = options
  const canvas = takeCanvas()
  canvas.dataset.renderer = 'webgpu'
  canvas.style.cssText = 'display:block;width:100%;height:100%'
  host.append(canvas)
  const plan = layout(numbers, colors)
  const data = new Float32Array(plan.floats)
  const sent: PaintValues = {}
  let disposed = false
  let frame = 0
  let drawn = false
  let draw: (() => void) | undefined
  let observer: ResizeObserver | undefined
  let buffer: { destroy(): void } | undefined
  let configured: GpuContextLike | undefined
  let leave: (() => void) | undefined

  const write = (values: PaintValues): boolean => {
    let changed = false
    for (const key in values) {
      const offset = plan.offsets.get(key)
      const value = values[key]
      if (offset === undefined || value === undefined || sent[key] === value) continue
      sent[key] = value
      if (typeof value === 'string') data.set(linearColor(value), offset)
      else data[offset] = value
      changed = true
    }
    return changed
  }
  const request = (): void => {
    if (disposed || !draw || frame) return
    frame = requestAnimationFrame(() => {
      frame = 0
      draw?.()
    })
  }
  const drawNow = (): void => {
    if (disposed || !draw) return
    cancelAnimationFrame(frame)
    frame = 0
    draw()
  }
  const unavailable = (): void => {
    if (!disposed) options.onUnavailable()
  }

  write(options.values)
  void (async () => {
    const shared = await device()
    if (disposed) return
    const context = canvas.getContext('webgpu') as unknown as GpuContextLike | null
    const api = gpuApi()
    if (!shared || !context || !api) return unavailable()
    const { gpu } = shared
    const format = api.getPreferredCanvasFormat()
    context.configure({ device: gpu, format, alphaMode: 'premultiplied' })
    configured = context
    let drawing
    try {
      drawing = await pipeline(shared, shader(plan.fields, plan.names, paint), format)
    } catch {
      return unavailable()
    }
    if (disposed) return
    buffer = gpu.createBuffer({ size: data.byteLength, usage: UNIFORM | COPY_DST })
    const group = gpu.createBindGroup({
      layout: drawing.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: { buffer } }],
    })
    const onLost = (): void => {
      draw = undefined
      unavailable()
    }
    shared.lost.add(onLost)
    leave = () => shared.lost.delete(onLost)
    draw = () => {
      if (!buffer || !canvas.width || !canvas.height) return
      data[plan.resolution] = canvas.width
      data[plan.resolution + 1] = canvas.height
      gpu.queue.writeBuffer(buffer, 0, data)
      const encoder = gpu.createCommandEncoder()
      const pass = encoder.beginRenderPass({
        colorAttachments: [
          {
            view: context.getCurrentTexture().createView(),
            clearValue: { r: 0, g: 0, b: 0, a: 0 },
            loadOp: 'clear',
            storeOp: 'store',
          },
        ],
      })
      pass.setPipeline(drawing)
      pass.setBindGroup(0, group)
      pass.draw(3)
      pass.end()
      gpu.queue.submit([encoder.finish()])
      if (!drawn) {
        drawn = true
        void gpu.queue.onSubmittedWorkDone().then(() => {
          if (!disposed) options.onReady()
        })
      }
    }
    // 画布跟着元素尺寸与屏幕缩放走。resize 会清空画布, 所以必须立刻重画 ——
    // ResizeObserver 在 layout 之后、paint 之前跑, 拖到下一帧这里就白了一块。
    observer = new ResizeObserver((entries) => {
      const entry = entries[0]
      if (!entry) return
      const scale = window.devicePixelRatio || 1
      const box = entry.devicePixelContentBoxSize?.[0]
      const width = box ? box.inlineSize : Math.round(entry.contentRect.width * scale)
      const height = box ? box.blockSize : Math.round(entry.contentRect.height * scale)
      if (width === canvas.width && height === canvas.height && drawn) return
      canvas.width = Math.max(1, width)
      canvas.height = Math.max(1, height)
      drawNow()
    })
    try {
      observer.observe(canvas, { box: 'device-pixel-content-box' })
    } catch {
      observer.observe(canvas)
    }
  })()

  return {
    update(values, now = false) {
      if (!write(values)) return
      if (now) drawNow()
      else request()
    },
    dispose() {
      if (disposed) return
      disposed = true
      draw = undefined
      cancelAnimationFrame(frame)
      observer?.disconnect()
      leave?.()
      buffer?.destroy()
      configured?.unconfigure()
      giveBack(canvas)
    },
  }
}
