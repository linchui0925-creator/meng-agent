# {{packageName}}

{{description}}

这是功能型侧栏插件的通用页面壳。侧栏入口和 `/plugins/{{id}}` UI 路由由工坊自动注册。

## 只需要修改

- `src/feature.tsx`：业务组件和 `sidebarFeature({...})` 声明。
- `src/feature.css`：局部样式，只使用 `--meng-*` 主题 token。

不要重写 `client-entry.tsx`、`package.json`、`tsconfig.json` 或 `vite.config.ts`。
要把插件做成宠物、悬浮球、环境动效等自由 UI 时，不要使用本页面壳，改为直接注册
宿主已经声明的 slot；需要屏幕级视觉时从 root-scoped slot 自行 portal。
