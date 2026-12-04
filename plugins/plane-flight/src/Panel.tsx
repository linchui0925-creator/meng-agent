/**
 * 飞机动画 —— 挂在 shell.overlay 的纯展示组件。
 *
 * 它不发明任何下行事件，也不碰 transport：所有状态都从宿主传进来的
 * LayoutApi 推导（quick reference §UI slots / Reacting to input and model output）：
 *   - 用户在打字     → composer.value !== ''
 *   - 一轮开始       → composer.busy 上升沿
 *   - 一轮结束       → composer.busy 下降沿
 *   - 用户消息落点   → messages 里最后一条 role=user 的 id → [data-message-id]
 *   - 模型输出落点   → [data-message-role="assistant"] 最后一行（流式长高，跟随）
 *
 * 状态机：
 *   cruise(巡航) → typing(输入中盘旋) → aiming(准备发射) → firing(发射弹药/伴飞)
 *              → output(在输出文字上方盘旋自转 + 定期掠过点亮) → cruise
 *
 * output 阶段是"梦正在干活"：飞机绕着最后一行文字盘旋自转，每隔一会儿低空掠过，
 * 撒下几点微光把字"擦亮"（不是轰炸自己人）。一轮最多掠 3 次，避免动效疲劳。
 *
 * 坐标只取稳定锚点（[data-meng-composer] / [data-meng-thread] /
 * [data-message-role] / [data-message-id]），不读 CSS Module 类名（那些是 hash 过的）。
 * 飞机用 position:fixed 的浮层，不受会话区滚动裁剪影响。
 */

import { useEffect, useRef, useState } from 'react'

type Phase = 'cruise' | 'typing' | 'aiming' | 'firing' | 'output'

interface Point {
  x: number
  y: number
}

interface Bullet {
  id: number
  from: Point
  to: Point
  landed: boolean
}

/** 掠过时撒下的微光，落在最后一行文字附近。 */
interface Spark {
  id: number
  x: number
  y: number
}

interface MsgLike {
  id?: string
  role?: string
  status?: string
}

interface ComposerLike {
  value?: string
  busy?: boolean
}

/** shell.overlay 收到的 LayoutApi —— 只声明用到的字段，结构类型不与宿主耦合。 */
interface LayoutApiLike {
  composer?: ComposerLike
  messages?: MsgLike[]
  sessionId?: string
}

/** 弹药飞行时长，与 panel.css 的 .pf-bullet transition 保持一致。 */
const BULLET_MS = 360
/** 蓄力时长，与 .pf-plane--aiming 动画节奏对齐。 */
const AIM_MS = 260
/** 一轮结束后在输出位置停留多久再回巡航。 */
const OUTPUT_HOLD_MS = 520
/** 输出阶段第一次掠过的延迟，之后按 SWEEP_GAP_MS 重复。 */
const SWEEP_FIRST_MS = 700
const SWEEP_GAP_MS = 1200
/** 一轮输出最多掠过几次。 */
const SWEEP_MAX = 3

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined') return false
  if (document.documentElement.getAttribute('data-motion') === 'reduced') return true
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true
}

function centerOf(el: Element | null, dx = 0, dy = 0): Point | null {
  if (!el) return null
  const r = el.getBoundingClientRect()
  return { x: r.left + r.width / 2 + dx, y: r.top + r.height / 2 + dy }
}

function byId(id: string | undefined): Element | null {
  if (!id) return null
  try {
    return document.querySelector(`[data-message-id="${CSS.escape(id)}"]`)
  } catch {
    return null
  }
}

