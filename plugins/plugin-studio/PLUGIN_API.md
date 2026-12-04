# Plugin API quick reference

Field-level API for writing plugin code. Packaging, manifest and distribution rules live in
`PLUGIN_SPEC.md` (`studio_spec`). Read this file instead of host source under `packages/`.

## Backend entry (`src/index.ts`)

```ts
export const name = '<plugin-id>'
export const inject = ['tools', 'web']            // every capability you ctx.get()
export function apply(ctx: Ctx, config: Record<string, unknown>): void | (() => void) | Promise<void | (() => void)>
export const invariant = defineInvariant('<package-name>', [{ id: 'tool-ready', run(ctx) { /* throw = plugin unavailable */ } }])
```

- Wrap every registration in `ctx.effect(() => disposer)`. Unload rolls back in reverse order.
- `config` = the `insert` row in `meng.patch.yml` minus `id` / `name` / `disabled`.
  `!!js 'expr'` is evaluated with `new Function`: no host scope, no imports, no `require`.
- `invariant` checks must be non-empty. One check has a 10 s timeout; throwing marks the plugin unavailable.
- Capability names present in a running Dream: `config`, `fs`, `graph`, `llm`, `loop`, `persistence`,
  `platform`, `plugin-profile`, `prompt`, `questions`, `records`, `session`, `slots`, `spill`,
  `subagent`, `task-router`, `tools`, `transport`, `web`. Declare each one you read in `inject`.

## `tools` — `ctx.get('tools')`

```ts
tools.register({
  name: '<plugin-id>_<verb>',        // required
  description: '<what it does, in one sentence>',  // required, read by the model
  parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },  // JSON Schema, required
  handler(args, ctx, call) { return { ok: true, text: '...' } },   // required; call has sessionId / runId / signal
  group: '<plugin-id>',               // default 'core'; decides prompt grouping
  mutates: true,                      // declaration only, not a permission system
  parallelSafe: true,                 // only when no shared side effect and no dependency on sibling results
  timeoutMs: 30_000,                  // author-declared, never a model parameter
  scope: { target, access, effect, resultKind, useFor, notFor },
}): () => void

tools.list()      // all registered tools (not "what is in the prompt")
tools.active()    // tools currently exposed to the model
tools.groups()    // [{ id, tools, enabled }]
tools.describe()  // structured descriptors
tools.call(call)  // invoke a tool programmatically
```

`ToolResult`: `{ ok: boolean, text: string, error?, value?, status?, target?, evidenceKey? }`.
`text` is what the model reads — make it the answer, not a log.

## `web` — `ctx.get('web')`

```ts
web.op('<plugin-id>.<action>', (payload, routeCtx) => value): () => void   // POST /api/<plugin-id>.<action>
web.ops(): string[]
```

- The return value is serialized as JSON.
- Throwing produces HTTP 500 `{ error: { code: 'internal', message } }`. `HttpError` lives in
  `@meng/web`, which is **not** in your peerDependencies (only `@meng/core` and `@meng/ui`), so for an
  expected failure return `{ ok: false, error: 'reason' }` instead of throwing.

## Browser → backend: `invoke`

`invoke<T>(op, payload?)` parses the JSON body. A non-2xx response rejects with
`Error("invoke <op> 失败 (<status>): <message>")`. Catch it and show `error.message`.

## Data directory

No host API hands you a data directory. Convention:

```ts
const dir = join(config.dir ?? process.env['MENG_DATA_DIR'] ?? '.meng', '<plugin-id>')
```

Never write inside the plugin package directory — an upgrade replaces it.

## Frontend entry (`src/client-entry.tsx`)

**feature** — sidebar entry plus a shared page shell (title, back button, scroll, focus, unmount):

```ts
defineSidebarFeature({ title, icon?, route?, order?, view })   // route defaults to the plugin id → /plugins/<route>
mountSidebarFeature(ctx, { id, feature, styles })             // registers sidebar.panellist + main, returns one disposer
```

`view` receives `{ pluginId, route, close, invoke }`. Put business UI in `feature.tsx` / `feature.css` only.

**slot** — free-form UI with full visual control:

```ts
slots.register(id, { name: '<slot>', component, order?, priority?, meta: { label, origin: 'external' } })
```

Clean up DOM, listeners, timers, global styles and Canvas/WebGL resources in the returned disposer.
Slot names: `root`, `shell.overlay`, `settings.section`, `sidebar.panellist`, `main`,
`sidebar.right.pane.tab`, `conversation.decorations` (full list in `PLUGIN_SPEC.md`).

## UI slots: what your component receives

`slots.register(id, { name, component })` mounts `component` with the props the **host** passes for that
slot. They are plain objects, and the host re-renders your component on every state change. There is no
event bus and no global store to subscribe to.

