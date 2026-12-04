---
name: plugin-authoring
description: Create, modify, build, verify, and install Dream plugins.
allowed-tools:
  - skill
  - read
  - grep
  - glob
  - edit
  - write
  - todo_write
  - ask_user_question
  - studio_spec
  - studio_create
  - studio_adapt
  - studio_validate
  - studio_build
  - studio_pack
  - studio_verify
  - studio_install
  - studio_finish
  - studio_install_package
  - studio_profile_list
---
# Plugin Authoring

## Use when
- The feature can be added as an independently switchable plugin.
- The task modifies an existing plugin.
- A host core change is required only because a general slot, capability, or event contract is missing.

## Do not use
- The task is a small change to an existing plugin and no new plugin boundary is needed.
- The task is purely explanatory.
- The user explicitly asked for a host core change.

## Workflow
1. Use `todo_write` only when a visible plan helps. For small plugin edits, proceed directly.
2. Read `plugins/plugin-studio/PLUGIN_SPEC.md` when it adds useful context, plus a similar plugin if needed; issue several independent `read` calls in one batch when needed. When the self-extension prompt already provides `auto_plugin_id` and inlined scaffold files, those files are the working contract.
3. Use `studio_create` for a native plugin or `studio_adapt` for an external project.
4. Reuse only slots declared by the host: `root`, `conversation.message`, `conversation.tool`, `composer`, `sidebar.footer`, `sidebar.nav`, `sidebar.panellist`, `main`, `sidebar.right.pane.tab`, `conversation.decorations`, `shell.overlay`, `sidebar.header`, `sidebar.item.actions`, `home.actions`, `right.panel`, `conversation.actions`, `topbar.actions`, `composer.actions`, `composer.tools`, `statusbar.item`, `settings.view`, `settings.section`.
5. Modify only the plugin directory. You may read examples under `plugins/` to learn the slot contract, but do not scan host business source. When the self-extension scaffold is inlined, treat it as the complete contract and start editing immediately. Put styles in `<style data-plugin="plugin-id">`; return a disposer for every side effect.
   - Functional plugin with a left-sidebar entry: keep the generated `client-entry.tsx` fixed, edit only `src/feature.tsx` and `src/feature.css`. The one-line `defineSidebarFeature({...})` registers `sidebar.panellist` and its `main` route automatically.
   - Free UI plugin (pet, floating widget, ambient canvas): do not use the feature page shell. Register an already-declared host slot and own the rendering; for screen-level visuals, portal from a root-scoped declared slot instead of inventing a new slot.
   - Use `@meng/ui` atoms and `--meng-*` tokens. Do not rewrite host routes, package.json, tsconfig, or vite config for a functional plugin.
6. Run `studio_finish` once to perform source validation, build, package verification, install, and frontend hot injection. Use the individual `studio_*` tools only when `studio_finish` reports a failing stage that needs diagnosis.
7. Frontend plugins apply through hot injection. Backend or profile changes require a Dream restart.
8. Treat a successful `studio_install` result as installation evidence. It contains `status=installed`, plugin id, version, enabled state, runtime mode, profile path, and client URL. Check again only when a concrete uncertainty remains.
9. Update Todo if one is in use, then give the user the final verification steps.
10. Verify the entry, core interaction, refresh behavior, and uninstall cleanup when a real verification path is available.

## Package rules
- Use `workspace:*` for workspace dependencies.
- Frontend bundles load through `__MENG_LOADER__`; React and shared packages stay external.
- Do not ship tests, screenshots, logs, or temporary files in the package.

## Do not
- Do not edit `apps/web/src` for a business feature.
- Do not add a slot used by only one plugin.
- If build, install, or page verification was not run, say which evidence is still missing.
