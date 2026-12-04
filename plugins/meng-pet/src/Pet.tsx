/**
 * 桌宠本体 —— 小梦。
 *
 * 纯展示 + 一点本地交互。它**不认识 Dream 的任何东西**, 也不碰 transport:
 * 「模型说了什么」由 client-entry 翻译成 props 传进来。
 *
 * 这样分的理由: 这个文件能单独渲染 (脱离插件壳也能看),
 * 而「模型 → 桌宠」那条链上所有 Dream 知识都留在 client-entry 里。
 * 加一句话不会波及这个文件, 反过来也是。
 */

import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'

/** 一句话。id 用来区分「同文重复」—— 两句一模一样的话不该互相顶掉。 */
export interface Speech {
  id: number
  text: string
}

export interface PetProps {
  /** 当前要显示的话。没有就不画气泡。 */
  speech?: Speech | null
  /** 气泡该消失时 (自动超时或被点掉) */
  onDismiss?: (id: number) => void
  /** 被戳了一下 —— 说什么由宿主决定 */
  onPoke?: () => void
}

interface Point {
  x: number
  y: number
}

/** 桌宠的边长。位置按左上角算, 拖动与边界都按这个尺寸夹。 */
const SIZE = 96

/** 位置存本地 —— 桌宠该记得自己昨天待在哪。 */
const STORE_KEY = 'meng.pet.position'

/**
 * 桌宠说给自己听的几句话。
 *
 * 戳一下要有反应, 但**不能每次都一样** —— 固定台词会让桌宠立刻变成一个按钮。
 */
const IDLE_LINES = [
  '在的在的。',
  '嗯？我在听。',
  '这一段我记下了。',
  '要不要我陪你想想到哪儿了？',
  '刚才那句我不太确定，要不要再说一遍？',
  '我在这儿待着呢，不急。',
  '外面风有点凉。',
]

function defaultPoint(): Point {
  if (typeof window === 'undefined') return { x: 0, y: 0 }
  return {
    x: Math.max(0, window.innerWidth - SIZE - 24),
    y: Math.max(0, window.innerHeight - SIZE - 24),
  }
}

/** 把位置夹回视口内。窗口缩了、屏幕换了, 桌宠不该被留在外面。 */
function clamp(point: Point): Point {
  const w = typeof window === 'undefined' ? SIZE : window.innerWidth
  const h = typeof window === 'undefined' ? SIZE : window.innerHeight
  return {
    x: Math.min(Math.max(0, point.x), Math.max(0, w - SIZE)),
    y: Math.min(Math.max(0, point.y), Math.max(0, h - SIZE)),
  }
}

/**
 * 读上次的位置。
 *
 * 存坏了 (手工改过、换了版本) 一律回落到默认位 —— 桌宠消失在视口外比位置不理想更糟。
 */
function loadPoint(): Point {
  const fallback = defaultPoint()
  try {
    const raw = window.localStorage.getItem(STORE_KEY)
    if (!raw) return fallback
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) return fallback
    const record = parsed as { x?: unknown; y?: unknown }
    if (typeof record.x !== 'number' || typeof record.y !== 'number') return fallback
    if (!Number.isFinite(record.x) || !Number.isFinite(record.y)) return fallback
    return clamp({ x: record.x, y: record.y })
  } catch {
    return fallback
  }
}

function savePoint(point: Point): void {
  try {
    window.localStorage.setItem(STORE_KEY, JSON.stringify(point))
  } catch {
    // 存不下就算了, 本次会话仍然生效
  }
}

/** 随机一句闲话。 */
export function idleLine(): string {
  const index = Math.floor(Math.random() * IDLE_LINES.length)
  return IDLE_LINES[index] ?? IDLE_LINES[0] ?? '在的。'
}

interface DragState {
  pointerId: number
  /** 指针与桌宠左上角的偏移 —— 拖动时不能跳到指针下面去 */
  dx: number
  dy: number
  startX: number
  startY: number
  moved: boolean
}

