(function(react, _meng_ui, react_jsx_runtime) {
	// plugins/scratchpad/src/feature.tsx
	var LIST_DAYS = 30;
	var SEARCH_DELAY_MS = 250;
	var WEEKDAYS = [
		"周日",
		"周一",
		"周二",
		"周三",
		"周四",
		"周五",
		"周六"
	];
	function message(reason) {
		return reason instanceof Error ? reason.message : String(reason);
	}
	function dateString(at) {
		const month = String(at.getMonth() + 1).padStart(2, "0");
		const day = String(at.getDate()).padStart(2, "0");
		return `${at.getFullYear()}-${month}-${day}`;
	}
	function dayLabel(date, today, yesterday) {
		const [year = 0, month = 0, day = 0] = date.split("-").map(Number);
		if (!year || !month || !day) return date;
		const weekday = WEEKDAYS[new Date(year, month - 1, day).getDay()] ?? "";
		return [
			date === today ? "今天" : date === yesterday ? "昨天" : year === Number(today.slice(0, 4)) ? "" : `${year}年`,
			`${month}月${day}日`,
			weekday
		].filter(Boolean).join(" · ");
	}
	function ScratchpadView({ invoke }) {
		const [notes, setNotes] = (0, react.useState)([]);
		const [loading, setLoading] = (0, react.useState)(true);
		const [busy, setBusy] = (0, react.useState)(false);
		const [error, setError] = (0, react.useState)("");
		const [draft, setDraft] = (0, react.useState)("");
		const [saving, setSaving] = (0, react.useState)(false);
		const [query, setQuery] = (0, react.useState)("");
		const [confirmId, setConfirmId] = (0, react.useState)(null);
		const [removingId, setRemovingId] = (0, react.useState)(null);
		const composer = (0, react.useRef)(null);
		const alive = (0, react.useRef)(true);
		const loaded = (0, react.useRef)(false);
		const sequence = (0, react.useRef)(0);
		(0, react.useEffect)(() => {
			alive.current = true;
			return () => {
				alive.current = false;
			};
		}, []);
		const trimmedQuery = query.trim();
		const load = (0, react.useCallback)(async (text) => {
			const token = ++sequence.current;
			if (loaded.current) setBusy(true);
			else setLoading(true);
			setError("");
			try {
				const reply = text ? await invoke("scratchpad.search", { query: text }) : await invoke("scratchpad.list", { days: LIST_DAYS });
				if (!alive.current || token !== sequence.current) return;
				if (reply.ok === false) setError(reply.error ?? "读取失败");
				else setNotes(reply.notes ?? []);
			} catch (reason) {
				if (alive.current && token === sequence.current) setError(message(reason));
			} finally {
				if (alive.current && token === sequence.current) {
					loaded.current = true;
					setLoading(false);
					setBusy(false);
				}
			}
		}, [invoke]);
		(0, react.useEffect)(() => {
			if (!trimmedQuery) {
				load("");
				return;
			}
			const timer = setTimeout(() => {
				load(trimmedQuery);
			}, SEARCH_DELAY_MS);
			return () => clearTimeout(timer);
		}, [trimmedQuery, load]);
		const { today, yesterday } = (0, react.useMemo)(() => {
			const now = /* @__PURE__ */ new Date();
			return {
				today: dateString(now),
				yesterday: dateString(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1))
			};
		}, []);
		const groups = (0, react.useMemo)(() => {
			const map = /* @__PURE__ */ new Map();
			for (const note of notes) {
				const items = map.get(note.date);
				if (items) items.push(note);
				else map.set(note.date, [note]);
			}
			return [...map.entries()];
		}, [notes]);
		async function submit(event) {
			event?.preventDefault();
			if (saving || draft.trim() === "") return;
			setSaving(true);
			setError("");
			try {
				const reply = await invoke("scratchpad.add", { text: draft });
				if (reply.ok === false) {
					setError(reply.error ?? "保存失败");
					return;
				}
				if (!alive.current) return;
				setDraft("");
				setConfirmId(null);
				if (trimmedQuery) setQuery("");
				else load("");
				composer.current?.focus();
			} catch (reason) {
				if (alive.current) setError(message(reason));
			} finally {
				if (alive.current) setSaving(false);
			}
		}
		function onKeyDown(event) {
			if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
				event.preventDefault();
				submit();
			}
		}
		async function remove(note) {
			if (removingId) return;
			setRemovingId(note.id);
			setError("");
			try {
				const reply = await invoke("scratchpad.remove", {
					id: note.id,
					text: note.text
				});
				if (reply.ok === false) {
					setError(reply.error ?? "删除失败");
					return;
				}
				if (!alive.current) return;
				setNotes((current) => current.filter((item) => item.id !== note.id));
				setConfirmId(null);
				load(trimmedQuery);
			} catch (reason) {
				if (alive.current) setError(message(reason));
			} finally {
				if (alive.current) setRemovingId(null);
			}
		}
		return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("section", {
			className: "scratchpad",
			"aria-label": "随手记",
			children: [
				/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("form", {
					className: "scratchpad__composer",
					onSubmit: (event) => void submit(event),
					children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)(_meng_ui.Textarea, {
						ref: composer,
						autoGrow: true,
						className: "scratchpad__input",
						"aria-label": "随手记内容",
						placeholder: "想到什么，随手记下来…",
						value: draft,
						disabled: saving,
						onChange: (event) => setDraft(event.currentTarget.value),
						onKeyDown
					}), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						className: "scratchpad__composer-bar",
						children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
							className: "scratchpad__hint",
							children: "Ctrl / ⌘ + Enter 记下，单独按 Enter 换行"
						}), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(_meng_ui.Button, {
							type: "submit",
							variant: "primary",
							size: "sm",
							disabled: saving || draft.trim() === "",
							children: [saving ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)(_meng_ui.Spinner, { label: "保存中" }) : null, "记下"]
						})]
					})]
				}),
				/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
					className: "scratchpad__toolbar",
					children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)(_meng_ui.Input, {
						className: "scratchpad__search",
						type: "search",
						"aria-label": "搜索随手记",
						placeholder: "搜索全部随手记…",
						value: query,
						onChange: (event) => setQuery(event.currentTarget.value)
					}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
						className: "scratchpad__count",
						"aria-live": "polite",
						children: busy ? "读取中…" : trimmedQuery ? `匹配 ${notes.length} 条` : `最近 ${LIST_DAYS} 天 · ${notes.length} 条`
					})]
				}),
				error ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
					className: "scratchpad__error",
					role: "alert",
					children: error
				}) : null,
				loading ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
					className: "scratchpad__empty",
					children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)(_meng_ui.Spinner, {
						size: "md",
						label: "读取随手记"
					})
				}) : notes.length === 0 ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
					className: "scratchpad__empty",
					children: trimmedQuery ? `没有包含「${trimmedQuery}」的随手记。` : "还没有随手记，上面写一条试试。"
				}) : /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
					className: "scratchpad__days",
					children: groups.map(([date, items]) => /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("section", {
						className: "scratchpad__day",
						"aria-label": dayLabel(date, today, yesterday),
						children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("h2", {
							className: "scratchpad__day-title",
							children: [dayLabel(date, today, yesterday), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
								className: "scratchpad__day-count",
								children: [items.length, " 条"]
							})]
						}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("ul", {
							className: "scratchpad__list",
							children: items.map((note) => /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("li", {
								className: "scratchpad__item",
								children: [
									/* @__PURE__ */ (0, react_jsx_runtime.jsx)("time", {
										className: "scratchpad__time",
										children: note.time
									}),
									/* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
										className: "scratchpad__text",
										children: note.text
									}),
									/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
										className: "scratchpad__actions",
										children: confirmId === note.id ? /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)(_meng_ui.Button, {
											variant: "danger",
											size: "sm",
											disabled: removingId === note.id,
											onClick: () => void remove(note),
											children: "确认删除"
										}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)(_meng_ui.Button, {
											variant: "ghost",
											size: "sm",
											onClick: () => setConfirmId(null),
											children: "取消"
										})] }) : /* @__PURE__ */ (0, react_jsx_runtime.jsx)(_meng_ui.IconButton, {
											variant: "ghost",
											size: "sm",
											"aria-label": `删除 ${note.date} ${note.time} 的随手记`,
											onClick: () => setConfirmId(note.id),
											children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)("svg", {
												viewBox: "0 0 16 16",
												"aria-hidden": "true",
												width: "14",
												height: "14",
												children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)("path", {
													d: "M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8h5.8l.6-8",
													fill: "none",
													stroke: "currentColor",
													strokeWidth: "1.3",
													strokeLinecap: "round",
													strokeLinejoin: "round"
												})
											})
										})
									})
								]
							}, note.id))
						})]
					}, date))
				})
			]
		});
	}
	var feature_default$1 = (0, _meng_ui.defineSidebarFeature)({
		title: "随手记",
		icon: /* @__PURE__ */ (0, react_jsx_runtime.jsx)("svg", {
			viewBox: "0 0 16 16",
			"aria-hidden": "true",
			children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)("path", {
				d: "M3.5 2.5h9v11h-9zM5.5 5.5h5M5.5 8h5M5.5 10.5h3",
				fill: "none",
				stroke: "currentColor",
				strokeWidth: "1.3",
				strokeLinecap: "round",
				strokeLinejoin: "round"
			})
		}),
		view: ScratchpadView
	});
	// plugins/scratchpad/src/feature.css?inline
	var feature_default = ".scratchpad {\n  display: grid;\n  gap: var(--meng-specific-space-4);\n  min-height: 320px;\n  align-content: start;\n}\n\n.scratchpad__composer {\n  display: grid;\n  gap: var(--meng-specific-space-2);\n}\n\n.scratchpad__composer-bar {\n  display: flex;\n  align-items: center;\n  justify-content: space-between;\n  gap: var(--meng-specific-space-2);\n}\n\n.scratchpad__hint {\n  color: var(--meng-alias-fg-muted);\n  font-size: var(--meng-specific-text-sm);\n}\n\n.scratchpad__toolbar {\n  display: flex;\n  align-items: center;\n  gap: var(--meng-specific-space-3);\n}\n\n.scratchpad__search {\n  flex: 1;\n  min-width: 0;\n}\n\n.scratchpad__count {\n  flex: none;\n  color: var(--meng-alias-fg-muted);\n  font-size: var(--meng-specific-text-sm);\n  white-space: nowrap;\n}\n\n.scratchpad__error {\n  margin: 0;\n  padding: var(--meng-specific-space-2) var(--meng-specific-space-3);\n  border: 1px solid var(--meng-alias-danger);\n  border-radius: var(--meng-specific-radius-md);\n  background: var(--meng-alias-danger-subtle);\n  color: var(--meng-alias-danger);\n  font-size: var(--meng-specific-text-sm);\n}\n\n.scratchpad__empty {\n  display: grid;\n  place-items: center;\n  min-height: 120px;\n  margin: 0;\n  color: var(--meng-alias-fg-muted);\n  text-align: center;\n}\n\n.scratchpad__days {\n  display: grid;\n  gap: var(--meng-specific-space-5);\n}\n\n.scratchpad__day-title {\n  display: flex;\n  align-items: baseline;\n  gap: var(--meng-specific-space-2);\n  margin: 0 0 var(--meng-specific-space-2);\n  color: var(--meng-alias-fg-secondary);\n  font-size: var(--meng-specific-text-sm);\n  font-weight: var(--meng-specific-weight-strong);\n}\n\n.scratchpad__day-count {\n  color: var(--meng-alias-fg-muted);\n  font-weight: var(--meng-specific-weight-normal);\n}\n\n.scratchpad__list {\n  display: grid;\n  gap: var(--meng-specific-space-1);\n  margin: 0;\n  padding: 0;\n  list-style: none;\n}\n\n.scratchpad__item {\n  display: grid;\n  grid-template-columns: auto minmax(0, 1fr) auto;\n  align-items: start;\n  gap: var(--meng-specific-space-3);\n  padding: var(--meng-specific-space-2) var(--meng-specific-space-3);\n  border: 1px solid var(--meng-alias-border-l1);\n  border-radius: var(--meng-specific-radius-lg);\n  background: var(--meng-alias-bg-surface);\n}\n\n.scratchpad__item:hover {\n  border-color: var(--meng-alias-border-l2);\n}\n\n.scratchpad__time {\n  color: var(--meng-alias-fg-muted);\n  font-family: var(--meng-specific-font-mono);\n  font-size: var(--meng-specific-text-sm);\n}\n\n.scratchpad__text {\n  margin: 0;\n  color: var(--meng-alias-fg-primary);\n  white-space: pre-wrap;\n  overflow-wrap: anywhere;\n}\n\n.scratchpad__actions {\n  display: flex;\n  align-items: center;\n  gap: var(--meng-specific-space-1);\n}\n";
	// plugins/scratchpad/src/client-entry.tsx
	var ID = "scratchpad";
	__MENG_LOADER__.load({
		id: ID,
		factory: () => ({
			inject: ["slots"],
			apply(ctx) {
				return (0, _meng_ui.mountSidebarFeature)(ctx, {
					id: ID,
					feature: feature_default$1,
					styles: feature_default
				});
			}
		})
	});
})(__MENG_REQUIRE__("react"), __MENG_REQUIRE__("@meng/ui"), __MENG_REQUIRE__("react/jsx-runtime"));
