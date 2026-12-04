(function(react, react_jsx_runtime) {
	// plugins/meng-pet/src/pet.css?inline
	var pet_default = "/*\n * 桌宠样式。\n *\n * 颜色只走 --meng-alias-* (随主题变), 结构用固定值。\n * 这张表由 client-entry 注入, 并带 data-plugin=\"meng-pet\" 标记 ——\n * 宿主 invalidate 时只回收带自己标记的 style, 不打标 = 卸载后样式永久残留。\n */\n\n.meng-pet-layer {\n  position: fixed;\n  inset: 0;\n  z-index: 80;\n  /* 整层不接事件, 只有桌宠自己接 —— 否则这层会挡住整个界面 */\n  pointer-events: none;\n  font-family: var(--meng-specific-font-sans, system-ui, -apple-system, sans-serif);\n}\n\n.meng-pet {\n  position: absolute;\n  width: 96px;\n  height: 96px;\n  pointer-events: auto;\n  cursor: grab;\n  touch-action: none;\n  user-select: none;\n  -webkit-user-select: none;\n}\n\n.meng-pet[data-dragging='true'] {\n  cursor: grabbing;\n}\n\n.meng-pet__art {\n  animation: meng-pet-breathe 3.6s var(--meng-specific-ease, ease-in-out) infinite;\n  transform-origin: 50% 82%;\n  filter: drop-shadow(0 6px 14px var(--meng-alias-scrim));\n}\n\n.meng-pet__body {\n  fill: var(--meng-alias-accent);\n}\n\n.meng-pet__tuft {\n  fill: var(--meng-alias-accent-hover);\n}\n\n.meng-pet__eye {\n  fill: var(--meng-alias-fg-on-accent);\n}\n\n.meng-pet__mouth {\n  fill: var(--meng-alias-fg-on-accent);\n  stroke: var(--meng-alias-fg-on-accent);\n  stroke-width: 2;\n  stroke-linecap: round;\n}\n\n.meng-pet__cheek {\n  fill: var(--meng-alias-accent-subtle);\n  opacity: 0.9;\n}\n\n.meng-pet__bubble {\n  position: absolute;\n  left: 50%;\n  bottom: calc(100% + 10px);\n  transform: translateX(-50%);\n  width: max-content;\n  max-width: 240px;\n  padding: 8px 12px;\n  border-radius: 14px;\n  border: 1px solid var(--meng-alias-border-l1);\n  background: var(--meng-alias-bg-glass-strong);\n  box-shadow: var(--meng-alias-shadow-md);\n  color: var(--meng-alias-fg-primary);\n  font-size: 13px;\n  line-height: 1.45;\n  pointer-events: auto;\n  cursor: default;\n  animation: meng-pet-bubble-in 180ms ease-out;\n  z-index: 1;\n}\n\n/* 气泡尾巴: 一个用边框画的三角, 颜色跟着气泡底 */\n.meng-pet__bubble::after {\n  content: '';\n  position: absolute;\n  left: 50%;\n  top: 100%;\n  width: 0;\n  height: 0;\n  margin-left: -6px;\n  border: 6px solid transparent;\n  border-top-color: var(--meng-alias-bg-glass-strong);\n}\n\n@keyframes meng-pet-breathe {\n  0%,\n  100% {\n    transform: scale(1) translateY(0);\n  }\n  50% {\n    transform: scale(1.035) translateY(-2px);\n  }\n}\n\n@keyframes meng-pet-bubble-in {\n  from {\n    opacity: 0;\n    transform: translateX(-50%) translateY(4px);\n  }\n  to {\n    opacity: 1;\n    transform: translateX(-50%) translateY(0);\n  }\n}\n\n/*\n * 动效开关。\n *\n * 宿主把动效偏好写在 <html data-motion=\"reduced\"> 上 (见 apps/web/src/presentation.ts),\n * 而系统级「减少动态效果」是另一条路 —— 两条都得认, 少一条就有一半用户被无视。\n */\nhtml[data-motion='reduced'] .meng-pet__art,\nhtml[data-motion='reduced'] .meng-pet__bubble {\n  animation: none;\n}\n\n@media (prefers-reduced-motion: reduce) {\n  .meng-pet__art,\n  .meng-pet__bubble {\n    animation: none;\n  }\n}\n";
	// plugins/meng-pet/src/Pet.tsx
	/**
	* 桌宠本体 —— 小梦。
	*
	* 纯展示 + 一点本地交互。它**不认识 Dream 的任何东西**, 也不碰 transport:
	* 「模型说了什么」由 client-entry 翻译成 props 传进来。
	*
	* 这样分的理由: 这个文件能单独渲染 (脱离插件壳也能看),
	* 而「模型 → 桌宠」那条链上所有 Dream 知识都留在 client-entry 里。
	* 加一句话不会波及这个文件, 反过来也是。
	*/
	/** 桌宠的边长。位置按左上角算, 拖动与边界都按这个尺寸夹。 */
	var SIZE = 96;
	/** 位置存本地 —— 桌宠该记得自己昨天待在哪。 */
	var STORE_KEY = "meng.pet.position";
	/**
	* 桌宠说给自己听的几句话。
	*
	* 戳一下要有反应, 但**不能每次都一样** —— 固定台词会让桌宠立刻变成一个按钮。
	*/
	var IDLE_LINES = [
		"在的在的。",
		"嗯？我在听。",
		"这一段我记下了。",
		"要不要我陪你想想到哪儿了？",
		"刚才那句我不太确定，要不要再说一遍？",
		"我在这儿待着呢，不急。",
		"外面风有点凉。"
	];
	function defaultPoint() {
		if (typeof window === "undefined") return {
			x: 0,
			y: 0
		};
		return {
			x: Math.max(0, window.innerWidth - SIZE - 24),
			y: Math.max(0, window.innerHeight - SIZE - 24)
		};
	}
	/** 把位置夹回视口内。窗口缩了、屏幕换了, 桌宠不该被留在外面。 */
	function clamp(point) {
		const w = typeof window === "undefined" ? SIZE : window.innerWidth;
		const h = typeof window === "undefined" ? SIZE : window.innerHeight;
		return {
			x: Math.min(Math.max(0, point.x), Math.max(0, w - SIZE)),
			y: Math.min(Math.max(0, point.y), Math.max(0, h - SIZE))
		};
	}
	/**
	* 读上次的位置。
	*
	* 存坏了 (手工改过、换了版本) 一律回落到默认位 —— 桌宠消失在视口外比位置不理想更糟。
	*/
	function loadPoint() {
		const fallback = defaultPoint();
		try {
			const raw = window.localStorage.getItem(STORE_KEY);
			if (!raw) return fallback;
			const parsed = JSON.parse(raw);
			if (typeof parsed !== "object" || parsed === null) return fallback;
			const record = parsed;
			if (typeof record.x !== "number" || typeof record.y !== "number") return fallback;
			if (!Number.isFinite(record.x) || !Number.isFinite(record.y)) return fallback;
			return clamp({
				x: record.x,
				y: record.y
			});
		} catch {
			return fallback;
		}
	}
	function savePoint(point) {
		try {
			window.localStorage.setItem(STORE_KEY, JSON.stringify(point));
		} catch {}
	}
	/** 随机一句闲话。 */
	function idleLine() {
		return IDLE_LINES[Math.floor(Math.random() * IDLE_LINES.length)] ?? IDLE_LINES[0] ?? "在的。";
	}
	function Pet({ speech, onDismiss, onPoke }) {
		const [point, setPoint] = (0, react.useState)(null);
		const [blink, setBlink] = (0, react.useState)(false);
		const [dragging, setDragging] = (0, react.useState)(false);
		const dragRef = (0, react.useRef)(null);
		(0, react.useEffect)(() => {
			setPoint(loadPoint());
			const onResize = () => setPoint((current) => current ? clamp(current) : current);
			window.addEventListener("resize", onResize);
			return () => window.removeEventListener("resize", onResize);
		}, []);
		/**
		* 眨眼。
		*
		* 间隔**随机** —— 固定间隔会被看出规律, 桌宠立刻显得机械。
		*/
		(0, react.useEffect)(() => {
			let openTimer = 0;
			let closeTimer = 0;
			const schedule = () => {
				openTimer = window.setTimeout(() => {
					setBlink(true);
					closeTimer = window.setTimeout(() => setBlink(false), 130);
					schedule();
				}, 2600 + Math.random() * 3400);
			};
			schedule();
			return () => {
				window.clearTimeout(openTimer);
				window.clearTimeout(closeTimer);
			};
		}, []);
		const onPointerDown = (0, react.useCallback)((event) => {
			if (event.button !== 0) return;
			const origin = point ?? defaultPoint();
			event.currentTarget.setPointerCapture(event.pointerId);
			dragRef.current = {
				pointerId: event.pointerId,
				dx: event.clientX - origin.x,
				dy: event.clientY - origin.y,
				startX: event.clientX,
				startY: event.clientY,
				moved: false
			};
			setDragging(true);
		}, [point]);
		const onPointerMove = (0, react.useCallback)((event) => {
			const drag = dragRef.current;
			if (!drag || drag.pointerId !== event.pointerId) return;
			if (!drag.moved) {
				if (Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) > 4) drag.moved = true;
			}
			setPoint(clamp({
				x: event.clientX - drag.dx,
				y: event.clientY - drag.dy
			}));
		}, []);
		const onPointerUp = (0, react.useCallback)((event) => {
			const drag = dragRef.current;
			dragRef.current = null;
			setDragging(false);
			if (!drag || drag.pointerId !== event.pointerId) return;
			if (drag.moved) {
				setPoint((current) => {
					if (current) savePoint(current);
					return current;
				});
				return;
			}
			onPoke?.();
		}, [onPoke]);
		const speaking = speech !== null && speech !== void 0;
		return /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
			className: "meng-pet-layer",
			children: /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				className: "meng-pet",
				"data-dragging": dragging ? "true" : "false",
				style: point ? {
					left: `${point.x}px`,
					top: `${point.y}px`
				} : {
					right: "24px",
					bottom: "24px"
				},
				onPointerDown,
				onPointerMove,
				onPointerUp,
				onPointerCancel: onPointerUp,
				role: "button",
				tabIndex: 0,
				"aria-label": "桌宠",
				onKeyDown: (event) => {
					if (event.key === "Enter" || event.key === " ") {
						event.preventDefault();
						onPoke?.();
					}
				},
				children: [speaking && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
					className: "meng-pet__bubble",
					role: "status",
					onClick: () => onDismiss?.(speech.id),
					children: speech.text
				}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
					className: "meng-pet__art",
					children: /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("svg", {
						viewBox: "0 0 96 96",
						width: SIZE,
						height: SIZE,
						"aria-hidden": "true",
						children: [
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)("path", {
								className: "meng-pet__body",
								d: "M48 10c-8 0-15 4-18 11-10 1-17 9-17 19 0 5 2 10 5 13-4 4-6 9-6 15 0 15 16 25 36 25s36-10 36-25c0-6-2-11-6-15 3-3 5-8 5-13 0-10-7-18-17-19-3-7-10-11-18-11z"
							}),
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)("path", {
								className: "meng-pet__tuft",
								d: "M48 10c0-4 2-7 6-8-1 4-1 7-1 9z"
							}),
							/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("g", {
								className: "meng-pet__eyes",
								children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("ellipse", {
									className: "meng-pet__eye",
									cx: "37",
									cy: "45",
									rx: "4",
									ry: blink ? .8 : 5
								}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("ellipse", {
									className: "meng-pet__eye",
									cx: "59",
									cy: "45",
									rx: "4",
									ry: blink ? .8 : 5
								})]
							}),
							speaking ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("ellipse", {
								className: "meng-pet__mouth",
								cx: "48",
								cy: "60",
								rx: "4.5",
								ry: "5.5"
							}) : /* @__PURE__ */ (0, react_jsx_runtime.jsx)("path", {
								className: "meng-pet__mouth",
								d: "M43 60c2 2.6 8 2.6 10 0"
							}),
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)("circle", {
								className: "meng-pet__cheek",
								cx: "27",
								cy: "55",
								r: "3.5"
							}),
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)("circle", {
								className: "meng-pet__cheek",
								cx: "69",
								cy: "55",
								r: "3.5"
							})
						]
					})
				})]
			})
		});
	}
	// plugins/meng-pet/src/client-entry.tsx
	/**
	* meng-pet 的 bundle 入口 —— 执行后**只**注册 factory, 不跑任何副作用。
	*
	* 「执行 ≠ 装载」(docs/08 §1): 上面这行代码执行时, CSS 没注入、slot 没注册、
	* transport 没订阅。全部锁在 factory 闭包里, 等 shell 调用 apply 才发生。
	*
	* ── 这个插件做了什么 ──
	*
	* 一只住在屏幕角落的小梦。她随呼吸起伏、偶尔眨眼, 被拖到哪就待在哪。
	* 她会说话, 而且**说话有两个来源**:
	*
	*   1. AI 叫她说 —— 后端注册了 `meng-pet_say` 工具, 模型调它就会把台词
	*      写进本轮的工具结果里。前端订阅 `tool/completed`, 只认自己那个工具,
	*      于是模型的话直接变成她嘴边的气泡。
	*   2. 你戳她一下 —— 本地回一句闲话, 不惊动模型, 离线也有效。
	*
	* **为什么走 `tool/completed` 而不是自定义事件**: 下行事件类型是**闭集**
	* (docs/06 §2), 插件不能发明新 type —— 前端会对未知 type 直接丢弃,
	* 那样做的话插件自己发的事件在别处永远是静默失效。`tool/completed` 已经在闭集里,
	* 语义也正好: 「某个工具做完了, 结果在这里」。
	*
	* ── 坐哪个位 ──
	*
	* `shell.overlay` —— 规范明写: 宠物、悬浮球和全局浮层用它
	* (plugins/plugin-studio/PLUGIN_SPEC.md §自由 UI 插件)。
	* 不是 `conversation.decorations`: 那个位子的位置**写死在会话区上方**,
	* 跟着内容流走, 是个装饰层, 不是宠物该待的地方。
	*/
	var ID = "meng-pet";
	var TOOL = "meng-pet_say";
	/** 台词序号。同一句话连说两次也要能区分开 —— 否则第二句会被当成重复而顶掉第一句。 */
	var speechSeq = 0;
	function nextSpeech(text) {
		speechSeq += 1;
		return {
			id: speechSeq,
			text
		};
	}
	/**
	* 桌宠的宿主组件。
	*
	* 订阅与状态都在这里 —— slot 渲染器每次渲染都新建 props, 靠 props 传状态会丢,
	* 所以状态自己攥着。
	*/
	function PetOverlay({ transport }) {
		const [speech, setSpeech] = (0, react.useState)(null);
		/** 收 AI 的台词。 */
		(0, react.useEffect)(() => {
			if (!transport) return;
			return transport.subscribe((event) => {
				if (event.type !== "tool/completed") return;
				const payload = event.payload;
				if (payload?.tool !== TOOL) return;
				const text = typeof payload.result === "string" ? payload.result.trim() : "";
				if (text === "") return;
				setSpeech(nextSpeech(text));
			});
		}, [transport]);
		/** 话说过一阵就收回去, 别一直杵在脸上。 */
		(0, react.useEffect)(() => {
			if (!speech) return;
			const timer = window.setTimeout(() => setSpeech(null), 7e3);
			return () => window.clearTimeout(timer);
		}, [speech]);
		const dismiss = (0, react.useCallback)(() => setSpeech(null), []);
		const poke = (0, react.useCallback)(() => setSpeech(nextSpeech(idleLine())), []);
		return /* @__PURE__ */ (0, react_jsx_runtime.jsx)(Pet, {
			speech,
			onDismiss: dismiss,
			onPoke: poke
		});
	}
	__MENG_LOADER__.load({
		id: ID,
		factory: () => ({
			/**
			* `slots` 与 `transport` 都由 web shell 提供, 三端 (web/desktop/mobile) 都有。
			*
			* 少声明一个能力面, shell 就会判 pending —— 插件永远挂着而不是失败,
			* 报错还指向「等待能力面」这种看不懂的地方。所以只声明真正用到的两个。
			*/
			inject: ["slots", "transport"],
			apply(ctx) {
				const slots = ctx.get("slots");
				if (!slots) throw new Error(`${ID} 需要 slots 能力面`);
				const transport = ctx.get("transport");
				const style = document.createElement("style");
				style.setAttribute("data-plugin", ID);
				style.textContent = pet_default;
				document.head.appendChild(style);
				const off = slots.register(ID, {
					name: "shell.overlay",
					component: () => /* @__PURE__ */ (0, react_jsx_runtime.jsx)(PetOverlay, { transport }),
					order: 500,
					meta: {
						label: "桌宠",
						group: "插件",
						origin: "external"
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
