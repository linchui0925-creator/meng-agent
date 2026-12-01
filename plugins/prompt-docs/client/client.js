(function(react, react_jsx_runtime) {
	// src/prompt-docs.css?inline
	var prompt_docs_default = ".pd-root {\n  width: min(100%, 920px);\n  color: var(--meng-alias-fg-primary);\n}\n\n.pd-tabs {\n  display: flex;\n  gap: 6px;\n  padding: 4px;\n  margin-bottom: 14px;\n  border: 1px solid var(--meng-alias-border-l1);\n  border-radius: var(--meng-specific-radius-xl);\n  background: var(--meng-alias-bg-inset);\n}\n\n.pd-tab {\n  flex: 1;\n  min-width: 0;\n  display: flex;\n  align-items: center;\n  justify-content: center;\n  gap: 8px;\n  padding: 9px 12px;\n  border: 0;\n  border-radius: calc(var(--meng-specific-radius-xl) - 4px);\n  background: transparent;\n  color: var(--meng-alias-fg-secondary);\n  font: inherit;\n  cursor: pointer;\n  transition:\n    color var(--meng-specific-dur-fast) var(--meng-specific-ease),\n    background-color var(--meng-specific-dur-fast) var(--meng-specific-ease),\n    box-shadow var(--meng-specific-dur-fast) var(--meng-specific-ease);\n}\n\n.pd-tab:hover:not([data-active]) {\n  color: var(--meng-alias-fg-primary);\n  background: color-mix(in srgb, var(--meng-alias-bg-surface) 54%, transparent);\n}\n\n.pd-tab[data-active] {\n  color: var(--meng-alias-fg-primary);\n  background: var(--meng-alias-bg-surface);\n  box-shadow: var(--meng-alias-shadow-sm);\n}\n\n.pd-tab:focus-visible {\n  outline: 2px solid var(--meng-alias-accent);\n  outline-offset: 1px;\n}\n\n.pd-tab span {\n  font-size: var(--meng-specific-text-sm);\n  font-weight: 600;\n}\n\n.pd-tab code {\n  color: var(--meng-alias-fg-muted);\n  font-size: var(--meng-specific-text-xs);\n}\n\n.pd-card {\n  overflow: hidden;\n  border: 1px solid var(--meng-alias-border-l1);\n  border-radius: var(--meng-specific-radius-xl);\n  background: var(--meng-alias-bg-surface);\n}\n\n.pd-head {\n  display: flex;\n  align-items: flex-start;\n  gap: 20px;\n  padding: 15px 16px 13px;\n  border-bottom: 1px solid var(--meng-alias-border-l1);\n}\n\n.pd-headText {\n  flex: 1;\n  min-width: 0;\n}\n\n.pd-titleLine {\n  display: flex;\n  align-items: center;\n  gap: 9px;\n}\n\n.pd-titleLine h3 {\n  margin: 0;\n  font-size: var(--meng-specific-text-lg);\n  line-height: 1.35;\n}\n\n.pd-stateBadge {\n  padding: 2px 7px;\n  border: 1px solid var(--meng-alias-border-l2);\n  border-radius: var(--meng-specific-radius-full);\n  color: var(--meng-alias-fg-muted);\n  font-size: var(--meng-specific-text-xs);\n}\n\n.pd-stateBadge[data-on] {\n  color: var(--meng-alias-accent);\n  border-color: color-mix(in srgb, var(--meng-alias-accent) 46%, transparent);\n  background: color-mix(in srgb, var(--meng-alias-accent) 11%, transparent);\n}\n\n.pd-path {\n  overflow: hidden;\n  margin: 5px 0 0;\n  color: var(--meng-alias-fg-muted);\n  font-family: var(--meng-specific-font-mono);\n  font-size: var(--meng-specific-text-xs);\n  text-overflow: ellipsis;\n  white-space: nowrap;\n}\n\n.pd-legacy,\n.pd-hint {\n  margin: 7px 0 0;\n  color: var(--meng-alias-fg-muted);\n  font-size: var(--meng-specific-text-xs);\n  line-height: 1.55;\n}\n\n.pd-hint {\n  padding: 0 16px 14px;\n}\n\n.pd-switch {\n  position: relative;\n  width: 38px;\n  height: 22px;\n  flex: none;\n  margin-top: 2px;\n  padding: 0;\n  border: 1px solid var(--meng-alias-border-l2);\n  border-radius: var(--meng-specific-radius-full);\n  background: var(--meng-alias-bg-inset);\n  cursor: pointer;\n  transition:\n    background-color var(--meng-specific-dur-fast) var(--meng-specific-ease),\n    border-color var(--meng-specific-dur-fast) var(--meng-specific-ease);\n}\n\n.pd-switch[data-on] {\n  border-color: var(--meng-alias-accent);\n  background: var(--meng-alias-accent);\n}\n\n.pd-switch span {\n  position: absolute;\n  top: 3px;\n  left: 3px;\n  width: 14px;\n  height: 14px;\n  border-radius: 50%;\n  background: var(--meng-alias-bg-surface);\n  box-shadow: var(--meng-alias-shadow-sm);\n  transition: transform var(--meng-specific-dur-fast) var(--meng-specific-ease);\n}\n\n.pd-switch[data-on] span {\n  transform: translateX(16px);\n}\n\n.pd-switch:focus-visible {\n  outline: 2px solid var(--meng-alias-accent);\n  outline-offset: 2px;\n}\n\n.pd-switch:disabled {\n  cursor: default;\n}\n\n.pd-lock {\n  margin-top: 2px;\n  color: var(--meng-alias-fg-muted);\n  font-size: var(--meng-specific-text-xs);\n}\n\n.pd-editor {\n  margin: 14px 16px 16px;\n  overflow: hidden;\n  border: 1px solid var(--meng-alias-border-l2);\n  border-radius: var(--meng-specific-radius-lg);\n  background: var(--meng-alias-bg-inset);\n}\n\n.pd-editor:focus-within {\n  border-color: var(--meng-alias-accent);\n  box-shadow: 0 0 0 2px color-mix(in srgb, var(--meng-alias-accent) 18%, transparent);\n}\n\n.pd-editor[data-over] {\n  border-color: var(--meng-alias-danger, #d95c5c);\n}\n\n.pd-editor textarea {\n  display: block;\n  box-sizing: border-box;\n  width: 100%;\n  min-height: 390px;\n  max-height: 62vh;\n  resize: vertical;\n  padding: 14px 15px;\n  border: 0;\n  outline: 0;\n  background: transparent;\n  color: var(--meng-alias-fg-primary);\n  font-family: var(--meng-specific-font-mono);\n  font-size: 13px;\n  line-height: 1.7;\n  tab-size: 2;\n}\n\n.pd-foot {\n  display: flex;\n  align-items: center;\n  gap: 10px;\n  padding: 9px 11px;\n  border-top: 1px solid var(--meng-alias-border-l1);\n  background: var(--meng-alias-bg-surface);\n}\n\n.pd-count,\n.pd-dirty {\n  color: var(--meng-alias-fg-muted);\n  font-size: var(--meng-specific-text-xs);\n}\n\n.pd-count[data-over] {\n  color: var(--meng-alias-danger, #d95c5c);\n}\n\n.pd-dirty {\n  flex: 1;\n}\n\n.pd-save,\n.pd-revert {\n  padding: 6px 12px;\n  border-radius: var(--meng-specific-radius-md);\n  font: inherit;\n  font-size: var(--meng-specific-text-xs);\n  cursor: pointer;\n}\n\n.pd-revert {\n  border: 1px solid var(--meng-alias-border-l2);\n  background: transparent;\n  color: var(--meng-alias-fg-secondary);\n}\n\n.pd-save {\n  border: 1px solid var(--meng-alias-accent);\n  background: var(--meng-alias-accent);\n  color: var(--meng-alias-fg-on-accent, #fff);\n}\n\n.pd-save:disabled,\n.pd-revert:disabled {\n  opacity: 0.42;\n  cursor: default;\n}\n\n.pd-save:focus-visible,\n.pd-revert:focus-visible {\n  outline: 2px solid var(--meng-alias-accent);\n  outline-offset: 2px;\n}\n\n.pd-msg {\n  margin: 0;\n  padding: 0 16px 15px;\n  font-size: var(--meng-specific-text-xs);\n  line-height: 1.55;\n}\n\n.pd-msg[data-tone='ok'] {\n  color: var(--meng-alias-success, #2f9b67);\n}\n\n.pd-msg[data-tone='error'] {\n  color: var(--meng-alias-danger, #d95c5c);\n}\n\n.pd-state {\n  padding: 24px 0;\n  color: var(--meng-alias-fg-muted);\n  font-size: var(--meng-specific-text-sm);\n}\n\n.pd-state[data-tone='error'] {\n  color: var(--meng-alias-danger, #d95c5c);\n}\n\n@media (max-width: 720px) {\n  .pd-tabs {\n    display: grid;\n    grid-template-columns: 1fr;\n  }\n\n  .pd-tab {\n    justify-content: space-between;\n  }\n\n  .pd-editor textarea {\n    min-height: 320px;\n  }\n}\n";
	// src/PromptDocsPanel.tsx
	function PromptDocsPanel({ invoke }) {
		const [docs, setDocs] = (0, react.useState)();
		const [maxBytes, setMaxBytes] = (0, react.useState)(65536);
		const [workspace, setWorkspace] = (0, react.useState)("");
		const [active, setActive] = (0, react.useState)("system");
		const [drafts, setDrafts] = (0, react.useState)({});
		const [busy, setBusy] = (0, react.useState)();
		const [error, setError] = (0, react.useState)();
		const [message, setMessage] = (0, react.useState)();
		const load = (0, react.useCallback)(async () => {
			setError(void 0);
			try {
				const result = await invoke("prompt.docs.list");
				setDocs(result.docs);
				setMaxBytes(result.maxBytes);
				setWorkspace(result.workspace);
				setDrafts(Object.fromEntries(result.docs.map((doc) => [doc.id, doc.content])));
			} catch (err) {
				setError(errText(err));
			}
		}, [invoke]);
		(0, react.useEffect)(() => {
			load();
		}, [load]);
		const current = docs?.find((doc) => doc.id === active);
		const draft = current ? drafts[current.id] ?? current.content : "";
		const dirty = current !== void 0 && draft !== current.content;
		const bytes = (0, react.useMemo)(() => new TextEncoder().encode(draft).length, [draft]);
		async function save() {
			if (!current || busy) return;
			setBusy("save");
			setError(void 0);
			setMessage(void 0);
			try {
				const saved = await invoke("prompt.docs.save", {
					id: current.id,
					content: draft
				});
				setDocs((items) => items?.map((doc) => doc.id === saved.id ? saved : doc));
				setDrafts((items) => ({
					...items,
					[saved.id]: saved.content
				}));
				setMessage("已保存，下一轮对话生效。");
			} catch (err) {
				setError(errText(err));
			} finally {
				setBusy(void 0);
			}
		}
		async function toggle() {
			if (!current?.switchable || busy) return;
			setBusy("toggle");
			setError(void 0);
			setMessage(void 0);
			try {
				const changed = await invoke("prompt.docs.toggle", {
					id: current.id,
					enabled: !current.enabled
				});
				setDocs((items) => items?.map((doc) => doc.id === changed.id ? changed : doc));
				setMessage(changed.enabled ? `${changed.filename} 已启用。` : `${changed.filename} 已关闭。`);
			} catch (err) {
				setError(errText(err));
			} finally {
				setBusy(void 0);
			}
		}
		if (!docs) return error ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
			className: "pd-state",
			"data-tone": "error",
			children: error
		}) : /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
			className: "pd-state",
			children: "正在读取提示词文档…"
		});
		return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
			className: "pd-root",
			children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
				className: "pd-tabs",
				role: "tablist",
				"aria-label": "提示词文档",
				children: docs.map((doc) => /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("button", {
					type: "button",
					role: "tab",
					"aria-selected": doc.id === active,
					className: "pd-tab",
					"data-active": doc.id === active ? "" : void 0,
					onClick: () => {
						setActive(doc.id);
						setError(void 0);
						setMessage(void 0);
					},
					children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { children: doc.label }), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("code", { children: doc.filename })]
				}, doc.id))
			}), current && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("section", {
				className: "pd-card",
				"aria-label": current.label,
				children: [
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("header", {
						className: "pd-head",
						children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
							className: "pd-headText",
							children: [
								/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
									className: "pd-titleLine",
									children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("h3", { children: current.label }), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
										className: "pd-stateBadge",
										"data-on": current.enabled ? "" : void 0,
										children: current.switchable ? current.enabled ? "已启用" : "未启用" : "始终启用"
									})]
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
									className: "pd-path",
									title: current.sourcePath,
									children: current.sourcePath
								}),
								current.source === "legacy" && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
									className: "pd-legacy",
									children: "内容兼容读取自 AGENTS.md；保存后写入 agent.md，后续以 agent.md 为准。"
								})
							]
						}), current.switchable ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
							type: "button",
							role: "switch",
							"aria-checked": current.enabled,
							"aria-label": `${current.label}注入开关`,
							className: "pd-switch",
							"data-on": current.enabled ? "" : void 0,
							disabled: busy !== void 0,
							onClick: () => void toggle(),
							children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {})
						}) : /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
							className: "pd-lock",
							children: "固定"
						})]
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						className: "pd-editor",
						"data-over": bytes > maxBytes ? "" : void 0,
						children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("textarea", {
							"aria-label": `编辑 ${current.filename}`,
							spellCheck: false,
							value: draft,
							onChange: (event) => {
								const value = event.target.value;
								setDrafts((items) => ({
									...items,
									[current.id]: value
								}));
								setMessage(void 0);
							}
						}), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("footer", {
							className: "pd-foot",
							children: [
								/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
									className: "pd-count",
									"data-over": bytes > maxBytes ? "" : void 0,
									children: [
										formatBytes(bytes),
										" / ",
										formatBytes(maxBytes)
									]
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
									className: "pd-dirty",
									children: dirty ? "有未保存修改" : "已保存"
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
									type: "button",
									className: "pd-revert",
									disabled: !dirty || busy !== void 0,
									onClick: () => setDrafts((items) => ({
										...items,
										[current.id]: current.content
									})),
									children: "撤销"
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
									type: "button",
									className: "pd-save",
									disabled: !dirty || bytes > maxBytes || busy !== void 0,
									onClick: () => void save(),
									children: busy === "save" ? "保存中" : "保存"
								})
							]
						})]
					}),
					current.id === "agent" && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("p", {
						className: "pd-hint",
						children: [
							"项目文档来自 ",
							workspace || "当前工作区",
							"。"
						]
					}),
					error && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
						className: "pd-msg",
						"data-tone": "error",
						role: "alert",
						children: error
					}),
					message && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
						className: "pd-msg",
						"data-tone": "ok",
						role: "status",
						children: message
					})
				]
			})]
		});
	}
	function errText(error) {
		return error instanceof Error ? error.message : String(error);
	}
	function formatBytes(value) {
		if (value < 1024) return `${value} B`;
		return `${(value / 1024).toFixed(value >= 10240 ? 0 : 1)} KB`;
	}
	// src/client-entry.tsx
	var ID = "prompt-docs";
	__MENG_LOADER__.load({
		id: ID,
		factory: () => ({
			inject: ["slots"],
			apply(ctx) {
				const slots = ctx.get("slots");
				if (!slots) throw new Error(`${ID} 需要 slots 能力面`);
				const style = document.createElement("style");
				style.setAttribute("data-plugin", ID);
				style.textContent = prompt_docs_default;
				document.head.appendChild(style);
				const off = slots.register(ID, {
					name: "settings.section",
					component: PromptDocsPanel,
					order: 58,
					meta: {
						label: "提示词文档",
						group: "内核",
						origin: "kernel"
					}
				});
				return () => {
					off();
					style.remove();
				};
			}
		})
	});
})(__MENG_REQUIRE__("react"), __MENG_REQUIRE__("react/jsx-runtime"));
