/**
 * 启动地址里的测试参数只服务本次页面，不应该跟着刷新一直存在。
 *
 * `transport=fixture` / `fixture` 会把页面切到脚本化内核；`auto` 会自动再发一遍
 * 测试消息；`gap` 只控制假流速度。清理时保留主题、设置页、面板和 hash 路由。
 */
export function cleanTestQuery(href: string): string | undefined {
  const url = new URL(href)
  const fixtureStale = url.searchParams.has('fixture')
  const fixtureMode = url.searchParams.get('transport') === 'fixture' || fixtureStale
  const keys = ['auto', 'gap', ...(fixtureMode ? ['transport', 'fixture'] : [])]
  const present = keys.filter((key) => url.searchParams.has(key))
  if (present.length === 0) return undefined
  for (const key of present) url.searchParams.delete(key)
  return url.toString()
}

/**
 * 自动化验收依赖“刷新后仍是 fixture”；真实用户刷新则要回真实入口。
 * `navigator.webdriver` 是浏览器给出的自动化标记，不需要额外传测试开关。
 */
export function cleanTestQueryForRuntime(href: string, webdriver: boolean): string | undefined {
  return webdriver ? undefined : cleanTestQuery(href)
}

/** 真实浏览器刷新 fixture 地址时，直接回真实入口；自动化环境保留 fixture。 */
export function fixtureRefreshTarget(
  href: string,
  navigationType: string,
  webdriver: boolean,
): string | undefined {
  if (webdriver || navigationType !== 'reload') return undefined
  const url = new URL(href)
  return url.searchParams.get('transport') === 'fixture' ? cleanTestQuery(href) : undefined
}
