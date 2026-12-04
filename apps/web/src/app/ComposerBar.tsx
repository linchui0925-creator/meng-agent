/**
 * 输入框下面那一条：工作区 / 权限 / git ‖ ＋ / 模型 ······ 上下文。
 *
 * 全部**受控**：状态在宿主（App），这里只画和转发。理由和 `ComposerApi` 里那条一样 ——
 * 输入框是可被插件替换的，组件自己藏状态的话，换掉它就等于把这些选择一起丢了。
 *
 * ── 为什么分两组（2026-11-17 重排）──
 * 上一版是「左边三个、右边三个」，六颗胶囊平均摊在一条线上：没有分界，眼睛
 * 扫过去是一片同重量的灰字，用户原话是"挤在一起有点丑"。这一版按**语义**分组：
 *
 *   环境  工作区 · 权限 · git         "这段会话在哪儿、能干什么"
 *   ‖
 *   设置  模型                        "这一次用哪个脑子"
 *   状态  ▬ 18K / 125K                "已经花了多少"  ← 靠右，它是读数不是开关
 *
 * 组间一条 1px 竖线，组内 2px、组间 8px —— 分组靠**间距和分隔线**表达，
 * 不靠再加一层容器背景（那会让这一条比输入框还重）。
 *
 * ＋ 不在这里：它挪到了输入框最左侧（`ComposerPlus.tsx`）。它属于"往这条消息
 * 里加东西"，不属于"这段会话在什么环境里跑"。
 *
 * ── 一条贯穿全文件的规矩：**没有数据就不画** ──
 * 工作区列表、git 状态、上下文用量分别来自不同接口，老内核可能只给一部分。
 * 拿不到时这一格**直接不渲染**，而不是画一个"未连接 / 未知"的灰条：
 * 灰条会让人以为功能坏了，而它其实只是还没有数据。
 *
 * ── 默认电脑与显式工作区必须分开 ──
 * 顶栏“新会话”使用「本机电脑」默认根，不要求先选目录。只有从某个工作区的
 * `＋` 进入时，才换成那个显式目录；第一句话发出去后归属就固定下来。
 *
 * 弹层是自己写的（`Popover`），因为 `@meng/ui` 里没有 Menu/Popover —— 引一个
 * 带定位引擎的库为这六个小弹层不值当。这里只需要"贴着按钮上方、点外面关、Esc 关"。
 */

import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'

import { arcPath, ringArcs, simpleRingSpec, useHoverMachine } from '@meng/ui'

import { ChevronIcon, FolderIcon, ShieldIcon, BranchIcon } from './icons.tsx'
import { ContextPanel } from './ContextPanel.tsx'
import { PermissionWarningDialog } from './PermissionWarningDialog.tsx'
import { workspaceLabelOf, type Workspace } from './workspaces.ts'
import styles from './ComposerBar.module.css'

import type { ComposerControls, ComposerModelGroup, ComposerModelInfo } from './layout.ts'
import { levelFill, levelOf, type Level } from './levels.ts'

type Menu = 'workspace' | 'permission' | 'model' | 'effort' | 'context'

