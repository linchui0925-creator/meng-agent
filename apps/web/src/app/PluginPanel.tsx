/**
 * 插件状态面板。
 *
 * 数据只有一处来源: `plugin.graph` op 返回的 `{ nodes }` —— 与 `meng graph` 终端命令、
 * `/api/runtime/graph` 是**同一份真相**。面板不做任何推断, 不拼装、不"美化"状态,
 * 否则排障时看到的东西和内核实际认为的东西会分家。
 *
 * 视觉走 docs/14-plugin-panel-design.md: 宿主与插件共用 `@meng/ui` 的三件套
 * (PanelShell / PanelGroup / PanelRow), 所以这个面板和插件自己做的侧栏面板长得一样。
 *
 * 三条改版后的决定:
 *
 *  1. **按状态分组**, 不再是 N 行同构列表。26 个插件里 24 个在跑 —— 那是背景噪音,
 *     用户打开这个面板 99% 是为了看"哪个没起来"。分组把「有没有问题」放在第一眼。
 *
 *  2. **技术 id 降级**。第一眼是给人读的名字 (`node.name`), id 退到次级行 ——
 *     它排障时有用, 但不该当标题。id 当标题是调试视图的签名。
 *
 *  3. **状态用点, 不用文字**。点有颜色语义, 文字只在展开详情里出现 ——
 *     因为「文字状态词」一旦和名字平级, 每个字都在喊。
 *
 * 颜色语义 (与 tokens.css 对齐, 不要各自发明):
 *   active  = live   「在跑」不是「成功」。positive 留给一次性结果, 常驻状态用 live。
 *   loading = live + 脉冲   也在跑, 只是还没跑起来
 *   pending = warning 等依赖, 不是错误 —— 这是本面板最容易被画错的一格
 *   failed  = danger
 *   其余     = fg-muted (discovered/disabled/disposed 都是"不在场上")
 */

import { useState } from 'react'

import { IconButton, PanelGroup, PanelRow, PanelShell, Tooltip } from '@meng/ui'

import { CopyButton } from './CopyButton.tsx'
import { CloseIcon, RefreshIcon } from './icons.tsx'
import styles from './App.module.css'

import type { PluginGraphState, PluginStatus } from './layout.ts'

const STATUS_TEXT: Record<PluginStatus, string> = {
  discovered: '已发现',
  pending: '等依赖',
  disabled: '已禁用',
  loading: '装载中',
  active: '运行中',
  failed: '装载失败',
  disposed: '已卸载',
}

/** 问题优先。数字越小越靠前 */
const STATUS_RANK: Record<PluginStatus, number> = {
  failed: 0,
  pending: 1,
  loading: 2,
  active: 3,
  discovered: 4,
  disabled: 5,
  disposed: 6,
}

const STATUS_TONE: Record<PluginStatus, 'live' | 'warning' | 'danger' | 'idle'> = {
  failed: 'danger',
  pending: 'warning',
  loading: 'live',
  active: 'live',
  discovered: 'idle',
  disabled: 'idle',
  disposed: 'idle',
}

/**
 * 分组。四组, 顺序即优先级 —— 问题永远在最上面。
 *
 * 为什么把 loading 单独一组而不是并进 active: 它是**在动的**, 而 active 是稳态。
 * 并在一起的话, 用户会分不清哪个插件还在装载 —— 而"还在装载"恰恰是等待时最该知道的事。
 */
const GROUPS: Array<{ key: string; label: string; statuses: PluginStatus[] }> = [
  { key: 'problem', label: '需要处理', statuses: ['failed', 'pending'] },
  { key: 'loading', label: '装载中', statuses: ['loading'] },
  { key: 'active', label: '运行中', statuses: ['active'] },
  { key: 'other', label: '其它', statuses: ['discovered', 'disabled', 'disposed'] },
]

export interface PluginPanelProps {
  graph: PluginGraphState
  onRefresh: () => void
  onClose: () => void
}

