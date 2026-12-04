/**
 * 内置布局。**同样是 fallback, 不是内核** —— 内置 `root` 空着的时候由它兜底。
 *
 * 这条设计解决了两个问题一起:
 *   1. 「插件要换整体布局」有正规入口 (register 'root' + priority), 不用改宿主;
 *   2. 「插件全挂也要能画出界面」—— fallback 不经注册表, 注册表炸了它照样渲染。
 *
 * 注意它把 `Slot` 继续往下传: 换布局的插件如果不画内部的洞,
 * 就等于把别人的插件全埋了, 所以渲染子 slot 是布局契约的一部分。
 */

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type DragEvent } from 'react'

import { Badge, Button, IconButton, ScrollArea, Spinner, Tooltip, useReducedMotion } from '@meng/ui'

import { PlusIcon, LayersIcon, GearIcon, EditIcon, RefreshIcon } from './icons.tsx'
import type { LayoutApi, MessageRowApi, ToolCardApi } from './layout.ts'
import { waitingState, windowMessages, type Message, type ModifiedFile, type WaitState } from './conversation.ts'
import { WHISPER_DELAY_BY_PREF, WHISPER_HOLD_MS } from './whisper.ts'
import { WaitBubble } from './WaitBubble.tsx'
import { ToolCard } from './ToolCard.tsx'
import { BuiltinComposer } from './BuiltinComposer.tsx'
import { CopyButton } from './CopyButton.tsx'
import { AutolinkText, Markdown } from './Markdown.tsx'
import { JobTray } from './JobTray.tsx'
import { CommandPalette, type PaletteCommand } from './CommandPalette.tsx'
import { QuestionCard } from './QuestionCard.tsx'
import { PluginPanel } from './PluginPanel.tsx'
import { RunTimeline } from './RunTimeline.tsx'
import { nextFollowScrollTop } from './run-presentation.ts'
import { FileInspector } from './FileInspector.tsx'
import { SidebarNav } from './SidebarNav.tsx'
import { SidebarSessions } from './SidebarSessions.tsx'
import { StatusIsland } from './StatusIsland.tsx'
import { FlightChip, type FlightChipPlan, type FlightVariant } from './FlightChip.tsx'
import styles from './App.module.css'

const SUGGESTIONS = ['给我讲讲这个平台', '帮我看看当前的工具列表', '设计一个插件加载流程']

/**
 * 一次渲染多少条消息。为什么是 60 而不是"全部":
 * 长会话的 DOM 节点数必须封顶 (docs/05 移动端性能预算), 窗口化的取舍写在
 * conversation.windowMessages 的注释里 —— 那里也解释了为什么**不是**虚拟化。
 */
const MESSAGE_WINDOW = 60