export function Pet({ speech, onDismiss, onPoke }: PetProps) {
  const [point, setPoint] = useState<Point | null>(null)
  const [blink, setBlink] = useState(false)
  const [dragging, setDragging] = useState(false)
  const dragRef = useRef<DragState | null>(null)

  /* 位置: 挂载时读一次, 之后由用户拖 */
  useEffect(() => {
    setPoint(loadPoint())
    const onResize = (): void => setPoint((current) => (current ? clamp(current) : current))
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  /**
   * 眨眼。
   *
   * 间隔**随机** —— 固定间隔会被看出规律, 桌宠立刻显得机械。
   */
  useEffect(() => {
    let openTimer = 0
    let closeTimer = 0
    const schedule = (): void => {
      openTimer = window.setTimeout(() => {
        setBlink(true)
        closeTimer = window.setTimeout(() => setBlink(false), 130)
        schedule()
      }, 2600 + Math.random() * 3400)
    }
    schedule()
    return () => {
      window.clearTimeout(openTimer)
      window.clearTimeout(closeTimer)
    }
  }, [])

  const onPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return
      const origin = point ?? defaultPoint()
      event.currentTarget.setPointerCapture(event.pointerId)
      dragRef.current = {
        pointerId: event.pointerId,
        dx: event.clientX - origin.x,
        dy: event.clientY - origin.y,
        startX: event.clientX,
        startY: event.clientY,
        moved: false,
      }
      setDragging(true)
    },
    [point],
  )

  const onPointerMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    if (!drag.moved) {
      const distance = Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY)
      // 4px 之内算点击 —— 手抖不该被当成拖
      if (distance > 4) drag.moved = true
    }
    setPoint(clamp({ x: event.clientX - drag.dx, y: event.clientY - drag.dy }))
  }, [])

  const onPointerUp = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current
      dragRef.current = null
      setDragging(false)
      if (!drag || drag.pointerId !== event.pointerId) return
      if (drag.moved) {
        setPoint((current) => {
          if (current) savePoint(current)
          return current
        })
        return
      }
      // 没拖动 = 戳了一下
      onPoke?.()
    },
    [onPoke],
  )

  const speaking = speech !== null && speech !== undefined

  return (
    <div className="meng-pet-layer">
      <div
        className="meng-pet"
        data-dragging={dragging ? 'true' : 'false'}
        style={point ? { left: `${point.x}px`, top: `${point.y}px` } : { right: '24px', bottom: '24px' }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        role="button"
        tabIndex={0}
        aria-label="桌宠"
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            onPoke?.()
          }
        }}
      >
        {speaking && (
          <div
            className="meng-pet__bubble"
            role="status"
            onClick={() => onDismiss?.(speech.id)}
          >
            {speech.text}
          </div>
        )}
        <div className="meng-pet__art">
          <svg viewBox="0 0 96 96" width={SIZE} height={SIZE} aria-hidden="true">
            <path
              className="meng-pet__body"
              d="M48 10c-8 0-15 4-18 11-10 1-17 9-17 19 0 5 2 10 5 13-4 4-6 9-6 15 0 15 16 25 36 25s36-10 36-25c0-6-2-11-6-15 3-3 5-8 5-13 0-10-7-18-17-19-3-7-10-11-18-11z"
            />
            <path className="meng-pet__tuft" d="M48 10c0-4 2-7 6-8-1 4-1 7-1 9z" />
            <g className="meng-pet__eyes">
              <ellipse className="meng-pet__eye" cx="37" cy="45" rx="4" ry={blink ? 0.8 : 5} />
              <ellipse className="meng-pet__eye" cx="59" cy="45" rx="4" ry={blink ? 0.8 : 5} />
            </g>
            {speaking ? (
              <ellipse className="meng-pet__mouth" cx="48" cy="60" rx="4.5" ry="5.5" />
            ) : (
              <path className="meng-pet__mouth" d="M43 60c2 2.6 8 2.6 10 0" />
            )}
            <circle className="meng-pet__cheek" cx="27" cy="55" r="3.5" />
            <circle className="meng-pet__cheek" cx="69" cy="55" r="3.5" />
          </svg>
        </div>
      </div>
    </div>
  )
}
