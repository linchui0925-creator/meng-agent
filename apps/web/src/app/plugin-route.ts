/** 功能型插件 UI 路由的纯函数。App 只负责把状态接到 hash 和渲染树。 */
export function pluginRouteHash(route: string): string {
  return `#/plugins/${encodeURIComponent(route)}`
}

export function pluginRouteFromHash(hash: string): string | undefined {
  const match = /^#\/plugins\/([^/?#]+)$/.exec(hash)
  if (!match?.[1]) return undefined
  try {
    return decodeURIComponent(match[1])
  } catch {
    return undefined
  }
}

export function isPluginRouteHash(hash: string): boolean {
  return pluginRouteFromHash(hash) !== undefined
}
