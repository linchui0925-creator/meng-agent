# 梦插件包规范 v1

## 包结构

```text
plugin-id/
├── package.json
├── tsconfig.json
├── meng.patch.yml
├── adapter.manifest.yml    # 适配器插件必需
├── README.md
├── src/
│   ├── index.ts
│   └── client-entry.tsx   # 前端或全栈插件
├── dist/                  # 构建产物：JavaScript + .d.ts
└── client/client.js       # 前端或全栈插件
```

分发格式为 npm `.tgz`。只分发 `files` 白名单中的产物，不包含 `src/`、`test/`、临时目录和密钥。

## package.json

必须声明：

- `name`、`version`、`type: "module"`、`main`、`types`、`exports`。
- `files` 包含 `dist`；前端包还包含 `client`。
- `engines.node: ">=22"`。
- `peerDependencies["@meng/core"]`，核心契约由宿主提供。
- 功能型前端使用 `@meng/ui` 的共享页面壳时，同时声明 `peerDependencies["@meng/ui"]`；
  构建和隔离验证会把它链接到宿主提供的同一实例。
- `meng.plugin.apiVersion: 1`、`id`、`patch: "./meng.patch.yml"`。
- 前端包声明 `meng.client.platforms`、`immediately`、`slots`。
- 适配器包声明 `meng.adapter`、`meng.compatibility`、`meng.permissions`；可选
  `meng.install`、`meng.activationEvents`、`meng.sharedPackages`。
- 要顶替已有功能时声明 `meng.replaces`，见「替换已有功能」。
- 不得使用 `private: true`。

`exports["."]` 同时提供 `types` 和 `default`，使包自引用和现有 loader 都能解析。

## 适配器清单

```yaml
source:
  kind: library | cli | http | sidecar | mcp | ui
  package: upstream-package
  version: 1.2.3
runtime:
  mode: in-process | child-process | remote
  dataRoot: .meng/plugin-id
capabilities:
  prompt: true
  tools: [tool_name]
  web: [plugin.status]
compatibility:
  reusable: [audit, store-core]
  mapped: [prompt, tools, web]
  unsupported: [electron-asar, host-patch]
```

规则：

- `source.kind` 必须与 `package.json` 的 `meng.adapter.kind` 一致。
- `runtime.mode` 必须显式写；不能靠猜。
- `unsupported` 必须诚实列出。
- 项目源码默认只读，适配层不得复制业务实现。

## Profile 清单

安装目录使用 profile 模型：

```text
.meng/profiles/<profile>/
├── package.json
├── meng.patch.yml
├── package-lock.json
└── node_modules/
```

profile 的 `package.json`：

```json
{
  "meng": {
    "profile": {
      "bundles": ["@meng/plugin-x"],
      "plugins": {
        "@meng/plugin-x": { "enabled": true }
      }
    }
  }
}
```

校验要求：

- `bundles` 必须是字符串数组；允许空数组，表示 profile 还没装插件。
- 每个 bundle 必须在 `dependencies` 中声明。
- `plugins` 的键必须属于 `bundles`。
- profile 数据目录、日志、缓存与程序包分离。

工坊提供 profile 工具：

- `studio_profile_list`
- `studio_profile_add`
- `studio_profile_set`
- `studio_profile_remove`

这些工具只维护清单，不在后台偷偷联网安装依赖。

## 清单

```yaml
- insert:
    - id: example
      name: '@meng/plugin-example'
```

`id` 使用小写 kebab-case；`name` 与包名一致。加载顺序只由 `inject` 能力依赖决定。

## 后端入口

入口导出：

- `name`：插件标识。
- `inject`：所需能力面，例如 `["tools"]`。
- `apply(ctx, config)`：注册工具、提示、事件或服务。
- `invariant`：至少一条真实健康检查。

使用 `ctx.get(name)` 获取其他模块能力，不导入其他插件内部文件。所有注册使用 `ctx.effect`，确保失败回滚和卸载清理。工具写操作设置 `mutates: true`，长任务设置 `timeoutMs` 并处理 `call.signal`。工具名在整个 Dream 中唯一；默认使用 `<plugin-id>_<action>`，安装时若与已启用插件冲突会拒绝。

## 前端入口

浏览器产物只调用 `__MENG_LOADER__.load({ id, factory })`，顶层不得操作 DOM。实际注册在 `factory.apply` 内完成。

- 只注册宿主已声明的 slot。
- React、React DOM 和 `@meng/*` 共享模块必须 external，通过 `__MENG_REQUIRE__` 获取。
- 样式使用 `<style data-plugin="插件 id">`，卸载时移除。
- slot、事件、样式和其他副作用都必须可卸载。
- 后端 `meng.client.slots` 只声明使用位置，不等于实际注册。

### 功能型侧栏插件

`kind: "frontend" | "fullstack"`、`slot: "sidebar.panellist"` 且 `uiMode: "feature"` 时，工坊生成通用功能页脚手架：

- `client-entry.tsx` 固定调用 `mountSidebarFeature(...)`。
- `feature.tsx` 用一行 `defineSidebarFeature({ title, icon, view })` 声明业务页面。
- 自动占用 `sidebar.panellist` 和 `main`。
- UI 路由自动分配为 `/plugins/<plugin-id>`。
- 页面壳统一负责返回、标题、滚动、焦点和卸载；业务只改 `feature.tsx` / `feature.css`。
- `fullstack` 同时生成后端工具入口和网页 op，不需要再读宿主源码补接线。

### 前后端调用

功能页的 `view` 会收到 `invoke(op, payload)`。

