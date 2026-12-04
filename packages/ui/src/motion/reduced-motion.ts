/**
 * 减动效: 系统偏好 + 页面开关, 任一为真就当减动效处理。
 *
 * 减动效不只是「动画变快」: 流动层直接不启 GPU, 告警闪段只留极淡的一下,
 * 入场动画的 delay 也要归零 —— 否则半透明的元素会永远停在半路。
 */
import { useEffect, useState } from 'react'

const QUERY = '(prefers-reduced-motion: reduce)'

/** 系统级的减动效偏好。 */
export function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && window.matchMedia(QUERY).matches
}

/** 跟着系统偏好走; 用户在系统里改了会实时跟上。 */
export function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(prefersReducedMotion)
  useEffect(() => {
    const media = window.matchMedia(QUERY)
    const onChange = (): void => setReduced(media.matches)
    onChange()
    media.addEventListener('change', onChange)
    return () => media.removeEventListener('change', onChange)
  }, [])
  return reduced
}