export function Panel(api: LayoutApiLike) {
  const busy = api.composer?.busy === true
  const value = api.composer?.value ?? ''
  const messages = api.messages ?? []
  const sessionId = api.sessionId

  const [phase, setPhase] = useState<Phase>('cruise')
  const [plane, setPlane] = useState<Point | null>(null)
  const [bullet, setBullet] = useState<Bullet | null>(null)
  const [sparks, setSparks] = useState<Spark[]>([])
  const [sweeping, setSweeping] = useState(false)

  const timers = useRef<number[]>([])
  const rafs = useRef<number[]>([])
  const sweepTimers = useRef<number[]>([])
  const seq = useRef(0)
  const sweepCount = useRef(0)
  const phaseRef = useRef<Phase>('cruise')
  const prev = useRef({ busy: false, sessionId })

  const lastUser = messages.findLast((m) => m.role === 'user')
  const lastAssistant = messages.findLast((m) => m.role === 'assistant')

  const setPhaseBoth = (p: Phase) => {
    phaseRef.current = p
    setPhase(p)
  }

  const clearTimers = () => {
    for (const t of timers.current) window.clearTimeout(t)
    timers.current = []
    for (const r of rafs.current) window.cancelAnimationFrame(r)
    rafs.current = []
  }

  // 锚点计算：读 DOM 的 viewport 坐标，fixed 定位直接用。
  const cruisePoint = (): Point => {
    const thread = document.querySelector('[data-meng-thread]')
    if (thread) {
      const r = thread.getBoundingClientRect()
      return { x: r.left + r.width / 2, y: Math.max(48, r.top + 30) }
    }
    return { x: window.innerWidth / 2, y: Math.max(48, window.innerHeight * 0.16) }
  }
  const overComposer = (): Point =>
    centerOf(document.querySelector('[data-meng-composer]'), 0, -40) ?? cruisePoint()
  const overUser = (): Point =>
    centerOf(byId(lastUser?.id), -36, 0) ?? overComposer()

  /**
   * 输出落点 = 最后一条 assistant 消息的右下角附近（流式输出时最后一行就在底部）。
   * 每次调用都实时读 DOM，所以消息往下长、会话滚动时都能跟上。
   * y 夹在消息自身范围内，并避开底部输入框。
   */
  const overLastLine = (): Point => {
    const rows = document.querySelectorAll('[data-message-role="assistant"]')
    const el: Element | null = rows.length ? rows[rows.length - 1]! : byId(lastAssistant?.id)
    if (!el) return cruisePoint()
    const r = el.getBoundingClientRect()
    return {
      x: Math.min(r.right - 22, r.left + r.width * 0.72),
      y: Math.min(Math.max(r.top + 20, r.bottom - 40), window.innerHeight - 150),
    }
  }

  // 挂载即巡航； resize / 会话区滚动时，按当前阶段重新贴锚点。
  useEffect(() => {
    setPlane(cruisePoint())
    const reflow = () => {
      const p = phaseRef.current
      if (p === 'typing' || p === 'aiming' || p === 'cruise') {
        setPlane(p === 'cruise' ? cruisePoint() : overComposer())
      } else if (p === 'output') {
        setPlane(overLastLine())
      }
      // firing 由 rAF 伴飞循环接管，不在这里动
    }
    window.addEventListener('resize', reflow)
    document.addEventListener('scroll', reflow, true)
    return () => {
      window.removeEventListener('resize', reflow)
      document.removeEventListener('scroll', reflow, true)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 卸载清理所有计时器 / rAF。
  useEffect(() => () => clearTimers(), [])

  // 输入阶段实时跟随：输入框因多行增高或占位变化时，飞机贴着它走。
  useEffect(() => {
    if (phase !== 'typing') return
    let raf = 0
    const follow = () => {
      setPlane((prev) => {
        const next = overComposer()
        // 只有真的挪动了才 setState，避免每帧无谓渲染
        return prev && Math.abs(prev.x - next.x) < 0.5 && Math.abs(prev.y - next.y) < 0.5
          ? prev
          : next
      })
      raf = window.requestAnimationFrame(follow)
    }
    raf = window.requestAnimationFrame(follow)
    return () => window.cancelAnimationFrame(raf)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, value])

  // 输出阶段：跟随最后一行文字 + 定期掠过点亮。
  useEffect(() => {
    if (phase !== 'output') {
      setSparks([])
      setSweeping(false)
      return
    }
    sweepCount.current = 0

    // 落点跟随：流式输出把消息越撑越高，飞机隔一小段时间跟着最后一行走。
    // 用低频定时 + 阈值，而不是每帧 rAF：后者每帧读布局，还会和 CSS 过渡打架。
    const followTimer = window.setInterval(() => {
      setPlane((prev) => {
        const next = overLastLine()
        return prev && Math.abs(prev.x - next.x) < 6 && Math.abs(prev.y - next.y) < 6
          ? prev
          : next
      })
    }, 200)

    // 开了"减少动态效果"就只保留位置跟随，不撒光、不俯冲、不盘旋（CSS 也会禁动画）。
    if (prefersReducedMotion()) {
      return () => window.clearInterval(followTimer)
    }

    // 定期掠过：一轮最多 SWEEP_MAX 次，间隔拉开，避免动效疲劳。
    const sweep = () => {
      if (phaseRef.current !== 'output' || sweepCount.current >= SWEEP_MAX) return
      sweepCount.current += 1

      setSweeping(true)
      const at = overLastLine()
      const base = ++seq.current
      const batch: Spark[] = [0, 1, 2].map((i) => ({
        id: base * 10 + i,
        x: at.x - 30 + i * 26,
        y: at.y + (i % 2 === 0 ? -6 : 4),
      }))
      setSparks(batch)

      // 俯冲动作结束
      sweepTimers.current.push(window.setTimeout(() => setSweeping(false), 360))
      // 微光淡出后回收这一批
      sweepTimers.current.push(
        window.setTimeout(
          () => setSparks((cur) => cur.filter((s) => s.id < base * 10 || s.id > base * 10 + 2)),
          900,
        ),
      )
      // 下一次掠过
      sweepTimers.current.push(window.setTimeout(sweep, SWEEP_GAP_MS))
    }
    sweepTimers.current.push(window.setTimeout(sweep, SWEEP_FIRST_MS))

    return () => {
      window.clearInterval(followTimer)
      for (const t of sweepTimers.current) window.clearTimeout(t)
      sweepTimers.current = []
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase])

  // 状态机主循环。value 变化（排队输入）不打断已在飞的发射序列：
  // 只要 busy 仍为 true，上升沿分支不会重入，序列靠 timers 自己推进。
  useEffect(() => {
    const p = prev.current

    if (p.sessionId !== sessionId) {
      p.sessionId = sessionId
      p.busy = busy
      clearTimers()
      setBullet(null)
      setSparks([])
      setPhaseBoth('cruise')
      setPlane(cruisePoint())
      return
    }

    if (busy && !p.busy) {
      // 发送瞬间：蓄力 → 发射弹药（飞机伴飞）→ 飞到输出文字上方盘旋。
      clearTimers()
      setPhaseBoth('aiming')
      setPlane(overComposer())
      timers.current.push(
        window.setTimeout(() => {
          setPhaseBoth('firing')
          const from = overComposer()
          const to = overUser()
          const id = ++seq.current
          setBullet({ id, from, to, landed: false })

          // 双 rAF：先让浏览器把飞机/弹药画在 from，再触发到 to 的 transition。
          rafs.current.push(
            window.requestAnimationFrame(() =>
              window.requestAnimationFrame(() =>
                setBullet((b) => (b?.id === id ? { ...b, landed: true } : b)),
              ),
            ),
          )

          // 飞机沿"输入位置 → 用户消息落点"伴飞，节奏与弹药一致。
          const start = performance.now()
          const fly = (now: number) => {
            const t = Math.min(1, (now - start) / BULLET_MS)
            const ease = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2
            setPlane({ x: from.x + (to.x - from.x) * ease, y: from.y + (to.y - from.y) * ease })
            if (t < 1 && phaseRef.current === 'firing') {
              rafs.current.push(window.requestAnimationFrame(fly))
            }
          }
          rafs.current.push(window.requestAnimationFrame(fly))

          // 弹药命中后：飞机转场到输出文字上方，交给 output 阶段盘旋（时序对齐 BULLET_MS）。
          timers.current.push(
            window.setTimeout(() => {
              setPlane(overLastLine())
              setPhaseBoth('output')
            }, BULLET_MS),
          )
          // 命中特效播完回收弹药。
          timers.current.push(
            window.setTimeout(() => setBullet((b) => (b?.id === id ? null : b)), BULLET_MS + 260),
          )
        }, AIM_MS),
      )
    } else if (!busy && p.busy) {
      // 一轮结束：在输出位置稍作停留，再回巡航。
      clearTimers()
      setBullet(null)
      setPlane(overLastLine())
      setPhaseBoth('output')
      timers.current.push(
        window.setTimeout(() => {
          setPhaseBoth('cruise')
          setPlane(cruisePoint())
        }, OUTPUT_HOLD_MS),
      )
    } else if (!busy && value !== '' && phaseRef.current !== 'typing') {
      // 正在输入：飞到输入框上方盘旋。
      setPhaseBoth('typing')
      setPlane(overComposer())
    } else if (!busy && value === '' && phaseRef.current !== 'cruise' && phaseRef.current !== 'output') {
      setPhaseBoth('cruise')
      setPlane(cruisePoint())
    }

    p.busy = busy
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [busy, value, sessionId, lastUser?.id, lastAssistant?.id])

  return (
    <div className="pf-layer" aria-hidden="true">
      <div
        className="pf-anchor"
        data-flight={phase === 'firing' ? '1' : undefined}
        style={{ left: plane?.x ?? -200, top: plane?.y ?? -200 }}
      >
        <div
          className={`pf-plane pf-plane--${phase}`}
          data-sweep={sweeping ? '1' : undefined}
        >
          <svg viewBox="0 0 120 60" width="76" height="38" aria-hidden="true">
            <path className="pf-plane__tail" d="M18 30 L8 14 L17 14 L30 30 Z" />
            <path className="pf-plane__wing" d="M50 29 L40 6 L57 6 L64 29 Z" />
            <path className="pf-plane__wing" d="M50 37 L40 54 L57 54 L64 37 Z" />
            <path className="pf-plane__body" d="M8 30 Q60 26 92 30 Q108 31 117 30 L92 37 Q50 39 8 30 Z" />
            <circle className="pf-plane__prop" cx="116" cy="30" r="3.4" />
          </svg>
          <span className="pf-plane__flame" />
          <span className="pf-plane__trail" />
        </div>
      </div>

      {bullet && (
        <span
          className={`pf-bullet${bullet.landed ? ' is-landed' : ''}`}
          style={{ left: bullet.landed ? bullet.to.x : bullet.from.x, top: bullet.landed ? bullet.to.y : bullet.from.y }}
        />
      )}

      {sparks.map((s) => (
        <span key={s.id} className="pf-spark" style={{ left: s.x, top: s.y }} />
      ))}
    </div>
  )
}
