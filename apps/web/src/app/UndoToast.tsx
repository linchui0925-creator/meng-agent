import { useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'

import { CheckIcon } from './icons.tsx'
import styles from './UndoToast.module.css'

export interface UndoToastProps {
  text: string
  actionLabel?: string
  onAction?: () => void
  onClose: () => void
}

/** 一次操作后的轻提示。需要撤销的动作必须在这里给回来路，过期后自动收起。 */
export function UndoToast({ text, actionLabel, onAction, onClose }: UndoToastProps) {
  const close = useRef(onClose)
  close.current = onClose

  useEffect(() => {
    const timer = window.setTimeout(() => close.current(), 6500)
    return () => window.clearTimeout(timer)
  }, [])

  return createPortal(
    <div className={styles.toast} role="status" aria-live="polite" data-undo-toast="">
      <span className={styles.icon} aria-hidden="true"><CheckIcon /></span>
      <span className={styles.text}>{text}</span>
      {actionLabel !== undefined && onAction !== undefined && (
        <button type="button" className={styles.action} onClick={onAction}>
          {actionLabel}
        </button>
      )}
      <button type="button" className={styles.close} aria-label="关闭提示" onClick={onClose}>×</button>
    </div>,
    document.body,
  )
}
