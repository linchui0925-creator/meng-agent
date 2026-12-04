/**
 * 状态岛 —— 顶栏右上角那一颗「梦现在怎么样」。
 *
 * 它把三件事压进一个 30px 的胶囊里:
 *   · 在不在跑 (live 光点 + 一句话)
 *   · 上下文还剩多少 (小环, 等级色)
 *   · 后台任务几个 (dock 计数, 完成时会有东西飞进来)
 *
 * 悬停展开面板, 里面是**能动手**的: 上下文环的明细 + 「立即整理上下文」。
 *
 * ── 为什么值得单独一个组件 ──
 * 顶栏原来只有一行灰字「已连接」。用户真正会问的是「它还在跑吗 / 上下文还够吗 /
 * 后台任务完了没」, 这三个问题各有一个入口就散了; 收进一个岛之后, 悬停一次全看到。
 *
 * ── 三条动效规矩 (来自 agent-hud 的做法) ──
 *   1. 呼吸只改 opacity —— 合成器执行, 主线程再忙也不掉帧。
 *   2. 光晕只在**值变了**的时候重画一帧 (脏值重绘); 没 WebGPU 就用同形的 CPU 兜底。
 *   3. 闪段用 CSS @keyframes, 不用 element.animate() —— WebKit 不释放跑过脚本动画的元素。
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'

import {
  MAX_RING_ITEMS,
  alertSpan,
  arcPath,
  flashAnimation,
  flashMask,
  paintStaticRim,
  ringArcs,
  simpleRingSpec,
  startGpuPaint,
  useGlowBreath,
  useHoverMachine,
  useReducedMotion,
  type GpuPaint,
  type RingArc,
} from '@meng/ui'
import type { MemoryStatus } from '@meng/loop'
import type { ConnectionState } from '@meng/transport'

import { connectionText, type ContextCompactResult, type ContextTokenUsage } from './layout.ts'
import type { JobRow } from './conversation.ts'
import { cacheUsageText } from './contextUsage.ts'
import { ensureMotionKeyframes } from './motion-css.ts'
import { LEVEL_LABEL, formatTokens, levelFill, levelOf, levelText, type Level } from './levels.ts'
import type { ResolvedTheme } from '../theme.ts'
import styles from './StatusIsland.module.css'

ensureMotionKeyframes()

/** 光晕向外铺多远 (CSS px), 以及画布比岛大一圈多少 —— GPU 与 CPU 两边共用。 */
const RANGE = 12
const PAD = 10
const PANEL_WIDTH = 320

/**
 * 光晕的 WGSL 画函数。几何与 `paintStaticRim` **逐字同形** (同一个圆角矩形有符号距离
 * + 同一条二次衰减), 所以兜底切换时用户看不到跳变。
 *
 * 数字与颜色都在 device px 里 —— 着色器拿到的 uv 是像素坐标。
 */
const RIM_PAINT = /* wgsl */ `
  let px = uv * paintUniforms.resolution;
  let x = px.x - padX;
  let y = px.y - padY;
  let r = min(radius, min(boxW * 0.5, boxH * 0.5));
  let q = abs(vec2f(x - boxW * 0.5, y - boxH * 0.5)) - vec2f(boxW * 0.5 - r, boxH * 0.5 - r);
  let d = length(max(q, vec2f(0.0))) + min(max(q.x, q.y), 0.0) - r;
  if (d < 0.0) { return vec4f(0.0); }
  let t = clamp(abs(d) / range, 0.0, 1.0);
  return vec4f(rimColor.rgb, rimColor.a * (1.0 - t) * (1.0 - t));
`

export interface StatusIslandProps {
  connection: ConnectionState
  /** 宿主给的一句话状态; 没有就用连接态。 */
  status?: string
  /** 这一轮正在跑。 */
  busy: boolean
  theme: ResolvedTheme
  context?: MemoryStatus
  /** 最近一轮真实用量；缓存字段只来自供应商上报。 */
  usage?: ContextTokenUsage
  /** 老内核的兼容读数。 */
  legacyContext?: { used: number; total?: number }
  contextPending?: boolean
  contextLoading?: boolean
  compact?: () => Promise<ContextCompactResult>
  jobs: JobRow[]
  toolCount: number
  /** 有事要用户看一眼 (挂起的问题 / 提示)。 */
  needsAttention?: boolean
  /** 跨会话待处理数量；有值时不只闪一下，还能点进去。 */
  attentionCount?: number
  onAttention?: () => void
}

