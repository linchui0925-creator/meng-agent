# @meng/plugin-prompt-docs

管理并注入三份可编辑提示文档：

- `system.md`：梦的默认身份和工作方式，始终生效
- `user.md`：用户身份和长期偏好，可选开启
- `agent.md`：当前项目规范，可选开启；兼容 `AGENTS.md`

## 行为

- 文档内容按 `system > user > agent` 的顺序进入系统提示。
- 插件包、README、脚手架源码不会整包注入。
- 保存后下一轮对话立即生效。
- 文件上限默认 64 KB，避免误粘贴超大内容挤满上下文。

## 存储

- `system.md`、`user.md`：`<MENG_DATA_DIR>/prompts/`
- `agent.md`：当前工作区根目录；没有时兼容读取 `AGENTS.md`

## 测试

```bash
node --experimental-strip-types test/prompt-docs.ts
```