export function PluginPanel({ graph, onRefresh, onClose }: PluginPanelProps) {
  const [expanded, setExpanded] = useState<string | null>(null)

  const nodes = [...graph.nodes].sort(
    (a, b) => (STATUS_RANK[a.status] ?? 9) - (STATUS_RANK[b.status] ?? 9) || a.id.localeCompare(b.id),
  )
  const active = nodes.filter((n) => n.status === 'active').length
  const broken = nodes.filter((n) => n.status === 'failed' || n.status === 'pending').length

  const byGroup = GROUPS.map((group) => ({
    ...group,
    items: nodes.filter((node) => group.statuses.includes(node.status)),
  })).filter((group) => group.items.length > 0)

  return (
    <aside className={styles.panel} aria-label="插件状态" data-plugin-panel="">
      <PanelShell
        title="插件"
        /* 计数用「运行中/总数」而不是只给总数: 一眼能判断"全起来了没有" */
        summary={`${active}/${nodes.length}`}
        tone={broken > 0 ? 'warning' : 'neutral'}
        actions={
          <>
            <Tooltip label="刷新">
              <IconButton aria-label="刷新插件状态" size="sm" onClick={onRefresh} disabled={graph.loading}>
                <RefreshIcon />
              </IconButton>
            </Tooltip>
            <Tooltip label="关闭面板">
              <IconButton aria-label="关闭插件面板" size="sm" onClick={onClose}>
                <CloseIcon />
              </IconButton>
            </Tooltip>
          </>
        }
        footer={graph.at ? `更新于 ${new Date(graph.at).toLocaleTimeString()}` : '尚未读取'}
      >
        {graph.error ? (
          /*
            查询失败 ≠ 没有插件。这两种情况在界面上长得像, 但处理方式完全相反:
            前者要去查内核, 后者要去查配置。所以文案必须点明「拿不到」。
          */
          <div className={styles.panelError}>
            <div className={styles.panelErrorTitle}>拿不到插件状态</div>
            <div className={styles.panelErrorBody}>{graph.error}</div>
            <CopyButton label="复制错误" text={graph.error} />
          </div>
        ) : nodes.length === 0 ? (
          <div className={styles.panelEmpty}>{graph.loading ? '读取中…' : '内核里没有装载任何插件'}</div>
        ) : (
          byGroup.map((group) => (
            <PanelGroup key={group.key} label={group.label} count={group.items.length}>
              {group.items.map((node) => {
                const open = expanded === node.id
                return (
                  <PanelRow
                    key={node.id}
                    status={STATUS_TONE[node.status] ?? 'idle'}
                    /* 只有真的在动才脉冲。active 是稳态, 不闪。 */
                    pulse={node.status === 'loading'}
                    /* 第一眼是人读的名字, 技术 id 退到次级行 */
                    label={node.name || node.id}
                    secondary={node.id}
                    expanded={open}
                    onClick={() => setExpanded(open ? null : node.id)}
                  >
                    <Detail label="名称" value={node.name} />
                    {node.missing?.length ? (
                      <Detail label="缺少依赖" value={node.missing.join(', ')} tone="warning" />
                    ) : null}
                    {node.error ? (
                      <div className={styles.detailRow}>
                        <span className={styles.detailLabel}>错误</span>
                        <span className={styles.detailError}>{node.error}</span>
                      </div>
                    ) : null}
                    {node.inject?.length ? (
                      <Detail label="依赖" value={node.inject.join(', ')} />
                    ) : null}
                    {node.client ? (
                      <Detail
                        label="前端面"
                        value={[
                          node.client.immediately ? '立即加载' : '按需加载',
                          node.client.platforms?.join('/') ?? '全平台',
                          node.client.slots?.length ? `占 ${node.client.slots.join(', ')}` : '',
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      />
                    ) : null}
                    {node.since ? <Detail label="状态变更" value={timeAgo(node.since)} /> : null}
                    <Detail label="状态" value={STATUS_TEXT[node.status] ?? node.status} />
                  </PanelRow>
                )
              })}
            </PanelGroup>
          ))
        )}
      </PanelShell>
    </aside>
  )
}

function Detail({ label, value, tone }: { label: string; value: string; tone?: 'warning' }) {
  return (
    <div className={styles.detailRow}>
      <span className={styles.detailLabel}>{label}</span>
      <span className={tone === 'warning' ? styles.detailWarn : styles.detailValue}>{value}</span>
    </div>
  )
}

function timeAgo(at: number): string {
  const delta = Date.now() - at
  if (delta < 60_000) return '刚刚'
  if (delta < 3_600_000) return `${Math.floor(delta / 60_000)} 分钟前`
  return `${Math.floor(delta / 3_600_000)} 小时前`
}
