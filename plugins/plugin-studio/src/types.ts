import type { AdapterKind } from './manifest.ts'

export type PluginKind = 'backend' | 'frontend' | 'fullstack'
export type FrontendUiMode = 'feature' | 'slot'

export interface ScaffoldOptions {
  id: string
  output: string
  packageName?: string
  kind?: PluginKind
  adapter?: AdapterKind
  sourcePackage?: string
  description?: string
  source?: string
  /** 前端插件注册的宿主 slot；默认 settings.section。 */
  slot?: string
  /** slot 菜单显示名；默认插件 id。 */
  slotLabel?: string
  /** 前端形态：feature=侧栏入口+页面壳，slot=直接挂一个自由 UI。 */
  uiMode?: FrontendUiMode
}

export interface ScaffoldResult {
  output: string
  id: string
  packageName: string
  kind: PluginKind
  adapter?: AdapterKind
  source?: string
  slot?: string
  slotLabel?: string
  uiMode?: FrontendUiMode
}

export interface ValidationResult {
  ok: boolean
  errors: string[]
  warnings: string[]
}

export interface BuildResult {
  output: string
  backend: boolean
  client: boolean
}

export interface PackResult {
  file: string
  name: string
  version: string
}

export interface VerifyResult {
  ok: boolean
  details: string[]
}