- 浏览器只调用后端已注册的网页 op，不直接调用 AI 工具。
- 后端用 `ctx.get("web").op("<plugin-id>.action", handler)` 暴露页面操作。
- AI 工具用 `ctx.get("tools").register(...)` 单独注册；两者可复用同一业务函数。
- 数据目录从 `MENG_DATA_DIR` 派生，插件数据写入 `<dataDir>/<plugin-id>/`。

### 自由 UI 插件

宠物、悬浮球、环境动效、画布或整窗实验界面不使用功能页壳。它们只能使用宿主已经声明的 slot：

- `root`：框架预置根插槽，完整替换根渲染树。
- 左侧入口用 `sidebar.panellist`；设置页用 `settings.section`；主面板用 `main`；右侧标签页用 `sidebar.right.pane.tab`。
- 宠物、悬浮球和全局浮层用 `shell.overlay`，不要再从侧栏组件里 portal 模拟。
- 对话区装饰用 `conversation.decorations` 或对话组件自己声明的子 slot。
- `composer` / `conversation.message` / 其他已有 slot：只替换对应结构。

自由 UI 插件拥有完整视觉控制权，但必须自行清理 DOM、事件、定时器、全局样式和 Canvas/WebGL 资源。

## 外部功能适配

外部源码默认只读，适配结果写入不存在的新目录。保留原功能的输入、输出和错误边界，将入口改为梦的生命周期与能力注入，不复制密钥，不执行来源不明的安装脚本。

## 替换已有功能

插件可以声明「我要顶替谁」。**只声明不生效**：必须用户在插件中心点头，批准记录写进
profile，装载时「声明 + 已批准」齐全才真的顶替，并留下一条 shadow 记录。用户随时可以
撤销，撤销后被顶掉的一方在下次装载时回来。

```json
{
  "meng": {
    "replaces": [
      { "kind": "capability", "target": "loop", "reason": "更省 token 的循环实现" },
      { "kind": "tool", "target": "read", "reason": "带缓存的 read" },
      { "kind": "prompt-section", "target": "core/persona", "reason": "换一套人设" },
      { "kind": "policy", "target": "write", "reason": "写文件前先备份" },
      { "kind": "plugin", "target": "dsh-purge", "reason": "整套换掉" }
    ]
  }
}
```

规则：

- `kind` 只接受 `capability` / `tool` / `prompt-section` / `policy` / `plugin`；
  `target` 是被顶替的资源 id（能力面名、工具名、提示分区 id、策略 id、插件 id 或包名）。
- `reason` 建议必写：安装时原样摆给用户看，没写理由的声明只会得到一条警告。
- 批准按 `kind:target` 逐条记录；用户没点头的条目不装，乱给一个没声明的 key 也不算数。
- 不许顶替自己（`kind: plugin` 且 `target` 是自己的 id 或包名）：清单写错，直接拒，不弹窗。
- 同一个 key 被两个插件声明 = 装载冲突，两个都装不上。
- 用户取消 = 一个字节都不写；启用同样要过这道闸门，关掉不拦。
- 增强型资源（waterfall / priority / chain slot）不需要声明，它们本来就能叠加。

## 签名与市场

- 插件发行包使用 detached Ed25519 签名：`<plugin>.tgz.sig.json`。
- 信任公钥存独立 trust store；未信任 keyId 一律拒绝。
- 安装可要求 `requireSignature=true`，同时校验 SHA-256。
- 市场使用静态 catalog JSON：插件、发布者、版本、下载地址、镜像、通道、SHA-256、签名和兼容信息。
- catalog 自身也使用 detached Ed25519 签名。
- 更新检查按 stable / beta 通道比较已安装版本与 catalog 最新版本。
- 撤销列表可按插件、版本、SHA-256、发布者 keyId 拒绝安装。
- 下载支持 mirrors 顺序回退。
- 市场安装先下载到临时目录，再走同一安装事务。
- 插件工坊设置页提供基础市场面板：搜索、检查更新、安装。
- 发布者库记录公钥、keyId、状态和角色；暂停发布者后市场安装拒绝。
- rollout 0-100 使用稳定哈希分桶；同一用户同一版本结果稳定。
- 官方市场源可配置优先级、签名和 trust store。
- 本地遥测只写 `.meng` 数据目录：安装、更新、卸载、Worker 崩溃、评分和兼容反馈。
- 遥测不上传网络，不记录对话、密钥或文件内容。

## 安装事务

`studio_install` 只接受**自包含** tgz：

- 包已包含全部运行产物；
- `dependencies` 必须为空；
- 安装前先做隔离装载校验；
- 新旧包通过原子 rename 切换；
- 失败恢复原 `node_modules` 和 profile 文件；
- 卸载默认保留 `.meng` 用户数据。

带运行依赖的包使用 `studio_install_package`。它会调用 npm，联网依赖必须显式设置
`allowNetwork=true`；安装失败同样恢复事务备份。所有安装/卸载/回滚共用 profile 锁，
同一 profile 同时只允许一个事务。

## 验收

1. 源码结构校验通过。
2. TypeScript 构建产生 JavaScript 和 `.d.ts`。
3. 前端构建产生单文件 `client.js`，不重复打包宿主模块。
4. `pnpm pack` 生成真实 `.tgz`，归档不包含源码、测试和临时文件。
5. 隔离解包后由现有 loader 激活，不变量通过，卸载后注册项清空。
6. 测试使用 Mock，不调用真实付费模型。

隔离验证用于兼容性和生命周期检查，不是不可信代码安全沙箱。