export function ComposerBar({ controls }: { controls: ComposerControls }) {
  const [open, setOpen] = useState<Menu>()
  const [fullPermissionWarning, setFullPermissionWarning] = useState(false)
  const [hoveredModel, setHoveredModel] = useState<{ group: ComposerModelGroup; model: ComposerModelInfo }>()
  const root = useRef<HTMLDivElement>(null)

  /*
    模型信息卡用「可打断的悬停开合」而不是 :hover / 立即显示:
      · 鼠标从列表滑到卡片中间有空隙, :hover 会在那一瞬间判成移出, 卡片闪一下又收回去;
      · 菜单刚展开时鼠标可能正好落在某一项上 —— 120ms 的打开延迟就是「用户是不是真的想看」的判据,
        原来那个 80ms 的 hoverArmed 开关做的是同一件事, 现在由状态机统一管 (还能被打断)。
  */
  const hover = useHoverMachine({ hoverDelayMs: 120, collapseDelayMs: 260 })

  // 菜单关掉时把卡片一起收掉, 否则会留下一张指着已经不存在的列表的卡。
  useEffect(() => {
    if (open !== 'model') hover.collapse()
  }, [open, hover.collapse])

  // 面板收起的同一帧把选中的模型也清掉 —— 卡片不该留着上一条的数据等下一次展开。
  useEffect(() => {
    if (!hover.open) setHoveredModel(undefined)
  }, [hover.open])

  // 点外面 / Esc 关。挂在 document 上而不是 onBlur: 弹层里的按钮点下去时
  // 输入框会先失焦，用 blur 关会在点击生效之前就把它卸掉
  useEffect(() => {
    if (open === undefined) return
    const onDown = (e: MouseEvent): void => {
      if (root.current !== null && !root.current.contains(e.target as Node)) setOpen(undefined)
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setOpen(undefined)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  const toggle = (menu: Menu): void => setOpen((cur) => (cur === menu ? undefined : menu))

  const workspaceLabel = workspaceLabelOf(controls.workspaceId, controls.workspaces)
  const permissionLabel =
    controls.permissionOptions.find((o) => o.value === controls.permission)?.label ?? controls.permission

  const showWorkspace = controls.canPickWorkspace
  const showPermission = controls.permissionOptions.length > 0
  const showModel = controls.models.length > 0
  // 兼容还没有 modelGroups 的老 composer 插件：把扁平列表当成一个兜底组。
  const modelGroups: ComposerModelGroup[] = controls.modelGroups ?? [{
    id: 'default',
    name: '可用模型',
    models: controls.models.map((id) => ({ id })),
  }]
  // 空组会留下一条悬空的分隔线，所以"有没有内容"要先算出来
  const showEnv = showWorkspace || showPermission || controls.git !== undefined
  const showTail = controls.contextStatus !== undefined || controls.context !== undefined || controls.contextPending === true || controls.contextLoading === true

  return (
    <div className={styles.bar} ref={root} data-composer-bar="">
      <div className={styles.group} data-group="env">
        {showWorkspace && (
          <span className={styles.anchor}>
            <Chip
              icon={<FolderIcon />}
              label={workspaceLabel}
              active={open === 'workspace'}
              onClick={() => toggle('workspace')}
              data-chip="workspace"
              title="这段会话在哪个目录里跑（开始对话后不能再改）"
            />
            {open === 'workspace' && (
              <Popover>
                <WorkspaceMenu
                  controls={controls}
                  onPick={(id) => (controls.setWorkspace(id), setOpen(undefined))}
                  onClose={() => setOpen(undefined)}
                />
              </Popover>
            )}
          </span>
        )}

        {showPermission && (
          <span className={styles.anchor}>
            <Chip
              icon={<ShieldIcon />}
              label={permissionLabel}
              active={open === 'permission'}
              onClick={() => toggle('permission')}
              data-chip="permission"
              title="危险操作要问、还是直接放行"
            />
            {open === 'permission' && (
              <Popover>
                <div className={styles.menu} role="menu" data-menu="permission">
                  {controls.permissionOptions.map((o) => (
                    <button
                      key={o.value}
                      type="button"
                      role="menuitemradio"
                      aria-checked={o.value === controls.permission}
                      className={styles.menuItem}
                      data-permission={o.value}
                      onClick={() => {
                        if (o.value === 'full') {
                          setOpen(undefined)
                          setFullPermissionWarning(true)
                          return
                        }
                        controls.setPermission(o.value)
                        setOpen(undefined)
                      }}
                    >
                      <span className={styles.check}>{o.value === controls.permission ? '✓' : ''}</span>
                      {o.label}
                    </button>
                  ))}
                  <p className={styles.menuNote}>改的是全局设置，下一次工具调用生效。</p>
                </div>
              </Popover>
            )}
          </span>
        )}

        {controls.git !== undefined && (
          <span className={styles.git} data-git={controls.git.dirty ? 'dirty' : 'clean'} title="工作区目录的 git 状态">
            <BranchIcon />
            <span className={styles.gitName}>{controls.git.branch ?? 'git'}</span>
            {controls.git.dirty === true && <span className={styles.gitDirty} title="有未提交的改动" />}
          </span>
        )}
      </div>


      {/* 顺序: 环境 → 模型/思考 → 上下文读数 → 发送。模型属于「怎么跑」, 留在左边;
          上下文是读数, 和发送键一起靠右。 */}
      {showEnv && showModel && <span className={styles.sep} aria-hidden="true" />}

      <div className={styles.group} data-group="model">
        {showModel && (
          <>
          <span className={styles.anchor}>
            <Chip
              label={controls.model ?? '默认模型'}
              active={open === 'model'}
              onClick={() => {
                hover.collapse()
                setHoveredModel(undefined)
                toggle('model')
              }}
              data-chip="model"
              title="这一轮用哪个模型"
              mono
            />
            {open === 'model' && (
              <Popover wide>
                <div className={`${styles.menu} ${styles.modelMenu}`} role="menu" data-menu="model">
                  <div className={styles.modelListPane}>
                    <div className={styles.menuScroll}>
                      <button
                        type="button"
                        role="menuitemradio"
                        aria-checked={controls.model === undefined}
                        className={styles.menuItem}
                        onClick={() => {
                          controls.setModel(undefined)
                          setOpen(undefined)
                        }}
                      >
                        <span className={styles.check}>{controls.model === undefined ? '✓' : ''}</span>
                        默认（由内核决定）
                      </button>
                      {modelGroups.map((group) => (
                        <section key={group.id} className={styles.modelGroup} data-model-group={group.id}>
                          <div className={styles.providerHead}>
                            <span className={styles.providerBadge} aria-hidden="true">{group.name.slice(0, 1)}</span>
                            <span className={styles.providerName}>{group.name}</span>
                          </div>
                          {group.models.map((m) => (
                            <button
                              key={`${group.id}:${m.id}`}
                              type="button"
                              role="menuitemradio"
                              aria-checked={m.id === controls.model}
                              className={styles.menuItem}
                              data-model-option={m.id}
                              data-model-provider={group.id}
                              onPointerEnter={() => {
                                setHoveredModel({ group, model: m })
                                hover.enter()
                              }}
                              onPointerLeave={() => hover.leave()}
                              onFocus={() => {
                                setHoveredModel({ group, model: m })
                                hover.enter()
                              }}
                              onBlur={() => hover.leave()}
                              onClick={() => {
                                controls.setModel(m.id)
                                setOpen(undefined)
                              }}
                            >
                              <span className={styles.check}>{m.id === controls.model ? '✓' : ''}</span>
                              <code className={styles.modelId}>{m.id}</code>
                            </button>
                          ))}
                        </section>
                      ))}
                    </div>
                  </div>
                  <ModelInfoCard
                    hovered={hover.open ? hoveredModel : undefined}
                    onPointerEnter={hover.enter}
                    onPointerLeave={hover.leave}
                  />
                </div>
              </Popover>
            )}
          </span>

          <span className={styles.anchor}>
            <Chip
              label={controls.reasoningEffort ?? 'Thinking'}
              active={open === 'effort'}
              onClick={() => toggle('effort')}
              data-chip="effort"
              title="Applied to each message. Default inherits model settings."
            />
            {open === 'effort' && (
              <Popover>
                <div className={styles.menu} role="menu" data-menu="effort">
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={controls.reasoningEffort === undefined}
                    className={styles.menuItem}
                    data-effort-default=""
                    onClick={() => {
                      controls.setReasoningEffort(undefined)
                      setOpen(undefined)
                    }}
                  >
                    <span className={styles.check}>{controls.reasoningEffort === undefined ? '✓' : ''}</span>
                    Default{controls.defaultReasoningEffort ? ` (${controls.defaultReasoningEffort})` : ''}
                  </button>
                  {controls.reasoningEffortOptions.map((option) => (
                    <button
                      key={option}
                      type="button"
                      role="menuitemradio"
                      aria-checked={option === controls.reasoningEffort}
                      className={styles.menuItem}
                      data-effort-option={option}
                      onClick={() => {
                        controls.setReasoningEffort(option)
                        setOpen(undefined)
                      }}
                    >
                      <span className={styles.check}>{option === controls.reasoningEffort ? '✓' : ''}</span>
                      <code className={styles.modelId}>{option}</code>
                    </button>
                  ))}
                  <p className={styles.menuNote}>
                    {controls.reasoningEffortOptions.length > 0
                      ? 'Applied to each message. Options come from the current model.'
                      : 'This model has not reported reasoning effort options. Default remains available.'}
                  </p>
                </div>
              </Popover>
            )}
          </span>
          </>
        )}
      </div>

      {showTail && (
        <div className={styles.tail}>
          <span className={styles.anchor}>
            <ContextMeter
              status={controls.contextStatus}
              legacy={controls.context}
              pending={controls.contextPending === true}
              loading={controls.contextLoading === true}
              active={open === 'context'}
              onClick={() => toggle('context')}
            />
            {open === 'context' && controls.contextStatus !== undefined && (
              <Popover align="right" context>
                <ContextPanel
                  status={controls.contextStatus}
                  {...(controls.tokenUsage === undefined ? {} : { usage: controls.tokenUsage })}
                  {...(controls.compactContext === undefined ? {} : { compact: controls.compactContext })}
                  onClose={() => setOpen(undefined)}
                />
              </Popover>
            )}
          </span>
        </div>
      )}

      <PermissionWarningDialog
        open={fullPermissionWarning}
        onCancel={() => setFullPermissionWarning(false)}
        onConfirm={() => {
          controls.setPermission('full')
          setFullPermissionWarning(false)
        }}
      />
    </div>
  )
}

function Chip({
  icon,
  label,
  active,
  onClick,
  title,
  mono = false,
  ...rest
}: {
  icon?: ReactNode
  label: string
  active: boolean
  onClick: () => void
  title?: string
  mono?: boolean
  'data-chip'?: string
}) {
  return (
    <button
      type="button"
      className={styles.chip}
      data-active={active ? '' : undefined}
      onClick={onClick}
      title={title}
      {...rest}
    >
      {icon !== undefined && <span className={styles.chipIcon}>{icon}</span>}
      <span className={mono ? styles.chipMono : styles.chipLabel}>{label}</span>
      <span className={styles.chipChev} aria-hidden="true">
        <ChevronIcon />
      </span>
    </button>
  )
}

/**
 * 上下文环的几何。模块级常量: 它不随任何状态变, 没必要每次渲染重算一遍。
 * 尺寸跟 `.contextOrb` 的 30px 对齐。
 */
const CONTEXT_RING_SIZE = 28
const CONTEXT_RING = ringArcs('rings', 1, simpleRingSpec(CONTEXT_RING_SIZE, 2.4))[0]
const CONTEXT_RING_WIDTH = CONTEXT_RING?.width ?? 2.4
const CONTEXT_RING_PATH = CONTEXT_RING === undefined ? '' : arcPath(CONTEXT_RING_SIZE / 2, CONTEXT_RING, 0, 360)

/**
 * 上下文用量。
 *
 * 只画**已知**的部分: 知道窗口多大才画进度条，只知道用了多少就只写数字。
 * 拿"默认 262144"去凑一个百分比是在编数据 —— 用户会拿它判断"还能不能再塞一段长代码"。
 */
function ContextMeter({
  status,
  legacy,
  pending,
  loading,
  active,
  onClick,
}: {
  status?: { usedTokens: number; contextWindow?: number; thresholdTokens?: number }
  legacy?: { used: number; total?: number }
  pending: boolean
  loading: boolean
  active: boolean
  onClick: () => void
}) {
  const used = status?.usedTokens ?? legacy?.used ?? 0
  const total = status?.contextWindow ?? legacy?.total
  const pct = total !== undefined && total > 0 ? Math.min(100, Math.round((used / total) * 100)) : undefined
  const high = status?.thresholdTokens === undefined ? (pct ?? 0) >= 85 : used >= status.thresholdTokens
  const unavailable = pending || loading
  const knobAngle = ((pct ?? 0) / 100) * Math.PI * 2
  const knobRadius = CONTEXT_RING?.radius ?? 0
  const knob = pct !== undefined && pct > 0
    ? {
        cx: CONTEXT_RING_SIZE / 2 + Math.sin(knobAngle) * knobRadius,
        cy: CONTEXT_RING_SIZE / 2 - Math.cos(knobAngle) * knobRadius,
      }
    : undefined
  /*
    颜色走 levels.ts 的三档, 和状态岛 / 上下文面板同一个口径 —— 同一个百分比在三个地方
    出现三种颜色, 用户就得靠猜。`high` 仍保留: 它是「该动手了」的语义 (含阈值已到),
    而等级只管颜色。
  */
  const level: Level = high ? (status?.thresholdTokens !== undefined ? 'critical' : 'warning') : levelOf(pct ?? 0)
  return (
    <button
      type="button"
      className={styles.context}
      style={{ '--context-level': levelFill(level) } as CSSProperties}
      data-context={unavailable ? 'pending' : pct === undefined ? 'used' : high ? 'high' : 'ok'}
      data-context-button=""
      data-active={active ? '' : undefined}
      disabled={unavailable}
      aria-label={pending ? '发送第一条消息后可查看上下文' : loading ? '正在读取上下文状态' : `上下文 ${pct === undefined ? formatTokens(used) : `${pct}%`}`}
      aria-haspopup="dialog"
      aria-expanded={active}
      title={pending ? '发送第一条消息后可查看上下文' : loading ? '正在读取上下文状态' : `当前上下文约 ${used}${total !== undefined ? ` / ${total}` : ''} tokens；包含系统提示、工具说明和会话历史`}
      onClick={onClick}
      onPointerMove={(event) => {
        const rect = event.currentTarget.getBoundingClientRect()
        event.currentTarget.style.setProperty('--context-x', `${((event.clientX - rect.left) / rect.width) * 100}%`)
        event.currentTarget.style.setProperty('--context-y', `${((event.clientY - rect.top) / rect.height) * 100}%`)
      }}
      onPointerLeave={(event) => {
        event.currentTarget.style.removeProperty('--context-x')
        event.currentTarget.style.removeProperty('--context-y')
      }}
    >
      <span className={styles.contextOrb} aria-hidden="true">
        {/*
          环从 conic-gradient 换成 SVG: conic 的扇形边缘在 8.5px 的小环上是一圈锯齿,
          而且它没有轨道 —— 「用了 30%」和「用了 3%」在小尺寸下几乎看不出区别。
          SVG 轨道 + pathLength=1 让「画到百分之几」只是一个数字。
        */}
        {!unavailable && pct !== undefined && CONTEXT_RING_PATH !== '' && (
          <svg className={styles.contextRing} width={CONTEXT_RING_SIZE} height={CONTEXT_RING_SIZE} viewBox={`0 0 ${CONTEXT_RING_SIZE} ${CONTEXT_RING_SIZE}`}>
            <defs>
              <linearGradient id="context-meter-gradient" x1="0" y1="0" x2="1" y2="1">
                <stop offset="0" style={{ stopColor: levelFill(level), stopOpacity: .38 }} />
                <stop offset=".72" style={{ stopColor: levelFill(level), stopOpacity: .9 }} />
                <stop offset="1" style={{ stopColor: levelFill(level) }} />
              </linearGradient>
            </defs>
            <path className={styles.contextTrack} d={CONTEXT_RING_PATH} strokeWidth={CONTEXT_RING_WIDTH} />
            {pct > 0 && (
              <>
                <path
                  className={styles.contextArcHalo}
                  d={CONTEXT_RING_PATH}
                  pathLength={1}
                  strokeDasharray={1}
                  strokeDashoffset={1 - pct / 100}
                  style={{ stroke: levelFill(level) }}
                />
                <path
                  className={styles.contextArc}
                  d={CONTEXT_RING_PATH}
                  strokeWidth={CONTEXT_RING_WIDTH}
                  pathLength={1}
                  strokeDasharray={1}
                  strokeDashoffset={1 - pct / 100}
                  style={{ stroke: 'url(#context-meter-gradient)' }}
                />
              </>
            )}
            {knob !== undefined && (
              <circle
                className={styles.contextKnob}
                cx={knob.cx}
                cy={knob.cy}
                r={1.5}
                style={{ fill: levelFill(level) }}
              />
            )}
          </svg>
        )}
        {!unavailable && pct !== undefined ? (
          <span className={styles.contextPercent}>{pct}<small>%</small></span>
        ) : (
          <span className={styles.contextValue}>
            {pending ? '·' : loading ? '…' : formatTokens(used)}
          </span>
        )}
      </span>
      {!unavailable && (
        <span className={styles.contextTip} role="tooltip">
          <span className={styles.contextTipHead}>
            <i style={{ background: levelFill(level) }} aria-hidden="true" />
            <b>{pct === undefined ? formatTokens(used) : `${pct}%`}</b>
            <span>{pct === undefined ? 'tokens' : '上下文'}</span>
          </span>
          {pct !== undefined && (
            <span className={styles.contextTipMeta}>
              {formatTokens(used)}{total !== undefined ? ` / ${formatTokens(total)}` : ''} tokens
              {high && <em>建议整理</em>}
            </span>
          )}
        </span>
      )}
    </button>
  )
}

/** `12345` → `12.1K`。和设置页那份同一个口径（1024 进制），但这里只用于"粗略看一眼" */
function formatTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0'
  if (n >= 1_000_000) return `${Math.round((n / 1_000_000) * 10) / 10}M`
  if (n >= 1000) return `${Math.round(n / 1024)}K`
  return String(n)
}

/**
 * 弹层。**没有关闭按钮** —— 点外面和 Esc 都能关，而右上角那个 × 会和第一项
 * 右边的「待接」标签抢同一个角落（试过，两个东西叠在一起）。
 * 菜单类浮层的通行做法本来也不是给它一个 ×。
 *
 * 它是 `.anchor` 的子元素而不是 `.bar` 的：弹层要**长在触发它的那颗胶囊上方**，
 * 挂在这一条上就只能对齐到最左或最右 —— 模型那颗在中间时，菜单会飘到工作区底下。
 */
function Popover({ children, wide = false, align = 'left', context = false }: { children: ReactNode; wide?: boolean; align?: 'left' | 'right'; context?: boolean }) {
  return (
    <div className={`${styles.pop}${wide ? ` ${styles.popWide}` : ''}${align === 'right' ? ` ${styles.popRight}` : ''}${context ? ` ${styles.popContext}` : ''}`} role="presentation">
      {children}
    </div>
  )
}

/** 只有鼠标停在模型上时才出现；没有悬停就不渲染卡片。 */
function ModelInfoCard({
  hovered,
  onPointerEnter,
  onPointerLeave,
}: {
  hovered?: { group: ComposerModelGroup; model: ComposerModelInfo }
  /** 卡片自己也是悬停区: 指针从列表滑到卡片上时不能判成「移出」。 */
  onPointerEnter: () => void
  onPointerLeave: () => void
}) {
  if (hovered === undefined) return null
  const { group, model } = hovered
  return (
    <aside
      className={styles.modelInfo}
      data-model-info=""
      data-model-info-provider={group.id}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
    >
      <div className={styles.modelInfoHead}>
        <span className={styles.modelInfoProvider}>{group.name}</span>
        <span className={styles.modelInfoName}>{model.name || model.id}</span>
        <code className={styles.modelInfoId}>{model.id}</code>
      </div>
      <dl className={styles.modelInfoFacts}>
        <div>
          <dt>上下文</dt>
          <dd>{tokenText(model.contextWindow)}</dd>
        </div>
        <div>
          <dt>最大输出</dt>
          <dd>{tokenText(model.maxTokens)}</dd>
        </div>
        <div>
          <dt>输入</dt>
          <dd>{modalityText(model.input)}</dd>
        </div>
        <div>
          <dt>推理</dt>
          <dd>{model.reasoning === true ? '支持' : model.reasoning === false ? '不支持' : '未声明'}</dd>
        </div>
        {model.reasoningEfforts && model.reasoningEfforts.length > 0 ? (
          <div>
            <dt>思考档</dt>
            <dd>{model.reasoningEfforts.join(' / ')}{model.defaultReasoningEffort ? ` · 默认 ${model.defaultReasoningEffort}` : ''}</dd>
          </div>
        ) : null}
        {group.modelSource ? (
          <div>
            <dt>来源</dt>
            <dd>{sourceText(group.modelSource)}</dd>
          </div>
        ) : null}
      </dl>
    </aside>
  )
}

function tokenText(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) return '未声明'
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(value % 1_000_000 === 0 ? 0 : 1)}M`
  if (value >= 1_000) return `${(value / 1_000).toFixed(value % 1_000 === 0 ? 0 : 1)}K`
  return String(value)
}

function modalityText(value: Array<'text' | 'image'> | undefined): string {
  if (value === undefined || value.length === 0) return '未声明'
  return value.map((v) => (v === 'image' ? '图像' : '文本')).join(' / ')
}

function sourceText(value: string): string {
  return ({ catalog: '内置目录', endpoint: '厂商实时', manual: '手动配置', error: '拉取失败' } as Record<string, string>)[value] ?? value
}

function WorkspaceMenu({
  controls,
  onPick,
  onClose,
}: {
  controls: ComposerControls
  onPick: (id?: string) => void
  /** 工作区会话只能在工作区列表内切换，不能切成普通任务。 */
  onClose: () => void
}) {
  const [q, setQ] = useState('')

  const needle = q.trim().toLowerCase()
  const list = controls.workspaces.filter(
    (w) => needle === '' || w.name.toLowerCase().includes(needle) || w.path.toLowerCase().includes(needle),
  )

  return (
    <div className={styles.menu} data-menu="workspace">
      {controls.workspaces.length > 6 && (
        <input
          className={styles.search}
          value={q}
          placeholder="搜索工作区"
          autoFocus
          onChange={(e) => setQ(e.target.value)}
        />
      )}
      <div className={styles.menuScroll}>
        {list.map((w) => (
          <button
            key={w.id}
            type="button"
            role="menuitemradio"
            aria-checked={w.id === controls.workspaceId}
            className={styles.menuItem}
            data-workspace-option={w.id}
            title={w.path}
            onClick={() => onPick(w.id)}
          >
            <span className={styles.check}>{w.id === controls.workspaceId ? '✓' : ''}</span>
            <span className={styles.wsName}>{w.name}</span>
          </button>
        ))}
        {list.length === 0 && <p className={styles.menuNote}>没有匹配的工作区</p>}
      </div>
      <div className={styles.menuSep} />

      <button
        type="button"
        className={styles.menuItem}
        data-workspace-create=""
        onClick={() => {
          onClose()
          controls.openWorkspacePicker()
        }}
      >
        <span className={styles.check}>＋</span>
        新建工作区
      </button>

    </div>
  )
}