export function BuiltinLayout(api: LayoutApi) {
  const {
    view,
    onViewChange,
    taskCenter,
    jobActions,
    messages,
    jobs,
    sessionId,
    sessions,
    workspaces,
    onSelectSession,
    archivedSessionIds,
    onArchiveSession,
    onDeleteSession,
    onRenameSession,
    theme,
    themeMode,
    onThemeChange,
    prefs,
    fixture,
    toolCount,
    status,
    connection,
    onNewSession,
    onNewWorkspaceSession,
    onToggleTheme,
    onOpenSettings,
    pluginView,
    onNewWorkspace,
    composer,
    question,
    pluginNavCount,
    attention,
    questionNotice,
    dismissQuestionNotice,
    Slot,
    scrollRef,
    stickToBottom,
    plugins,
    readToolRecord,
    readAttachment,
  } = api

  // 窗口大小归会话所有: 换会话时翻过的页数没有意义, 回到 60
  const [windowSize, setWindowSize] = useState(MESSAGE_WINDOW)
  const [selectedFile, setSelectedFile] = useState<ModifiedFile>()
  /* 距离底部超过一屏提示的高度就浮出「回到最新」; 贴底时自动收起。 */
  const [awayFromBottom, setAwayFromBottom] = useState(false)
  /* 离开底部期间新增的消息数；同一轮流式更新算一条，不把每个 chunk 都计数。 */
  const [unseenMessages, setUnseenMessages] = useState(0)
  const seenMessageIds = useRef<Set<string>>(new Set())
  /* 整窗拖放: 用户把图片丢在聊天区也能收下, 不必精确落在输入框那条窄栏里。 */
  const [fileDrag, setFileDrag] = useState(false)
  const [fileDragCount, setFileDragCount] = useState(0)
  const fileDragDepth = useRef(0)

  const dropHasFiles = (event: DragEvent<HTMLDivElement>): boolean =>
    Array.from(event.dataTransfer.types).includes('Files')

  const droppedFileCount = (event: DragEvent<HTMLDivElement>): number => {
    const items = event.dataTransfer.items?.length ?? 0
    return items > 0 ? items : event.dataTransfer.files.length
  }

  const scrollContentRef = useRef<HTMLDivElement>(null)
  const scrollFrame = useRef<number | undefined>(undefined)
  const lastScrollHeight = useRef(0)

  /**
   * 流式跟随器：一帧最多写一次 scrollTop，而且只补内容长高的差值。
   * 直接在每个 chunk 里写 scrollHeight 会和浏览器锚定互相补偿，表现就是窗口上下抖。
   */
  const scheduleScrollFollow = useCallback(() => {
    if (scrollFrame.current !== undefined) return
    scrollFrame.current = requestAnimationFrame(() => {
      scrollFrame.current = undefined
      const element = scrollRef.current
      if (element === null || element.clientHeight <= 0) return
      const nextTop = nextFollowScrollTop({
        currentTop: element.scrollTop,
        scrollHeight: element.scrollHeight,
        clientHeight: element.clientHeight,
        previousHeight: lastScrollHeight.current,
        following: stickToBottom.current,
      })
      if (Math.abs(nextTop - element.scrollTop) >= 0.5) element.scrollTop = nextTop
      lastScrollHeight.current = element.scrollHeight
    })
  }, [scrollRef, stickToBottom])

  useEffect(() => {
    const content = scrollContentRef.current
    const element = scrollRef.current
    if (content === null || element === null) return
    lastScrollHeight.current = element.scrollHeight
    const observer = new ResizeObserver(scheduleScrollFollow)
    observer.observe(content)
    scheduleScrollFollow()
    return () => {
      observer.disconnect()
      if (scrollFrame.current !== undefined) {
        cancelAnimationFrame(scrollFrame.current)
        scrollFrame.current = undefined
      }
    }
  }, [scheduleScrollFollow, scrollRef])

  useEffect(() => { scheduleScrollFollow() }, [messages, scheduleScrollFollow])

  const jumpToLatest = (): void => {
    const element = scrollRef.current
    if (element === null) return
    stickToBottom.current = true
    setAwayFromBottom(false)
    setUnseenMessages(0)
    seenMessageIds.current = new Set(messages.map((message) => message.id))
    element.scrollTop = element.scrollHeight
    lastScrollHeight.current = element.scrollHeight
  }

  /** “编辑 / 继续 / 重试”把内容放回输入框后，焦点也跟过去。 */
  const fillComposer = (text: string): void => {
    composer.setValue(text)
    jumpToLatest()
    requestAnimationFrame(() => {
      document.querySelector<HTMLTextAreaElement>('textarea[aria-label="输入消息"]')?.focus()
    })
  }

  useEffect(() => {
    if (stickToBottom.current) {
      seenMessageIds.current = new Set(messages.map((message) => message.id))
      setUnseenMessages(0)
      return
    }
    setUnseenMessages(messages.filter((message) => !seenMessageIds.current.has(message.id)).length)
  }, [messages])

  /* ⌘, 打开设置 —— 命令面板里一直写着这个提示, 之前它只是个装饰。 */
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if ((event.metaKey || event.ctrlKey) && event.key === ',') {
        event.preventDefault()
        onOpenSettings()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onOpenSettings])
  useEffect(() => setWindowSize(MESSAGE_WINDOW), [sessionId])
  useEffect(() => { if (!plugins.open) setSelectedFile(undefined) }, [plugins.open])
  function openFile(file: ModifiedFile): void {
    setSelectedFile(file)
    if (!plugins.open) plugins.toggle()
  }
  const { visible, hidden } = windowMessages(messages, windowSize)

  /* ── 飞行片 ───────────────────────────────────────────────────────
     两处「有东西从 A 到了 B」值得飞一下:
       1. 用户按发送 → 消息出现在列表里 (它是从发送键来的);
       2. 后台任务落定 → 计数进状态岛的 dock (它是从会话顶部那条任务条来的)。
     飞行本身只是**提示方向**, 数据已经在位; 所以减动效时整段跳过, 不做「慢慢淡出」。
  */
  const reduced = useReducedMotion()
  const [chip, setChip] = useState<FlightChipPlan | null>(null)

  const fire = useCallback(
    (
      fromSelector: string,
      toSelector: string,
      at: (rect: DOMRect) => { x: number; y: number },
      variant: FlightVariant,
      bow: { x: number; y: number },
      durationMs: number,
    ): boolean => {
      if (reduced || typeof document === 'undefined') return false
      const fromEl = document.querySelector(fromSelector)
      const toEl = document.querySelector(toSelector)
      if (fromEl === null || toEl === null) return false
      const from = fromEl.getBoundingClientRect()
      const to = toEl.getBoundingClientRect()
      setChip({
        from: { x: from.left + from.width / 2, y: from.top + from.height / 2 },
        to: at(to),
        bow,
        durationMs,
        variant,
        onLand: () => {
          setChip(null)
          // 落点给一个 220ms 的「到了」—— 没有这一步, 飞行片消失的那一刻用户会以为它丢了。
          if (toEl.isConnected) {
            toEl.setAttribute('data-flight-land', '')
            window.setTimeout(() => toEl.removeAttribute('data-flight-land'), 220)
          }
        },
      })
      return true
    },
    [reduced],
  )

  /** 最新一条用户消息 —— 发送后飞行片的落点。 */
  const lastUserId = useMemo(() => {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index]
      if (message?.role === 'user') return message.id
    }
    return undefined
  }, [messages])

  /*
    触发条件是「多了一条用户消息」, 不是「busy 上升沿」。
    原来挂在 busy 上, 结果 fixture 内核秒回 (busy 一帧都没真过) 就完全不飞;
    而真实内核里 busy 与消息出现也可能错开一帧, 同样会漏。
    语义上本来就是「用户按了发送 → 消息出现在列表里」, 直接盯这个变化更准。
    换会话 / 首次挂载不飞: 那不是「刚刚发出」, 只是把已有内容画出来。
  */
  const seenUserId = useRef<string | undefined>(lastUserId)
  const seenSession = useRef(sessionId)
  useEffect(() => {
    if (seenSession.current !== sessionId) {
      seenSession.current = sessionId
      seenUserId.current = lastUserId
      return
    }
    if (lastUserId === undefined || lastUserId === seenUserId.current) return
    // 落点取气泡那一侧 (用户消息靠右), 而不是整行的中心 —— 整行很宽, 飞向中心看着像飞错地方。
    const launched = fire(
      '[data-composer-send]',
      `[data-message-id="${CSS.escape(lastUserId)}"]`,
      (rect) => ({ x: rect.right - 48, y: rect.top + 26 }),
      'message',
      { x: 0, y: -18 },
      520,
    )
    // 只有真飞出去才记账; 元素还没挂上就留到下一次渲染再试。
    if (launched) seenUserId.current = lastUserId
  }, [lastUserId, sessionId, fire])

  const settledSeen = useRef<number | null>(null)
  const settled = jobs.filter((job) => job.status !== 'running').length
  useEffect(() => {
    // 首次挂载不飞: 那不是「刚刚落定」, 只是把已有状态画出来。
    if (settledSeen.current === null) {
      settledSeen.current = settled
      return
    }
    const grew = settled > settledSeen.current
    settledSeen.current = settled
    if (!grew) return
    fire(
      '[data-session-activity]',
      '[data-status-dock]',
      (rect) => ({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }),
      'job',
      { x: 0, y: 14 },
      640,
    )
  }, [settled, fire])

  /**
   * 现在在等什么 —— 从消息投影里读, 不另存一份状态。
   * 有工具在跑就知道在等工具, 助手还在 streaming 就知道在等模型。
   */
  const waiting = waitingState(messages)

  /**
   * 气泡挂在**最后一条助手消息的头像**上, 不挂输入框。
   *
   * 理由是语义: 说话的是小梦, 气泡就该长在小梦身边。挂在输入框上等于让旁白
   * 离开了说话的人 —— 那条竖轴上一半是用户自己的话, 气泡待在那儿会像在替用户说话。
   *
   * 已知代价: 那条消息很长、头像已经滚出视口时, 气泡也跟着看不见。
   * 我没有让它"找不到头像就飘到别处" —— 会跳位的东西比不显示更让人迷惑。
   * 真到那天要做的是"跟随可视区", 那是另一件事。
   */
  const whisperAnchorId = (() => {
    if (waiting === null) return null
    for (let i = visible.length - 1; i >= 0; i--) {
      const message = visible[i]
      if (message?.role === 'assistant') return message.id
    }
    return null
  })()

  /**
   * 气泡的关键时刻。
   *
   * 默认值来自设置页那三档 (5 / 8 / 12 秒), 但 `?whisper=600` 仍然优先 ——
   * 验收脚本要能在**任何**偏好下把阈值压到 600ms, 否则用户把气泡调成
   * "12 秒"之后, 整套气泡验收会集体超时, 而且看起来像功能坏了。
   * `?whisperHold=` 同理, 用来在几秒内验完"停留 → 淡出 → 消失"。
   */
  const { whisperDelay, whisperHold } = useMemo(() => {
    const num = (name: string, fallback: number): number => {
      try {
        const n = Number(new URLSearchParams(window.location.search).get(name))
        return Number.isFinite(n) && n > 0 ? n : fallback
      } catch {
        return fallback
      }
    }
    return {
      whisperDelay: num('whisper', WHISPER_DELAY_BY_PREF[prefs.whisperWhen]),
      whisperHold: num('whisperHold', WHISPER_HOLD_MS),
    }
  }, [prefs.whisperWhen])

  /* 顶栏标题取**会话名**而不是后端 id: 一串 8 位十六进制对人没有任何信息量。 */
  const sessionTitle = view === 'tasks'
    ? '定时任务'
    : sessions.find((item) => item.sessionId === sessionId)?.title ?? '新会话'
  const modelLabel = view === 'chat' ? composer.controls?.model : undefined
  const permissionLabel = view === 'chat'
    ? composer.controls?.permissionOptions
      .find((option) => option.value === composer.controls?.permission)?.label
    : undefined

  /* ⌘K 里的动作。全部是宿主已有的入口, 面板只负责把它们排成一份可搜索的清单 ——
     命令面板最容易腐烂的地方就是自己另起一套动作, 然后和按钮行为对不上。 */
  const paletteCommands = useMemo<PaletteCommand[]>(() => [
    { id: 'new', label: '新建会话', run: onNewSession },
    { id: 'settings', label: '打开设置', hint: '⌘,', run: onOpenSettings },
    { id: 'plugins', label: '插件状态面板', run: plugins.toggle },
    {
      id: 'theme',
      label: theme === 'dark' ? '切换到浅色主题' : '切换到深色主题',
      run: () => onThemeChange(theme === 'dark' ? 'light' : 'dark'),
    },
    { id: 'tasks', label: '打开定时任务', run: () => onViewChange('tasks') },
    { id: 'chat', label: '回到对话', run: () => onViewChange('chat') },
    { id: 'workspace', label: '新建工作区', hint: '选择本机目录', run: onNewWorkspace },
    { id: 'latest', label: '回到最新消息', hint: '滚动到底部', run: jumpToLatest },
    ...(composer.busy ? [{ id: 'stop', label: '停止当前轮', hint: 'Esc', run: composer.stop }] : []),
    ...(composer.controls?.compactContext === undefined
      ? []
      : [{ id: 'compact', label: '立即整理上下文', run: () => void composer.controls?.compactContext?.() }]),
  ], [onNewSession, onOpenSettings, plugins, theme, onThemeChange, onViewChange, onNewWorkspace, composer.busy, composer.stop, composer.controls, jumpToLatest])

  return (
    <div
      className={styles.shell}
      onDragEnter={(event) => {
        if (event.defaultPrevented || !dropHasFiles(event)) return
        event.preventDefault()
        fileDragDepth.current += 1
        setFileDrag(true)
        setFileDragCount(droppedFileCount(event))
      }}
      onDragOver={(event) => {
        if (event.defaultPrevented || !dropHasFiles(event)) return
        event.preventDefault()
        event.dataTransfer.dropEffect = 'copy'
      }}
      onDragLeave={(event) => {
        if (!fileDrag) return
        fileDragDepth.current = Math.max(0, fileDragDepth.current - 1)
        if (fileDragDepth.current === 0) {
          setFileDrag(false)
          setFileDragCount(0)
        }
      }}
      onDrop={(event) => {
        if (event.defaultPrevented || !dropHasFiles(event)) return
        event.preventDefault()
        fileDragDepth.current = 0
        setFileDrag(false)
        setFileDragCount(0)
        composer.addFiles(Array.from(event.dataTransfer.files))
      }}
    >
      {/* data-density=compact 只作用于这一列: 会话列表天生该紧, 而右边正文要呼吸感。
          密度是继承的 CSS 变量, 写在这里就等于「只让侧栏紧凑」, 不需要全局开关。 */}
      <aside className={styles.sidebar} data-density="compact">
        <div className={styles.sidebarHead}>
          <div className={styles.brandRow}>
            <div className={styles.brandMark} aria-hidden="true">梦</div>
            <div className={styles.brandCopy}>
              <div className={styles.brand}>梦</div>
              <div className={styles.brandSub}>0.3</div>
            </div>
          </div>
          {fixture && (
            <div className={styles.badgeRow}>
              <Badge tone="warning">fixture · {fixture}</Badge>
            </div>
          )}
          {/* 插件动作独占自己的一行，主按钮不再和插件入口争抢宽度。 */}
          <div className={styles.headerActions}>
            <Slot name="sidebar.header" props={{ sessionId, onNewSession }} />
          </div>
          {/* 和下面导航共用同一套行高、图标块与毛玻璃表面。 */}
          <Button
            className={styles.newSession}
            variant="ghost"
            size="md"
            onClick={onNewSession}
            data-new-session=""
          >
            <span className={styles.newSessionIcon} aria-hidden="true">
              <PlusIcon />
            </span>
            <span>新会话</span>
          </Button>
        </div>

        <SidebarNav
          pluginCount={pluginNavCount}
          plugins={plugins}
          Slot={Slot}
          activeView={view}
          onViewChange={onViewChange}
          activePluginRoute={pluginView.route}
          openPluginRoute={pluginView.open}
          themeMode={themeMode}
          onThemeChange={onThemeChange}
        />

        <ScrollArea className={styles.sessions}>
          <SidebarSessions
            sessions={sessions}
            workspaces={workspaces}
            activeId={view === 'chat' ? sessionId : undefined}
            now={Date.now()}
            onSelect={onSelectSession}
            archivedIds={archivedSessionIds}
            runningId={composer.busy ? sessionId : undefined}
            attentionIds={attention.sessionIds}
            onArchive={onArchiveSession}
            onDelete={onDeleteSession}
            onRename={onRenameSession}
            onNewWorkspace={onNewWorkspace}
            onNewWorkspaceSession={onNewWorkspaceSession}
            Slot={Slot}
          />
        </ScrollArea>

        {/*
          侧栏脚: 插件位 + **设置入口**。
          设置原来只在标题栏右上角那颗齿轮里 —— 那是"全局动作"的位置, 但用户找它
          时会先看左下角（这一屏唯一常驻的导航区）。两个入口指向同一个整窗层,
          不会出现两套设置。
          插件位留在上面: 它还在契约里（docs/08）, 只是 demo-ui 不再往这儿挂东西了。
        */}
        <div className={styles.sidebarFoot}>
          <Slot name="sidebar.footer" props={{ messageCount: messages.length, toolCount, plugins, onOpenSettings }} />
          <button
            type="button"
            className={styles.footSettings}
            onClick={plugins.toggle}
            title="插件库 / 插件状态"
          >
            插件
          </button>
          <button
            type="button"
            className={styles.footSettings}
            onClick={onOpenSettings}
            data-sidebar-settings=""
            title="模型 / 工作区 / 接口密钥 / 外观"
          >
            设置
          </button>
        </div>
      </aside>

      <main className={styles.main}>
        {view === 'chat' && (
          <div className={styles.conversationDecorations}>
            <Slot name="conversation.decorations" props={{ sessionId }} />
          </div>
        )}
        <Slot.Chain
          name="main"
          owner={{ ...pluginView, view, sessionId }}
          overlay
          fallback={(
            <>
              {pluginView.route ? (
                <Slot.Chain
                  name="plugin.view"
                  owner={pluginView}
                  fallback={(
                    <div className={styles.pluginRouteFallback}>
                      <p>这个插件页面当前不可用。</p>
                      <Button variant="secondary" size="sm" onClick={pluginView.close}>返回对话</Button>
                    </div>
                  )}
                />
              ) : null}
              <div
                className={styles.mainBase}
                data-plugin-route={pluginView.route ? '' : undefined}
                aria-hidden={pluginView.route ? true : undefined}
              >
        <header className={styles.topbar}>
          {/* 内层单独居中: 标题与正文第一条消息左边缘对齐 (App.module.css .topbarInner) */}
          <div className={styles.topbarInner}>
            <div className={styles.topbarTitle}>
              <span className={styles.title}>{sessionTitle}</span>
              {modelLabel !== undefined && <span className={styles.modelChip}>{modelLabel}</span>}
              {permissionLabel !== undefined && <span className={styles.modeChip}>{permissionLabel}</span>}
            </div>
            <div className={styles.topbarRight}>
            {/* 标题栏动作位: 分享 / 导出 / 设置这类全局动作。
                放在状态点**之前** —— 状态是宿主的, 动作是插件的, 插件不该被挤到最右边 */}
            <Slot name="topbar.actions" props={{ sessionId, theme, onToggleTheme }} />
            <Tooltip label="设置">
              <IconButton aria-label="打开设置" size="sm" onClick={onOpenSettings} data-settings-open="">
                <GearIcon />
              </IconButton>
            </Tooltip>
            <Tooltip label={plugins.open ? '收起插件面板' : '插件状态'}>
              <IconButton
                aria-label="插件状态面板"
                size="sm"
                aria-pressed={plugins.open}
                onClick={plugins.toggle}
              >
                <LayersIcon />
              </IconButton>
            </Tooltip>
            {/*
              状态岛取代原来那一行灰字「已连接」。
              三个问题收进一个 30px 胶囊: 在不在跑 / 上下文还剩多少 / 后台任务几个;
              悬停展开面板, 里面能直接「立即整理上下文」。详见 StatusIsland.tsx 顶部。
            */}
            <StatusIsland
              connection={connection}
              status={status}
              busy={composer.busy}
              theme={theme}
              context={composer.controls?.contextStatus}
              usage={composer.controls?.tokenUsage}
              legacyContext={composer.controls?.context}
              contextPending={composer.controls?.contextPending}
              contextLoading={composer.controls?.contextLoading}
              compact={composer.controls?.compactContext}
              jobs={jobs}
              toolCount={toolCount}
              attentionCount={attention.count + (questionNotice !== undefined ? 1 : 0)}
              needsAttention={question !== undefined || questionNotice !== undefined || attention.count > 0}
              onAttention={attention.open}
            />
            </div>
          </div>
        </header>

        {view === 'tasks' ? (
          <div className={styles.taskCenterHost} data-task-view="">{taskCenter}</div>
        ) : (
          <>
        {jobs.length > 0 && (
          <div className={styles.sessionActivity} data-session-activity="">
            <JobTray jobs={jobs} readOutput={jobActions.read} stop={jobActions.stop} />
          </div>
        )}

        <div className={styles.messagesPane}>
        <ScrollArea
          className={styles.messages}
          data-meng-thread=""
          ref={scrollRef}
          onScroll={(event) => {
            const el = event.currentTarget
            const distance = el.scrollHeight - el.scrollTop - el.clientHeight
            const atBottom = distance < 48
            stickToBottom.current = atBottom
            setAwayFromBottom(distance > 160)
            if (atBottom) {
              seenMessageIds.current = new Set(messages.map((message) => message.id))
              setUnseenMessages(0)
            }
          }}
        >
          <div ref={scrollContentRef} className={styles.scrollContent}>
          {messages.length === 0 ? (
            composer.busy ? (
              /*
                加载态与空态**必须分开**: 空态在教用户做什么(给建议), 加载态是
               已经发出去了在等 —— 这时候还挂着三条"试试这些"的引导按钮, 用户会以为
                自己没点成功, 于是再点一次。
              */
              <div className={styles.empty}>
                <Spinner label="正在等待回复" />
                <div className={styles.emptyHint}>正在思考…</div>
              </div>
            ) : (
              <div className={styles.empty}>
                {/* 空屏也要有重心: 一句「开始一段对话」孤零零飘在大片空白里, 不像界面 */}
                <div className={styles.emptyMark} aria-hidden="true">梦</div>
                <div className={styles.emptyTitle}>开始一段对话</div>
                <div className={styles.emptyHint}>
                  {fixture ? '当前是 fixture 内核, 回复是脚本化的' : '输入一句话, 或者试试下面这些'}
                </div>
                <div className={styles.chips}>
                  {SUGGESTIONS.map((s) => (
                    <button
                      key={s}
                      type="button"
                      className={styles.chip}
                      onClick={() => fillComposer(s)}
                    >
                      {s}
                    </button>
                  ))}
                </div>
                <Slot
                  name="home.actions"
                  props={{ sessionId, onOpenSettings, plugins }}
                />
              </div>
            )
          ) : (
            <div className={styles.thread}>
              {/*
                更早的消息**不渲染但也不丢**: 数量写进按钮文案, 用户知道有多少被折起来。
                放在 thread 顶部 (而不是 sticky) —— sticky 会跟着滚动条晃, 反而显眼。
              */}
              {hidden > 0 && (
                <button
                  type="button"
                  className={styles.loadEarlier}
                  onClick={() => setWindowSize((s) => s + MESSAGE_WINDOW)}
                >
                  显示更早的消息 (还有 {hidden} 条)
                </button>
              )}
              {visible.map((message, index) => {
                const previousUser = [...visible.slice(0, index)].reverse().find((item) => item.role === 'user')
                const last = index === visible.length - 1
                const collapseCompleted = visible.slice(index + 1).some((item) => item.role === 'user')
                // 同一份公开 props 给插件与内置兜底，避免两边字段慢慢长歪。
                const row: MessageRowApi = {
                  message,
                  index,
                  Slot,
                  whisper: prefs.whisper && message.id === whisperAnchorId ? waiting : null,
                  whisperDelay,
                  whisperHold,
                  autoFold: prefs.foldTools,
                  collapseCompleted,
                  readRecord: readToolRecord,
                  readAttachment,
                  onOpenFile: openFile,
                  ...(message.role === 'user'
                    ? { onEditMessage: fillComposer }
                    : {}),
                  ...(message.role === 'assistant' && last && !composer.busy
                    ? { onContinue: () => fillComposer('继续') }
                    : {}),
                  ...(message.status === 'error' && previousUser !== undefined
                    ? { onRetry: () => fillComposer(previousUser.text) }
                    : {}),
                }
                return (
                  <Slot
                    key={message.id}
                    name="conversation.message"
                    props={row}
                    fallback={<MessageRow {...row} />}
                  />
                )
              })}
            </div>
          )}
          </div>
        </ScrollArea>
        {awayFromBottom && (
          <button type="button" className={styles.jumpLatest} onClick={jumpToLatest}>
            回到最新{unseenMessages > 0 ? ` · ${unseenMessages} 条新内容` : ''} ↓
          </button>
        )}
        </div>

        {/* 演示入口: 真内核下审批来自后端的 approval/request 事件, 这里手动模拟 */}
        {composer.simulateApproval && !composer.approval && (
          <div style={{ display: 'flex', justifyContent: 'flex-start', padding: '0 24px 6px' }}>
            <button type="button" className={styles.chip} onClick={composer.simulateApproval}>
              模拟：agent 请求审批
            </button>
          </div>
        )}

        {/*
          输入区一整块包起来，只为了给等待气泡一个**定位锚点** ——
          气泡 absolute 在它上方，不占布局、不挡点击（样式注释有取舍）。

          协作入口占用这里原来的后台任务位；后台任务已经上移到会话顶部。
        */}
        <div className={styles.composerArea}>
          <Slot name="composer.tools" props={{ sessionId, busy: composer.busy, ensureSession: composer.ensureSession }} />

          {questionNotice !== undefined && (
            <div className={styles.questionNotice} role="status">
              <span>{questionNotice}</span>
              <button type="button" aria-label="关闭提示" onClick={dismissQuestionNotice}>
                ×
              </button>
            </div>
          )}

          {/*
            提问卡片: 位置在输入框**正上方** —— 它挡着输入框, 注意力本来就在那儿。
            状态归宿主 (事件流), 卡片只管画。**不要按 questionId 重挂**: 卡片自己
            按 questionId 保存每道题的草稿, 在右侧队列里切题时输入不能丢。
          */}
          {question ? <QuestionCard {...question} /> : null}

          {/*
            输入框是 **chain**, 不是 single。
            它要能被「临时接管」: 审批条上来时内置输入框让位 —— overlay 让它只是被藏起来
            而没有卸载, 所以草稿和光标都还活着, 审批完原样回来。
            priority 大的先被问, 但真正决定谁上场的是候选自己的 select。
          */}
          <Slot.Chain
            name="composer"
            owner={composer}
            fallback={<BuiltinComposer {...composer} />}
            overlay
          />

          {/*
            等太久才说一句。它**不是**主状态: 主状态是工具卡上的真实进度 (read … 3s)。
            气泡挂在助手头像上 (见 MessageRow); 只有消息流里还没有助手消息时才落这里 ——
            刚发出去、模型还没开口, 没有头像可锚, 总比不说一句强。
          */}
          {/*
            关掉的是"冒不冒", 不是"等不等" —— 这个开关不该影响任何真实进度显示。
            挂载层就断开, 而不是挂上去再靠 CSS 藏起来: 藏起来的组件仍然在跑
            250ms 的心跳定时器, 一个假开关顺带烧一份电, 不值得。
          */}
          {prefs.whisper && waiting !== null && whisperAnchorId === null && (
            <WaitBubble state={waiting} anchor="composer" delayMs={whisperDelay} holdMs={whisperHold} />
          )}
        </div>

        {/*
          状态条: 常驻但不显眼。它的价值全在「插件能往里面塞东西」——
          token 用量、模型名、索引进度、内存占用都能挂这里, 而不用各自浮一层。
          宿主这边只放**诊断信息** (会话 id / 运行模式), 不放消息计数 ——
          那个 sidebar.footer 已经有了, 同一屏出现两次一样的数字是设计事故。
          data-density 让它是全界面最紧的一条。
        */}
        <footer className={styles.statusbar} data-density="compact">
          <span>{status}</span>
          {fixture && (
            <>
              <span className={styles.statusbarDim}>·</span>
              <span>fixture · {fixture}</span>
            </>
          )}
          <Slot
            name="statusbar.item"
            props={{ messageCount: messages.length, toolCount, sessionId }}
          />
        </footer>
          </>
        )}
              </div>
            </>
          )}
        />
      </main>

      {/*
        第三栏: 插件状态面板。
        宽屏 (container >= 1080) 常驻在右侧, 窄屏变成覆盖在正文上的抽屉 ——
        **同一份 DOM, 只切定位方式**, 不是两套组件 (docs/07 F7「布局用 container query, 不做三套」)。
        这跟 composer chain 的处理是同一个原则: 布局变化不该让组件卸载重挂。
      */}
      <div className={styles.panelSlot} data-open={view === 'chat' && plugins.open ? 'true' : 'false'}>
        {view === 'chat' && plugins.open && (
          <div className={styles.rightPanelStack}>
            {selectedFile ? (
              <FileInspector file={selectedFile} onClose={() => { setSelectedFile(undefined); plugins.close() }} />
            ) : (
              <>
                <Slot.Tabs
                  name="sidebar.right.pane.tab"
                  props={{ sessionId, onOpenSettings, plugins }}
                />
                <Slot
                  name="right.panel"
                  props={{ sessionId, onOpenSettings, plugins }}
                />
                <PluginPanel graph={plugins.graph} onRefresh={plugins.refresh} onClose={plugins.close} />
              </>
            )}
          </div>
        )}
      </div>

      {fileDrag && (
        <div className={styles.dropOverlay} aria-hidden="true">
          <span>{fileDragCount > 1 ? `松开即可添加 ${fileDragCount} 张图片` : '松开即可添加图片'}</span>
        </div>
      )}

      <CommandPalette commands={paletteCommands} sessions={sessions} onSelectSession={onSelectSession} />

      {/* 飞行片 portal 到 body: 它在视口坐标里飞, 不能被任何滚动容器的 overflow 裁掉。 */}
      <FlightChip plan={chip} />
    </div>
  )
}