interface RingItem {
  key: string
  name: string
  percent: number
  level: Level
}

export function StatusIsland({
  connection,
  status,
  busy,
  theme,
  context,
  usage,
  legacyContext,
  contextPending = false,
  contextLoading = false,
  compact,
  jobs,
  toolCount,
  needsAttention = false,
  attentionCount = 0,
  onAttention,
}: StatusIslandProps) {
  const reduced = useReducedMotion()
  const hover = useHoverMachine({ hoverDelayMs: 120, collapseDelayMs: 260 })
  const [pinned, setPinned] = useState(false)
  const [drawn, setDrawn] = useState(false)
  const [renderer, setRenderer] = useState<'none' | 'gpu' | 'cpu'>('none')
  const [box, setBox] = useState({ width: 0, height: 0 })
  const [anchor, setAnchor] = useState<{ left: number; top: number } | null>(null)
  const [hoveredRing, setHoveredRing] = useState<number | null>(null)
  const [compacting, setCompacting] = useState(false)
  const [compactNote, setCompactNote] = useState<string>()

  const island = useRef<HTMLButtonElement | null>(null)
  const flashLayer = useRef<HTMLDivElement | null>(null)
  const cpuCanvas = useRef<HTMLCanvasElement | null>(null)
  const paint = useRef<GpuPaint | null>(null)
  const rimColor = useRef('rgb(0 0 0)')
  const breath = useGlowBreath(busy && !reduced, drawn, 0.5, 3)

  /* ── 读数 ── */
  const used = context?.usedTokens ?? legacyContext?.used ?? 0
  const window_ = context?.contextWindow ?? legacyContext?.total
  const percent = window_ !== undefined && window_ > 0 ? Math.min(100, Math.round((used / window_) * 100)) : undefined
  const threshold = context?.thresholdTokens
  const thresholdPercent =
    threshold !== undefined && threshold > 0 ? Math.min(100, Math.round((used / threshold) * 100)) : undefined
  const unavailable = contextPending || contextLoading
  const level = levelOf(percent ?? 0)
  const cache = cacheUsageText(usage)
  const runningJobs = jobs.filter((job) => job.status === 'running').length

  const items = useMemo<RingItem[]>(() => {
    const next: RingItem[] = []
    if (percent !== undefined) {
      next.push({ key: 'context', name: '上下文占用', percent, level })
    }
    if (thresholdPercent !== undefined) {
      next.push({ key: 'threshold', name: '距自动整理', percent: thresholdPercent, level: levelOf(thresholdPercent) })
    }
    return next.slice(0, MAX_RING_ITEMS)
  }, [percent, thresholdPercent, level])

  /* 面板只画一条主环。第二项仍在图例里，但不再叠一圈粗线抢读数。 */
  const dialArc = useMemo(() => ringArcs('rings', 1, simpleRingSpec(72, 6))[0], [])
  const markArcs = useMemo(() => ringArcs('rings', 1, simpleRingSpec(18, 3)), [])

  const stateLabel = connection !== 'online' ? connectionText(connection) : busy ? '运行中' : '待命'
  const percentLabel = unavailable ? '…' : percent === undefined ? undefined : `${percent}%`
  const attentionLabel = attentionCount > 0 ? ` · 待处理 ${attentionCount}` : ''
  const name = percentLabel === undefined ? `${stateLabel}${attentionLabel}` : `${stateLabel} · 上下文 ${percentLabel}${attentionLabel}`

  /* ── 尺寸: 光晕与闪段都按岛的实测尺寸画 ── */
  useLayoutEffect(() => {
    const element = island.current
    if (!element) return
    const measure = (): void => setBox({ width: element.offsetWidth, height: element.offsetHeight })
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  /* ── 颜色: 着色器/画布要的是解析后的 rgb, 不是 var() ── */
  useEffect(() => {
    const element = island.current
    if (!element) return
    const probe = document.createElement('span')
    probe.style.color = levelFill(level)
    probe.style.position = 'absolute'
    probe.style.opacity = '0'
    probe.style.pointerEvents = 'none'
    element.append(probe)
    const resolved = getComputedStyle(probe).color
    probe.remove()
    if (resolved === rimColor.current) return
    rimColor.current = resolved
    paint.current?.update({ rimColor: resolved }, true)
    // theme / level 变了才重解析; box 只是为了让首帧拿到尺寸后再解析一次。
  }, [level, theme, box.width, box.height])

  /* ── GPU 光晕: 只在值变了时重画一帧 ── */
  useEffect(() => {
    const host = breath.current
    if (!host || box.width === 0 || reduced) return
    let alive = true
    const scale = window.devicePixelRatio || 1
    const instance = startGpuPaint({
      host,
      numbers: ['boxW', 'boxH', 'radius', 'range', 'padX', 'padY'],
      colors: ['rimColor'],
      paint: RIM_PAINT,
      values: {
        boxW: box.width * scale,
        boxH: box.height * scale,
        radius: (box.height / 2) * scale,
        range: RANGE * scale,
        padX: PAD * scale,
        padY: PAD * scale,
        rimColor: rimColor.current,
      },
      onReady: () => {
        if (!alive) return
        setRenderer('gpu')
        setDrawn(true)
      },
      onUnavailable: () => {
        if (!alive) return
        instance.dispose()
        paint.current = null
        setRenderer('cpu')
      },
    })
    paint.current = instance
    return () => {
      alive = false
      instance.dispose()
      paint.current = null
    }
    // box / reduced 变化才重开; 颜色走 update, 不重开 (重开要重新编译 pipeline)。
  }, [box.width, box.height, reduced, breath])

  /* ── CPU 兜底: 同一条轮廓、同一条衰减 ── */
  useEffect(() => {
    const canvas = cpuCanvas.current
    if (!canvas || box.width === 0 || renderer === 'gpu') return
    const scale = window.devicePixelRatio || 1
    canvas.width = Math.max(1, Math.round((box.width + PAD * 2) * scale))
    canvas.height = Math.max(1, Math.round((box.height + PAD * 2) * scale))
    paintStaticRim(canvas, {
      width: box.width,
      height: box.height,
      radius: box.height / 2,
      range: RANGE,
      color: rimColor.current,
      outwardOnly: true,
      offsetX: PAD,
      offsetY: PAD,
    })
    setDrawn(true)
  }, [box.width, box.height, renderer, reduced])

  /* ── 告警闪段 ── */
  const fire = useCallback(
    (warning: boolean) => {
      const element = flashLayer.current
      if (!element || box.width === 0) return
      element.style.setProperty('--flash', warning ? levelFill('warning') : 'var(--meng-alias-accent)')
      const mask = flashMask(alertSpan(0, 1), box.width, PAD)
      element.style.setProperty('mask-image', mask ?? '')
      element.style.setProperty('-webkit-mask-image', mask ?? '')
      element.style.animation = 'none'
      void element.offsetWidth
      element.style.animation = flashAnimation(warning, reduced)
    },
    [box.width, reduced],
  )

  const attentionSeen = useRef(false)
  useEffect(() => {
    if (needsAttention && !attentionSeen.current) fire(true)
    attentionSeen.current = needsAttention
  }, [needsAttention, fire])

  const settledSeen = useRef(0)
  const settled = jobs.filter((job) => job.status !== 'running').length
  useEffect(() => {
    if (settled > settledSeen.current) fire(false)
    settledSeen.current = settled
  }, [settled, fire])

  /* ── 悬停面板: 可打断的开合 + 点击钉住 ── */
  useEffect(() => {
    if (!pinned) return
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      setPinned(false)
      hover.collapse()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [pinned, hover.collapse])

  useLayoutEffect(() => {
    if (!hover.open) {
      setAnchor(null)
      return
    }
    const element = island.current
    if (!element) return
    const place = (): void => {
      const rect = element.getBoundingClientRect()
      setAnchor({ left: rect.right, top: rect.bottom + 10 })
    }
    place()
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    return () => {
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', place, true)
    }
  }, [hover.open])

  const togglePin = (): void => {
    if (pinned) {
      setPinned(false)
      hover.collapse()
      return
    }
    setPinned(true)
    hover.forceOpen()
  }

  const runCompact = async (): Promise<void> => {
    if (compacting || compact === undefined) return
    setCompacting(true)
    setCompactNote(undefined)
    try {
      const result = await compact()
      setCompactNote(
        result.compacted
          ? `已整理：${formatTokens(result.beforeTokens ?? 0)} → ${formatTokens(result.afterTokens ?? 0)}`
          : (result.reason ?? '这次没有产生压缩。'),
      )
    } catch (error) {
      setCompactNote(error instanceof Error ? error.message : String(error))
    } finally {
      setCompacting(false)
    }
  }

  const panelLeft =
    anchor === null
      ? 0
      : Math.max(8, Math.min(anchor.left - PANEL_WIDTH, window.innerWidth - PANEL_WIDTH - 8))

  return (
    <div
      className={styles.wrap}
      data-status-island=""
      onPointerEnter={hover.enter}
      onPointerLeave={hover.leave}
    >
      <div className={styles.rim} aria-hidden="true">
        <div className={styles.breath} ref={breath}>
          <canvas
            ref={cpuCanvas}
            className={styles.rimCanvas}
            data-hidden={renderer === 'gpu' ? '' : undefined}
          />
        </div>
      </div>
      <div className={styles.flash} ref={flashLayer} aria-hidden="true" />

      <button
        type="button"
        ref={island}
        className={styles.island}
        data-level={level}
        aria-expanded={hover.open}
        aria-label={`${name}${jobs.length > 0 ? `，${runningJobs} 个后台任务在跑` : ''}`}
        data-needs-attention={needsAttention ? '' : undefined}
        onClick={needsAttention && onAttention !== undefined ? onAttention : togglePin}
      >
        <i className={styles.dot} data-idle={busy && connection === 'online' ? undefined : ''} aria-hidden="true" />
        <span className={styles.name}>{name}</span>
        {items.length > 0 && (
          <span className={styles.marks} aria-hidden="true">
            {items.map((item, index) => (
              <Ring
                key={item.key}
                size={18}
                arc={markArcs[0]!}
                percent={item.percent}
                level={item.level}
                title={item.name}
                dimmed={false}
                index={index}
              />
            ))}
          </span>
        )}
        {jobs.length > 0 && (
          <span className={styles.dock} data-status-dock="" title={`${runningJobs} 个后台任务在跑`}>
            {runningJobs}
          </span>
        )}
      </button>

      {hover.open && anchor !== null && typeof document !== 'undefined'
        ? createPortal(
            <div
              className={styles.panel}
              data-open=""
              role="dialog"
              aria-label="梦的状态"
              style={{ left: `${panelLeft}px`, top: `${anchor.top}px` }}
              onPointerEnter={hover.enter}
              onPointerLeave={hover.leave}
            >
              <div className={styles.head}>
                <strong>{stateLabel}</strong>
                <span>{status ?? connectionText(connection)}</span>
              </div>

              <div className={styles.card}>
                {items.length > 0 ? (
                  <div className={styles.ringsRow}>
                    <div
                      className={styles.dial}
                      data-focused={hoveredRing !== null ? '' : undefined}
                      data-level={level}
                      style={{ '--level': levelFill(level) } as CSSProperties}
                    >
                      <svg width={72} height={72} viewBox="0 0 72 72" aria-hidden="true">
                        {dialArc !== undefined && (
                          <Ring
                            size={72}
                            arc={dialArc}
                            percent={percent ?? 0}
                            level={level}
                            dimmed={false}
                            index={0}
                          />
                        )}
                      </svg>
                      <span className={styles.dialReadout}>
                        <b>{unavailable ? '…' : percent ?? '—'}</b>
                        {!unavailable && percent !== undefined && <i>%</i>}
                      </span>
                    </div>
                    <div className={styles.legend}>
                      {items.map((item, index) => (
                        <div
                          key={item.key}
                          className={styles.legendRow}
                          data-active={hoveredRing === index ? '' : undefined}
                          onPointerEnter={() => setHoveredRing(index)}
                          onPointerLeave={() => setHoveredRing(null)}
                        >
                          <i className={styles.swatch} style={{ background: levelFill(item.level) }} aria-hidden="true" />
                          <span>{item.name}</span>
                          <b>{item.percent}%</b>
                        </div>
                      ))}
                      <p className={styles.levelNote} style={{ color: levelText(level) }}>
                        {LEVEL_LABEL[level]}
                        {window_ !== undefined ? ` · ${formatTokens(used)} / ${formatTokens(window_)}` : ''}
                      </p>
                    </div>
                  </div>
                ) : (
                  <p className={styles.empty}>
                    {contextPending
                      ? '发送第一条消息后才会统计上下文。'
                      : '模型没有报告上下文窗口，只能显示当前估算长度。'}
                  </p>
                )}
              </div>

              <dl className={styles.facts}>
                <div>
                  <dt>自动阈值</dt>
                  <dd>{threshold === undefined ? '未知' : formatTokens(threshold)}</dd>
                </div>
                <div>
                  <dt>保留最近</dt>
                  <dd>{context === undefined ? '未知' : `${Math.round(context.retainRatio * 100)}%`}</dd>
                </div>
                <div>
                  <dt>已整理</dt>
                  <dd>{context === undefined ? '0' : `${context.compactionCount} 次`}</dd>
                </div>
                <div>
                  <dt>后台任务</dt>
                  <dd>{runningJobs > 0 ? `${runningJobs} 在跑` : jobs.length > 0 ? '已落定' : '无'}</dd>
                </div>
                <div>
                  <dt>可用工具</dt>
                  <dd>{toolCount}</dd>
                </div>
                {cache !== undefined && (
                  <div className={styles.cacheFact} data-status-cache="">
                    <dt>最近一轮缓存</dt>
                    <dd>{cache}</dd>
                  </div>
                )}
              </dl>

              {compactNote !== undefined && (
                <p className={styles.note} role="status">
                  {compactNote}
                </p>
              )}
              {context !== undefined && !context.canCompact && context.reason !== undefined && (
                <p className={styles.note}>{context.reason}</p>
              )}

              <div className={styles.foot}>
                <button
                  type="button"
                  className={styles.primary}
                  data-status-compact=""
                  disabled={compacting || compact === undefined || context?.canCompact === false}
                  onClick={() => void runCompact()}
                >
                  {compacting ? '正在整理…' : '立即整理上下文'}
                </button>
                <button
                  type="button"
                  className={styles.ghost}
                  onClick={() => {
                    setPinned(false)
                    hover.collapse()
                  }}
                >
                  收起
                </button>
              </div>
            </div>,
            document.body,
          )
        : null}
    </div>
  )
}

/**
 * 一条环: 轨道 + 按百分比描出来的弧。
 *
 * 描线用 `pathLength=1` + `stroke-dashoffset`, 于是「画到百分之几」只是一个数字,
 * 不需要为每个百分比重算 path; 过渡也只动这一个属性。
 */
function Ring({
  size,
  arc,
  percent,
  level,
  dimmed,
  index,
  title,
}: {
  size: number
  arc: RingArc
  percent: number
  level: Level
  dimmed: boolean
  index: number
  title?: string
}) {
  const center = size / 2
  const path = arcPath(center, arc, 0, 360)
  if (path === '') return null
  const normalized = Math.min(100, Math.max(0, percent))
  const angle = (normalized / 100) * Math.PI * 2
  const knob = size >= 40 && normalized > 0
    ? {
        cx: center + Math.sin(angle) * arc.radius,
        cy: center - Math.cos(angle) * arc.radius,
      }
    : undefined
  return (
    <g data-ring={index} data-dimmed={dimmed ? '' : undefined}>
      {title !== undefined && <title>{title}</title>}
      <path className={styles.ringTrack} d={path} strokeWidth={arc.width} />
      {size >= 40 && (
        <path
          className={styles.ringHalo}
          d={path}
          pathLength={1}
          strokeDasharray={1}
          strokeDashoffset={1 - normalized / 100}
          style={{ '--level': levelFill(level), strokeWidth: arc.width + 5 } as CSSProperties}
        />
      )}
      <path
        className={styles.ringArc}
        d={path}
        strokeWidth={arc.width}
        pathLength={1}
        strokeLinecap="round"
        style={
          {
            '--off': 1 - normalized / 100,
            '--level': levelFill(level),
          } as CSSProperties
        }
      />
      {knob !== undefined && (
        <circle
          className={styles.ringKnob}
          cx={knob.cx}
          cy={knob.cy}
          r={Math.max(2, arc.width * 0.34)}
          style={{ fill: levelFill(level) }}
        />
      )}
    </g>
  )
}
