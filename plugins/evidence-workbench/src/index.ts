import type { Ctx, Disposer } from '@meng/core'
import type { PromptService } from '@meng/prompt'
import { dedupeMarkers, hasValidationAfterLastWrite, snapshotCurrentRun, type RunMarker } from '@meng/run-state'
import type { SessionService } from '@meng/session'

export const name = 'meng-plugin-evidence-workbench'
export const inject = ['session', 'prompt']

export interface Config {
  maxMarkers?: number
}

export function apply(ctx: Ctx, config: Config = {}): Disposer {
  const session = ctx.get<SessionService>('session')
  const prompt = ctx.get<PromptService>('prompt')
  if (!session || !prompt) throw new Error('evidence-workbench 需要 session / prompt')
  // memory 统一投影 <runtime-state>；本插件只作为未装 memory 时的兼容回退。
  if (ctx.get('memory')) return () => {}
  const maxMarkers = Math.max(4, Math.floor(config.maxMarkers ?? 24))

  return prompt.runtimeSection({
    id: 'task/evidence',
    order: 147,
    render: (renderCtx, input) => {
      if (renderCtx.get('memory') || !input?.sessionId) return ''
      const snapshot = snapshotCurrentRun(session.read(input.sessionId))
      if (!snapshot || snapshot.markers.length === 0) return ''
      const shown = dedupeMarkers(snapshot.markers).slice(-maxMarkers)
      const hidden = Math.max(0, dedupeMarkers(snapshot.markers).length - shown.length)
      const lines = [
        '<task-evidence>',
        'This snapshot records task action state without tool output bodies. It prevents duplicate reads; it does not mean the referenced files are fully understood.',
        `modified_files: ${snapshot.modifiedFiles.length ? snapshot.modifiedFiles.join(', ') : 'none'}`,
        `validation_after_last_write: ${hasValidationAfterLastWrite(snapshot) ? 'yes' : 'no'}`,
        ...shown.map(markerLine),
        ...(hidden > 0 ? [`- ... ${hidden} older markers collapsed`] : []),
        '</task-evidence>',
      ]
      return lines.join('\n')
    },
  })
}

function markerLine(marker: RunMarker & { count: number }): string {
  const target = marker.target ? ` · ${marker.target}` : ''
  const verification = marker.verification && marker.verification !== 'command'
    ? ` · ${marker.verification}`
    : ''
  const count = marker.count > 1 ? ` · x${marker.count}` : ''
  return `- ${marker.kind}: ${marker.tool}${target}${verification} · ${marker.status}${count}`
}
