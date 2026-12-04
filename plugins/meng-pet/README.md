# @meng/plugin-meng-pet

「梦」本人的桌宠：住在屏幕角落的小梦，随呼吸起伏、偶尔眨眼，被拖到哪就待在哪。

## 她能做什么

- **待着**：右上角呼吸起伏，随机间隔眨眼；可以拖动，位置记在本地，下次回来还在原地。
- **被戳**：点一下回一句闲话（本地，不惊动模型，离线也有效）。
- **被 AI 叫**：模型调用 `meng-pet_say` 工具，台词变成她嘴边的气泡，同时进入对话历史。

## 坐哪个位

`shell.overlay` —— 规范明写「宠物、悬浮球和全局浮层用它」
（`plugins/plugin-studio/PLUGIN_SPEC.md` §自由 UI 插件）。

不是 `conversation.decorations`：那个位子的位置写死在会话区上方，跟着内容流走，
是个装饰层，不是宠物该待的地方。

## 台词怎么传到前端

走**闭集内**的下行事件 `tool/completed`，不发明自定义事件类型。
下行事件类型是闭集（`docs/06-api-contract.md` §2），插件发明新 type 的话前端会直接丢弃，
那样插件自己发的事件在别处永远是静默失效。前端订阅后按工具名 `meng-pet_say` 过滤。

## 构建

```bash
pnpm install
pnpm build      # tsc → dist/，vite → client/client.js
pnpm pack
```

前端产物：`client/client.js`。React 等共享模块由宿主提供（构建期 external），插件不带第二份 React。
