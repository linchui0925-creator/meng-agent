# @meng/plugin-plane-flight

一架飞机在会话区上空飞翔：识别输入框状态变化，依次呈现「输入中盘旋 → 准备发射 → 发射弹药飞向用户消息 → 飞到模型输出内容位置」的动画。纯前端 overlay 插件，挂载 shell.overlay。

```bash
pnpm install
pnpm build
pnpm pack
```

前端产物：`client/client.js`。共享依赖由宿主提供。
