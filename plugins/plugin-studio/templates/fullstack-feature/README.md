# {{packageName}}

{{description}}

这是全栈功能型插件骨架：后端注册 AI 工具和网页 op，前端注册左侧侧栏入口与 `/plugins/{{id}}` 页面路由。

## 业务入口

- `src/index.ts`：后端工具、`{{id}}.echo` / `{{id}}.list` / `{{id}}.add` 网页 op。
- `src/store.ts`：JSON 文件持久化，数据写在 `<MENG_DATA_DIR>/{{id}}/`。不需要持久化就删掉它和 `index.ts` 里的 store。
- `src/feature.tsx`：页面正文；`invoke(op, payload)` 直接调用后端网页 op。
- `src/feature.css`：局部样式，只使用 `--meng-*` 主题 token。

侧栏入口、页面壳、返回按钮、滚动和路由由工坊生成，不要重写 `client-entry.tsx`。
需要宠物、悬浮球、环境动效等自由 UI 时改用 `uiMode: "slot"`。

```bash
pnpm install
pnpm build
pnpm pack
```
