# @meng/plugin-scratchpad

随手记 / 灵感速记：侧边栏输入框，按日期落成 markdown，支持搜索、删除，并给 AI 提供搜索与读取笔记的工具。

## 用法

左侧栏点「随手记」，在输入框里写，按 `Ctrl / ⌘ + Enter`（或点「记下」）保存。单独按 Enter 是换行。

- 默认列出最近 30 天的条目，按日期倒序，同一天内最新的在最上面。
- 搜索框搜的是**全部**历史，不受 30 天限制，忽略大小写。
- 删除要点两下：先点垃圾桶，再点「确认删除」。

## 数据放在哪

`<MENG_DATA_DIR>/scratchpad/YYYY-MM-DD.md`，一天一个文件。纯文本，任何编辑器都能直接打开改：

```markdown
# 2026-12-04

- 11:09 第一条
- 11:13 第二条
  第二条的续行（两个空格缩进，属于同一条）
```

规则：

- 只有 `- HH:mm 内容` 这种行算条目，其余行（标题、空行、你自己加的段落）原样保留，删除条目时不会动它们。
- 一条内容里的多行会缩进两格存成续行，读回来还原成换行。
- 空行会被去掉，行尾空格会被去掉，单条最多 4000 个字符。
- 条目 id 是 `日期:行号`，删除时带上页面看到的内容做核对；如果你在编辑器里改过那个文件，页面要刷新一下再删。

笔记在数据目录里，跟程序分开：升级、重装、卸载插件都不会动它。

## 给 AI 的工具

| 工具 | 作用 |
| --- | --- |
| `scratchpad_search` | 按关键词搜全部随手记，参数 `query`、`limit`（默认 50，最多 200） |
| `scratchpad_read` | 读某一天的全部随手记，参数 `date`（`YYYY-MM-DD`，省略则取最近有笔记的一天） |

两个都是只读工具，归在 `scratchpad` 分组，可以在设置里整组关掉。

## 页面调用的网页 op

`scratchpad.list`（`days`）、`scratchpad.add`（`text`）、`scratchpad.search`（`query`、`limit`）、`scratchpad.remove`（`id`、`text`）。
返回 `{ ok: true, ... }` 或 `{ ok: false, error }`，页面直接把 `error` 显示出来。

## 业务入口

- `src/store.ts`：存储层（读写 markdown、搜索、删除），不依赖梦的任何能力面。
- `src/index.ts`：后端，注册两个 AI 工具和四个网页 op。
- `src/feature.tsx` / `src/feature.css`：页面正文，只用 `--meng-*` 主题 token。
- `src/types.ts`：前后端共用的 `Note` 形状。

侧栏入口、页面壳、返回按钮、滚动和路由由工坊生成，不要重写 `client-entry.tsx`。

```bash
pnpm install
pnpm build
node --test test/store.test.mjs   # 需要先构建出 dist/
pnpm pack
```