/**
 * 跑秒器。只在这一条消息还在流式时挂载, 卸载即清定时器 ——
 * 全屏十几条历史消息各开一个 interval 是纯浪费。
 */
function LiveElapsed({ since }: { since: number }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  const seconds = Math.max(0, Math.floor((now - since) / 1000))
  const m = Math.floor(seconds / 60)
  const s = seconds % 60
  return <>{String(m).padStart(2, '0')}:{String(s).padStart(2, '0')}</>
}

/**
 * 一条消息。
 *
 * 对话方向明确分层：用户靠右成气泡，梦靠左以正文和结果为主。
 * 执行过程默认折叠成一行“执行过程 · N 步”，最终回复不再被工具日志淹没。
 */
function MessageRow({
  message,
  index = 0,
  Slot,
  whisper = null,
  whisperDelay,
  whisperHold,
  autoFold,
  collapseCompleted = false,
  readRecord,
  readAttachment,
  onOpenFile,
  onEditMessage,
  onContinue,
  onRetry,
}: MessageRowApi) {
  if (message.role === 'system' && message.modelSwitch !== undefined) {
    const change = message.modelSwitch
    return (
      <div className={styles.modelSwitchDivider} data-model-switch={message.id} role="separator">
        <span className={styles.modelSwitchLine} aria-hidden="true" />
        <div className={styles.modelSwitchCopy}>
          <div className={styles.modelSwitchTitle}>
            <span>模型已切换 · 新上下文</span>
            {change.estimatedInputTokens !== undefined && (
              <span className={styles.modelSwitchCost}>额外约 {formatTokens(change.estimatedInputTokens)} input tokens</span>
            )}
          </div>
          <div className={styles.modelSwitchModels}>
            <code>{change.from ?? '默认模型'}</code>
            <span aria-hidden="true">→</span>
            <code>{change.to}</code>
          </div>
          <p>切换前的对话将作为文字参考再次发送，不包含工具日志。</p>
        </div>
        <span className={styles.modelSwitchLine} aria-hidden="true" />
      </div>
    )
  }

  const isUser = message.role === 'user'
  const hasRun = !isUser && (message.steps?.length ?? 0) > 0
  /* 「完成 · 00:12」: 这条回答花了多久。只在有 finishedAt 时画, 不拿当前时间凑数。 */
  const elapsedMs = !isUser && message.finishedAt !== undefined && message.finishedAt > message.at
    ? message.finishedAt - message.at
    : undefined
  const doneLabel = elapsedMs === undefined
    ? undefined
    : `${String(Math.floor(elapsedMs / 60000)).padStart(2, '0')}:${String(Math.floor((elapsedMs % 60000) / 1000)).padStart(2, '0')}`

  return (
    <div
      className={`${styles.msg} ${isUser ? styles.msgUser : ''}`}
      data-message-role={message.role}
      data-message-id={message.id}
      style={{ '--i': index } as CSSProperties}
    >
      <div className={styles.role}>
        <span className={isUser ? styles.avatarUser : styles.avatar}>{isUser ? '你' : '梦'}</span>
        {/* 用户的名字不再重复一遍: 头像那个「你」就是名字, 再写一次就成了「你 你」 */}
        {!isUser && <span className={styles.roleName}>梦</span>}
        <span className={styles.meta}>{formatTime(message.at)}</span>
        {!hasRun && (message.status === 'streaming'
          ? <span className={styles.roleLive}><i aria-hidden="true" />运行中 · <LiveElapsed since={message.at} /></span>
          : doneLabel !== undefined && <span className={styles.roleDone}>完成 · {doneLabel}</span>)}
        {whisper && (
          <WaitBubble state={whisper} anchor="avatar" delayMs={whisperDelay} holdMs={whisperHold} />
        )}
      </div>

      {/*
        工具区接 compact 密度: 工具输出天生是"机器产物", 一行一条、越紧越好读;
        而正文需要呼吸感。密度是继承的 CSS 变量, 写在这一层只影响工具卡。
      */}
      {hasRun && onOpenFile ? (
        <RunTimeline
          message={message}
          collapseCompleted={collapseCompleted}
          autoFold={autoFold}
          readRecord={readRecord}
          Slot={Slot}
          onOpenFile={onOpenFile}
        />
      ) : message.tools.length > 0 && (
        <details className={styles.toolsDetails} data-density="compact" open={message.tools.some((tool) => tool.status === 'running')}>
          <summary className={styles.chainHead}>
            <span>执行过程</span>
            <span>· {message.tools.length} 步</span>
            <span className={styles.chainStatus}>
              {message.tools.some((tool) => tool.status === 'running') ? '进行中' : '已完成'}
            </span>
          </summary>
          <div className={styles.tools}>
            {message.tools.map((tool) => {
              const card: ToolCardApi = { tool, autoFold, readRecord }
              return (
                <Slot
                  key={tool.callId}
                  name="conversation.tool"
                  props={card}
                  fallback={<ToolCard {...card} />}
                />
              )
            })}
          </div>
        </details>
      )}

      {message.attachments !== undefined && message.attachments.length > 0 && (
        <div className={styles.messageAttachments} aria-label="消息附件">
          {message.attachments.map((attachment) => (
            <MessageAttachmentCard key={attachment.id} attachment={attachment} readAttachment={readAttachment} />
          ))}
        </div>
      )}

      {(!hasRun || message.status !== 'streaming') && (message.text || message.status === 'streaming') && (
        <div className={isUser ? styles.bodyUser : styles.body}>
          {/*
            助手的话过完整 Markdown, 用户的话只做裸链接识别 —— 不擅自解释用户输入里的 * / #。
            不是双标: 模型输出里 `**`、`-`、``` 是它表达结构的正常方式; 而用户
            手打的一句话里出现星号, 多半就是想打一个星号。
            光标由 Markdown 内部挂到最后一个块里 —— 挂在外面会掉到下一行。
          */}
          {isUser ? <AutolinkText text={message.text} /> : <Markdown text={message.text} caret={message.status === 'streaming'} />}
          {isUser && message.status === 'streaming' && <span className={styles.caret} aria-hidden="true" />}
        </div>
      )}

      {message.status === 'error' && (
        <div className={styles.errorBox}>
          <span className={styles.errorCode}>{message.errorCode ?? 'error'}</span>
          {/*
            错误文案带值: 用户复制去搜、去贴给后端, 是这条链路上最短的排查路径。
            只放一个 "失败了" 等于让用户自己复述现场。
          */}
          <span className={styles.errorText}>{message.error}</span>
          <span className={styles.errorActions}>
            {onRetry !== undefined && (
              <button type="button" className={styles.messageUtility} onClick={onRetry} title="把上一条消息放回输入框重试">
                <RefreshIcon /> 重试
              </button>
            )}
            <CopyButton label="复制错误信息" text={[message.errorCode, message.error].filter(Boolean).join(': ')} />
          </span>
        </div>
      )}

      {message.status !== 'streaming' && message.text && (
        <div className={styles.actions}>
          <CopyButton label={isUser ? '复制这条消息' : '复制回复'} text={message.text} />
          {isUser && onEditMessage !== undefined && (
            <button type="button" className={styles.messageUtility} onClick={() => onEditMessage(message.text)} title="放回输入框重新编辑">
              <EditIcon /> 编辑
            </button>
          )}
          {!isUser && onContinue !== undefined && (
            <button type="button" className={styles.messageUtility} onClick={onContinue} title="把“继续”放进输入框">
              继续 →
            </button>
          )}
          <Slot name="conversation.actions" props={{ text: message.text }} />
        </div>
      )}
    </div>
  )
}