| slot | props |
| --- | --- |
| `shell.overlay` | the full `LayoutApi`: `messages`, `composer`, `jobs`, `sessionId`, `theme`, `Slot`, ... |
| `root` | the full `LayoutApi`; chain, the built-in layout is the fallback |
| `conversation.decorations` | `{ sessionId }` |
| `conversation.actions` | `{ text }` for one message |
| `composer.actions` | `{ value, busy, online, sessionId, ensureSession }` |
| `composer.tools` | `{ sessionId, busy, ensureSession }` |
| `home.actions` | `{ sessionId, onOpenSettings, plugins }` |
| `sidebar.panellist` | `{ activePluginRoute, openPluginRoute }` |
| `sidebar.right.pane.tab`, `right.panel` | `{ sessionId, onOpenSettings, plugins }` |
| `statusbar.item` | `{ messageCount, toolCount, sessionId }` |
| `conversation.tool` | one tool card record (`card`) |

### Reacting to input and model output

Anything that needs live conversation state belongs in `shell.overlay`, which receives the `LayoutApi`:

| what | where |
| --- | --- |
| user is typing | `api.composer.value !== ''` |
| a turn is running | `api.composer.busy` |
| stop already requested | `api.composer.stopping` |
| messages queued while busy | `api.composer.queued` |
| output still streaming | `api.messages.at(-1)?.status === 'streaming'` |
| output text so far | `api.messages.at(-1)?.text` |

Derive visuals from those fields. Do not poll, do not add a second controlled `<input>` to read the draft,
and do not query the DOM for `.composer`-style class names - CSS Module class names are hashed.

### Stable DOM anchors

| anchor | meaning |
| --- | --- |
| `[data-meng-composer]` | the composer box (also carries `data-busy`) |
| `[data-meng-thread]` | the message scroll viewport |
| `[data-message-id="<id>"]` | one message row; ids come from `api.messages` |

For viewport-space motion (a flying element, a pet, a cursor), render into `shell.overlay` with
`position: fixed`, or portal to `document.body`. Scroll containers clip absolutely positioned children.

## `@meng/ui` components

| Component | Props |
| --- | --- |
| `Button` | `variant: primary \| secondary \| ghost \| danger`, `size: md \| sm` (default secondary / md) |
| `IconButton` | same variants and sizes; `aria-label` is required |
| `Input` | `invalid?: boolean` |
| `Textarea` | `autoGrow?: boolean`, `variant: 'default' \| 'bare'` |
| `Spinner` | `size: sm \| md`, `label?: string` (default 处理中) |
| `Badge` | `tone: neutral \| accent \| positive \| warning \| danger`, `solid?: boolean` |
| `ScrollArea` | `axis: 'y' \| 'both'` |
| `PanelShell` | `title?`, `summary?`, `tone?: neutral \| warning \| danger`, `actions?`, `footer?`, `children` |
| `PanelGroup` | group container for `PanelRow` |
| `PanelRow` | `status?: live \| warning \| danger \| idle`, `pulse?`, `label`, `secondary?`, `meta?`, `onClick?`, `expanded?`, `children?` |

Also exported: `Tooltip`, `TooltipProvider`, `Hint`, `Skeleton`, `Separator`, `Kbd`, `cva`, `clsx`, `motion/*`.

## Bundled externals

The client bundle keeps these external — import them, never copy them:
`react`, `react/jsx-runtime`, `react-dom`, `react-dom/client`, `@meng/core`, `@meng/slots`,
`@meng/web-react`, `@meng/ui`.

## Theme tokens

Colors use `var(--meng-alias-*)`; structure uses `var(--meng-specific-*)`. A hardcoded hex in a plugin
is **not** blocked by the build (the token lint only scans `packages/` and `apps/`) but it will not
follow a theme change.

`--meng-alias-*`: accent, accent-active, accent-hover, accent-subtle, ambient-a, ambient-b, ambient-c,
bg-active, bg-canvas, bg-glass, bg-glass-strong, bg-hover, bg-inset, bg-overlay, bg-raised, bg-selected,
bg-surface, border-glass, border-l1, border-l2, border-l3, danger, danger-subtle, fg-code, fg-disabled,
fg-muted, fg-on-accent, fg-primary, fg-secondary, focus-ring, level-critical-fill,
level-critical-on-glass, level-critical-text, level-ok-fill, level-ok-on-glass, level-ok-text,
level-warning-fill, level-warning-on-glass, level-warning-text, live, live-subtle, positive,
positive-subtle, scrim, scrollbar, scrollbar-hover, selection, shadow-lg, shadow-md, shadow-sm,
syn-comment, syn-keyword, syn-number, syn-string, warning, warning-subtle.

`--meng-specific-*`: composer-max, content-max, control-h, control-h-sm, dur-base, dur-fast, dur-micro,
dur-panel, dur-pop, dur-slow, dur-travel, ease, ease-inout, ease-out, ease-spring, font-display,
font-mono, font-sans, leading-normal, leading-reading, leading-tight, panel-w, radius-full, radius-lg,
radius-md, radius-sm, radius-xl, row-h, sidebar-w, space-0 … space-7, text-base, text-lg, text-md,
text-reading, text-sm, text-xl, text-xs, weight-medium, weight-normal, weight-strong, z-overlay,
z-sticky, z-toast.

## Do not

- Do not read host source under `packages/` to learn the API — this file is the API.
- Do not rewrite `client-entry.tsx` or the page shell.
- Do not throw from a web op for an expected failure.
- Do not write state into the plugin package directory.