function MessageAttachmentCard({
  attachment,
  readAttachment,
}: {
  attachment: NonNullable<Message['attachments']>[number]
  readAttachment?: (attachmentId: string) => Promise<{ id: string; mime: string; dataBase64: string }>
}) {
  const [loaded, setLoaded] = useState<{ mime: string; dataBase64: string } | undefined>(
    attachment.dataBase64 === undefined ? undefined : { mime: attachment.mime, dataBase64: attachment.dataBase64 },
  )

  useEffect(() => {
    if (loaded !== undefined || readAttachment === undefined) return
    let alive = true
    void readAttachment(attachment.id)
      .then((content) => {
        if (alive) setLoaded(() => ({ mime: content.mime, dataBase64: content.dataBase64 }))
      })
      .catch(() => {
        // 附件被清理 / 老后端没有 op：保留文件名卡，不把一条历史消息炸掉。
      })
    return () => {
      alive = false
    }
  }, [attachment.id, loaded, readAttachment])

  return (
    <div className={styles.messageAttachment} data-message-attachment={attachment.id}>
      {loaded !== undefined ? (
        <img src={`data:${loaded.mime};base64,${loaded.dataBase64}`} alt="" />
      ) : (
        <span aria-hidden="true">图</span>
      )}
      <b>{attachment.name}</b>
    </div>
  )
}

function formatTokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 1000) return `${(value / 1000).toFixed(1)}K`
  return String(value)
}

function formatTime(at: number): string {
  const d = new Date(at)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}
