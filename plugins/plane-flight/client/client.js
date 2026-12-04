(function(react, react_jsx_runtime) {
	// plugins/plane-flight/src/panel.css?inline
	var panel_default = "/*\n * 飞机动画样式。\n *\n * 全屏浮层：整层 pointer-events:none，绝不挡交互。\n * 颜色走 --meng-alias-*，结构走 --meng-specific-*，随主题变化。\n * 这张表由 client-entry 注入并带 data-plugin=\"plane-flight\" 标记，\n * 宿主 invalidate 时只回收带自己标记的 style。\n */\n\n.pf-layer {\n  position: fixed;\n  inset: 0;\n  z-index: var(--meng-specific-z-overlay, 70);\n  pointer-events: none;\n  overflow: hidden;\n  font-family: var(--meng-specific-font-sans, system-ui, sans-serif);\n}\n\n/* 飞机锚点：位置由 JS 用 left/top 直接给，动画只做本体翻滚，不影响定位。 */\n.pf-anchor {\n  position: absolute;\n  width: 0;\n  height: 0;\n  /* 转场到输出位置时的平滑位移；伴飞阶段由 rAF 逐帧接管（此时会临时关掉）。 */\n  transition: left 360ms var(--meng-specific-ease-inout, ease-in-out),\n              top 360ms var(--meng-specific-ease-inout, ease-in-out);\n}\n.pf-anchor[data-flight='1'] {\n  transition: none; /* 伴飞逐帧定位，不要再叠一层 CSS 过渡造成拖影 */\n}\n\n.pf-plane {\n  position: absolute;\n  left: -38px;\n  top: -19px;\n  filter: drop-shadow(0 4px 10px var(--meng-alias-scrim));\n  transform-origin: 50% 50%;\n}\n\n/* 巡航：水平微微起伏。 */\n.pf-plane--cruise {\n  animation: pf-cruise 2.8s ease-in-out infinite;\n}\n\n/* 输入中：在输入框上方盘旋（小幅左右晃 + 轻点）。 */\n.pf-plane--typing {\n  animation: pf-hover 1.1s ease-in-out infinite;\n}\n\n/* 准备发射：机头下压蓄力。时长与 JS 的 AIM_MS 对齐。 */\n.pf-plane--aiming {\n  animation: pf-aim 260ms var(--meng-specific-ease-out, ease-out) both;\n}\n\n/* 发射：短促前冲。时长与弹药飞行 BULLET_MS 对齐。 */\n.pf-plane--firing {\n  animation: pf-fire 360ms ease-out both;\n}\n\n/* 输出阶段：沿椭圆盘旋，机头贴切线、近大远小，模拟真实飞机绕圈。 */\n.pf-plane--output {\n  animation: pf-orbit 2.6s linear infinite;\n}\n/* 掠过瞬间切到俯冲；掠完 sweeping 归 false 自动回到盘旋。 */\n.pf-plane--output[data-sweep='1'] {\n  animation: pf-dive 360ms ease-in-out;\n}\n\n.pf-plane__body {\n  fill: var(--meng-alias-accent);\n}\n.pf-plane__wing {\n  fill: var(--meng-alias-accent-hover);\n}\n.pf-plane__tail {\n  fill: var(--meng-alias-accent-subtle);\n}\n.pf-plane__prop {\n  fill: var(--meng-alias-fg-on-accent);\n  transform-box: fill-box;\n  transform-origin: center;\n  animation: pf-prop 90ms linear infinite;\n}\n\n/* 尾焰：只有发射阶段才亮。 */\n.pf-plane__flame {\n  position: absolute;\n  left: -6px;\n  top: 16px;\n  width: 14px;\n  height: 6px;\n  border-radius: 50%;\n  background: var(--meng-alias-warning);\n  opacity: 0;\n  filter: blur(1px);\n}\n.pf-plane--firing .pf-plane__flame {\n  animation: pf-flame 160ms ease-in-out infinite alternate;\n}\n\n/* 尾迹：机尾拖出的速度线，发射阶段拉长。飞机头朝右，尾迹在左侧。 */\n.pf-plane__trail {\n  position: absolute;\n  left: -30px;\n  top: 17px;\n  width: 26px;\n  height: 3px;\n  border-radius: 3px;\n  background: linear-gradient(90deg, transparent, var(--meng-alias-accent-subtle));\n  opacity: 0;\n}\n.pf-plane--firing .pf-plane__trail {\n  opacity: 0.85;\n  animation: pf-trail 200ms ease-in-out infinite alternate;\n}\n\n/* 弹药：从输入框飞向用户消息落点。left/top 由 JS 从 from→to 切换，靠 transition 飞。 */\n.pf-bullet {\n  position: absolute;\n  width: 10px;\n  height: 10px;\n  margin: -5px 0 0 -5px;\n  border-radius: 50%;\n  background: var(--meng-alias-live);\n  box-shadow: 0 0 10px 3px var(--meng-alias-live-subtle);\n  transition: left 360ms cubic-bezier(0.4, 0, 0.6, 1), top 360ms cubic-bezier(0.4, 0, 0.6, 1);\n}\n.pf-bullet.is-landed {\n  animation: pf-burst 260ms ease-out both;\n}\n\n/* 掠过时撒下的微光：把正在冒出来的字\"擦亮\"，而不是炸它。 */\n.pf-spark {\n  position: absolute;\n  width: 7px;\n  height: 7px;\n  margin: -3.5px 0 0 -3.5px;\n  border-radius: 50%;\n  background: var(--meng-alias-accent);\n  box-shadow: 0 0 8px 2px var(--meng-alias-accent-subtle);\n  animation: pf-spark 900ms ease-out both;\n}\n\n@keyframes pf-cruise {\n  0%, 100% { transform: translateY(0) rotate(-2deg); }\n  50%      { transform: translateY(-6px) rotate(2deg); }\n}\n@keyframes pf-hover {\n  0%, 100% { transform: translateX(-6px) translateY(0); }\n  50%      { transform: translateX(6px) translateY(-4px); }\n}\n@keyframes pf-aim {\n  0%   { transform: rotate(0deg); }\n  60%  { transform: rotate(16deg) translateY(4px); }\n  100% { transform: rotate(10deg); }\n}\n@keyframes pf-fire {\n  0%   { transform: translateX(0) rotate(10deg); }\n  100% { transform: translateX(18px) rotate(-4deg); }\n}\n/*\n * 真实盘旋：沿椭圆飞一圈，机头贴着轨迹切线走（不是原地转圈）。\n * 椭圆 x=28·cos t, y=16·sin t；切线角 atan2(b·cos t, -a·sin t)，\n * 逐帧写成单调递增的绝对角度，保证机头连续转满一圈不回跳。\n * scale 近大远小：屏幕下方(y>0)靠近观察者放大，上方(y<0)远离缩小，做出纵深感。\n */\n@keyframes pf-orbit {\n  0%   { transform: translate(28px, 0)      scale(1)    rotate(90deg);  opacity: 1;   }\n  12.5%{ transform: translate(19.8px, 11.3px) scale(1.08) rotate(120deg); opacity: 1; }\n  25%  { transform: translate(0px, 16px)    scale(1.14) rotate(150deg); opacity: 1;   }\n  37.5%{ transform: translate(-19.8px, 11.3px) scale(1.08) rotate(210deg); opacity: 1; }\n  50%  { transform: translate(-28px, 0)     scale(1)    rotate(270deg); opacity: 1;   }\n  62.5%{ transform: translate(-19.8px, -11.3px) scale(0.9) rotate(330deg); opacity: 0.85; }\n  75%  { transform: translate(0px, -16px)   scale(0.8)  rotate(360deg); opacity: 0.8; }\n  87.5%{ transform: translate(19.8px, -11.3px) scale(0.9) rotate(390deg); opacity: 0.85; }\n  100% { transform: translate(28px, 0)      scale(1)    rotate(450deg); opacity: 1;   }\n}\n/* 掠过俯冲：短促下探擦过文字，再拉起。 */\n@keyframes pf-dive {\n  0%   { transform: translate(0, 0) rotate(0deg); }\n  45%  { transform: translate(-14px, 20px) rotate(-18deg); }\n  100% { transform: translate(0, 0) rotate(0deg); }\n}\n@keyframes pf-prop {\n  to { transform: rotate(360deg); }\n}\n@keyframes pf-flame {\n  from { opacity: 0.5; transform: scaleX(1); }\n  to   { opacity: 1; transform: scaleX(1.6); }\n}\n@keyframes pf-trail {\n  from { transform: scaleX(0.8); opacity: 0.5; }\n  to   { transform: scaleX(1.5); opacity: 0.95; }\n}\n@keyframes pf-burst {\n  0%   { transform: scale(1); opacity: 1; }\n  100% { transform: scale(3.4); opacity: 0; }\n}\n@keyframes pf-spark {\n  0%   { transform: scale(0.4); opacity: 0; }\n  25%  { transform: scale(1.2); opacity: 1; }\n  100% { transform: scale(0.6) translateY(-10px); opacity: 0; }\n}\n\n/* 动效偏好：宿主开关 + 系统减少动态效果，两条都认。 */\nhtml[data-motion='reduced'] .pf-plane,\nhtml[data-motion='reduced'] .pf-plane__prop,\nhtml[data-motion='reduced'] .pf-plane__flame,\nhtml[data-motion='reduced'] .pf-plane__trail,\nhtml[data-motion='reduced'] .pf-bullet,\nhtml[data-motion='reduced'] .pf-spark,\nhtml[data-motion='reduced'] .pf-anchor {\n  animation: none !important;\n  transition: none !important;\n}\n@media (prefers-reduced-motion: reduce) {\n  .pf-plane, .pf-plane__prop, .pf-plane__flame, .pf-plane__trail, .pf-bullet, .pf-spark, .pf-anchor {\n    animation: none !important;\n    transition: none !important;\n  }\n}\n";
	// plugins/plane-flight/src/Panel.tsx
	/**
	* 飞机动画 —— 挂在 shell.overlay 的纯展示组件。
	*
	* 它不发明任何下行事件，也不碰 transport：所有状态都从宿主传进来的
	* LayoutApi 推导（quick reference §UI slots / Reacting to input and model output）：
	*   - 用户在打字     → composer.value !== ''
	*   - 一轮开始       → composer.busy 上升沿
	*   - 一轮结束       → composer.busy 下降沿
	*   - 用户消息落点   → messages 里最后一条 role=user 的 id → [data-message-id]
	*   - 模型输出落点   → [data-message-role="assistant"] 最后一行（流式长高，跟随）
	*
	* 状态机：
	*   cruise(巡航) → typing(输入中盘旋) → aiming(准备发射) → firing(发射弹药/伴飞)
	*              → output(在输出文字上方盘旋自转 + 定期掠过点亮) → cruise
	*
	* output 阶段是"梦正在干活"：飞机绕着最后一行文字盘旋自转，每隔一会儿低空掠过，
	* 撒下几点微光把字"擦亮"（不是轰炸自己人）。一轮最多掠 3 次，避免动效疲劳。
	*
	* 坐标只取稳定锚点（[data-meng-composer] / [data-meng-thread] /
	* [data-message-role] / [data-message-id]），不读 CSS Module 类名（那些是 hash 过的）。
	* 飞机用 position:fixed 的浮层，不受会话区滚动裁剪影响。
	*/
	/** 弹药飞行时长，与 panel.css 的 .pf-bullet transition 保持一致。 */
	var BULLET_MS = 360;
	/** 蓄力时长，与 .pf-plane--aiming 动画节奏对齐。 */
	var AIM_MS = 260;
	/** 一轮结束后在输出位置停留多久再回巡航。 */
	var OUTPUT_HOLD_MS = 520;
	/** 输出阶段第一次掠过的延迟，之后按 SWEEP_GAP_MS 重复。 */
	var SWEEP_FIRST_MS = 700;
	var SWEEP_GAP_MS = 1200;
	/** 一轮输出最多掠过几次。 */
	var SWEEP_MAX = 3;
	function prefersReducedMotion() {
		if (typeof window === "undefined") return false;
		if (document.documentElement.getAttribute("data-motion") === "reduced") return true;
		return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
	}
	function centerOf(el, dx = 0, dy = 0) {
		if (!el) return null;
		const r = el.getBoundingClientRect();
		return {
			x: r.left + r.width / 2 + dx,
			y: r.top + r.height / 2 + dy
		};
	}
	function byId(id) {
		if (!id) return null;
		try {
			return document.querySelector(`[data-message-id="${CSS.escape(id)}"]`);
		} catch {
			return null;
		}
	}
	function Panel(api) {
		const busy = api.composer?.busy === true;
		const value = api.composer?.value ?? "";
		const messages = api.messages ?? [];
		const sessionId = api.sessionId;
		const [phase, setPhase] = (0, react.useState)("cruise");
		const [plane, setPlane] = (0, react.useState)(null);
		const [bullet, setBullet] = (0, react.useState)(null);
		const [sparks, setSparks] = (0, react.useState)([]);
		const [sweeping, setSweeping] = (0, react.useState)(false);
		const timers = (0, react.useRef)([]);
		const rafs = (0, react.useRef)([]);
		const sweepTimers = (0, react.useRef)([]);
		const seq = (0, react.useRef)(0);
		const sweepCount = (0, react.useRef)(0);
		const phaseRef = (0, react.useRef)("cruise");
		const prev = (0, react.useRef)({
			busy: false,
			sessionId
		});
		const lastUser = messages.findLast((m) => m.role === "user");
		const lastAssistant = messages.findLast((m) => m.role === "assistant");
		const setPhaseBoth = (p) => {
			phaseRef.current = p;
			setPhase(p);
		};
		const clearTimers = () => {
			for (const t of timers.current) window.clearTimeout(t);
			timers.current = [];
			for (const r of rafs.current) window.cancelAnimationFrame(r);
			rafs.current = [];
		};
		const cruisePoint = () => {
			const thread = document.querySelector("[data-meng-thread]");
			if (thread) {
				const r = thread.getBoundingClientRect();
				return {
					x: r.left + r.width / 2,
					y: Math.max(48, r.top + 30)
				};
			}
			return {
				x: window.innerWidth / 2,
				y: Math.max(48, window.innerHeight * .16)
			};
		};
		const overComposer = () => centerOf(document.querySelector("[data-meng-composer]"), 0, -40) ?? cruisePoint();
		const overUser = () => centerOf(byId(lastUser?.id), -36, 0) ?? overComposer();
		/**
		* 输出落点 = 最后一条 assistant 消息的右下角附近（流式输出时最后一行就在底部）。
		* 每次调用都实时读 DOM，所以消息往下长、会话滚动时都能跟上。
		* y 夹在消息自身范围内，并避开底部输入框。
		*/
		const overLastLine = () => {
			const rows = document.querySelectorAll("[data-message-role=\"assistant\"]");
			const el = rows.length ? rows[rows.length - 1] : byId(lastAssistant?.id);
			if (!el) return cruisePoint();
			const r = el.getBoundingClientRect();
			return {
				x: Math.min(r.right - 22, r.left + r.width * .72),
				y: Math.min(Math.max(r.top + 20, r.bottom - 40), window.innerHeight - 150)
			};
		};
		(0, react.useEffect)(() => {
			setPlane(cruisePoint());
			const reflow = () => {
				const p = phaseRef.current;
				if (p === "typing" || p === "aiming" || p === "cruise") setPlane(p === "cruise" ? cruisePoint() : overComposer());
				else if (p === "output") setPlane(overLastLine());
			};
			window.addEventListener("resize", reflow);
			document.addEventListener("scroll", reflow, true);
			return () => {
				window.removeEventListener("resize", reflow);
				document.removeEventListener("scroll", reflow, true);
			};
		}, []);
		(0, react.useEffect)(() => () => clearTimers(), []);
		(0, react.useEffect)(() => {
			if (phase !== "typing") return;
			let raf = 0;
			const follow = () => {
				setPlane((prev) => {
					const next = overComposer();
					return prev && Math.abs(prev.x - next.x) < .5 && Math.abs(prev.y - next.y) < .5 ? prev : next;
				});
				raf = window.requestAnimationFrame(follow);
			};
			raf = window.requestAnimationFrame(follow);
			return () => window.cancelAnimationFrame(raf);
		}, [phase, value]);
		(0, react.useEffect)(() => {
			if (phase !== "output") {
				setSparks([]);
				setSweeping(false);
				return;
			}
			sweepCount.current = 0;
			const followTimer = window.setInterval(() => {
				setPlane((prev) => {
					const next = overLastLine();
					return prev && Math.abs(prev.x - next.x) < 6 && Math.abs(prev.y - next.y) < 6 ? prev : next;
				});
			}, 200);
			if (prefersReducedMotion()) return () => window.clearInterval(followTimer);
			const sweep = () => {
				if (phaseRef.current !== "output" || sweepCount.current >= SWEEP_MAX) return;
				sweepCount.current += 1;
				setSweeping(true);
				const at = overLastLine();
				const base = ++seq.current;
				const batch = [
					0,
					1,
					2
				].map((i) => ({
					id: base * 10 + i,
					x: at.x - 30 + i * 26,
					y: at.y + (i % 2 === 0 ? -6 : 4)
				}));
				setSparks(batch);
				sweepTimers.current.push(window.setTimeout(() => setSweeping(false), 360));
				sweepTimers.current.push(window.setTimeout(() => setSparks((cur) => cur.filter((s) => s.id < base * 10 || s.id > base * 10 + 2)), 900));
				sweepTimers.current.push(window.setTimeout(sweep, SWEEP_GAP_MS));
			};
			sweepTimers.current.push(window.setTimeout(sweep, SWEEP_FIRST_MS));
			return () => {
				window.clearInterval(followTimer);
				for (const t of sweepTimers.current) window.clearTimeout(t);
				sweepTimers.current = [];
			};
		}, [phase]);
		(0, react.useEffect)(() => {
			const p = prev.current;
			if (p.sessionId !== sessionId) {
				p.sessionId = sessionId;
				p.busy = busy;
				clearTimers();
				setBullet(null);
				setSparks([]);
				setPhaseBoth("cruise");
				setPlane(cruisePoint());
				return;
			}
			if (busy && !p.busy) {
				clearTimers();
				setPhaseBoth("aiming");
				setPlane(overComposer());
				timers.current.push(window.setTimeout(() => {
					setPhaseBoth("firing");
					const from = overComposer();
					const to = overUser();
					const id = ++seq.current;
					setBullet({
						id,
						from,
						to,
						landed: false
					});
					rafs.current.push(window.requestAnimationFrame(() => window.requestAnimationFrame(() => setBullet((b) => b?.id === id ? {
						...b,
						landed: true
					} : b))));
					const start = performance.now();
					const fly = (now) => {
						const t = Math.min(1, (now - start) / BULLET_MS);
						const ease = t < .5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
						setPlane({
							x: from.x + (to.x - from.x) * ease,
							y: from.y + (to.y - from.y) * ease
						});
						if (t < 1 && phaseRef.current === "firing") rafs.current.push(window.requestAnimationFrame(fly));
					};
					rafs.current.push(window.requestAnimationFrame(fly));
					timers.current.push(window.setTimeout(() => {
						setPlane(overLastLine());
						setPhaseBoth("output");
					}, BULLET_MS));
					timers.current.push(window.setTimeout(() => setBullet((b) => b?.id === id ? null : b), 620));
				}, AIM_MS));
			} else if (!busy && p.busy) {
				clearTimers();
				setBullet(null);
				setPlane(overLastLine());
				setPhaseBoth("output");
				timers.current.push(window.setTimeout(() => {
					setPhaseBoth("cruise");
					setPlane(cruisePoint());
				}, OUTPUT_HOLD_MS));
			} else if (!busy && value !== "" && phaseRef.current !== "typing") {
				setPhaseBoth("typing");
				setPlane(overComposer());
			} else if (!busy && value === "" && phaseRef.current !== "cruise" && phaseRef.current !== "output") {
				setPhaseBoth("cruise");
				setPlane(cruisePoint());
			}
			p.busy = busy;
		}, [
			busy,
			value,
			sessionId,
			lastUser?.id,
			lastAssistant?.id
		]);
		return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
			className: "pf-layer",
			"aria-hidden": "true",
			children: [
				/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
					className: "pf-anchor",
					"data-flight": phase === "firing" ? "1" : void 0,
					style: {
						left: plane?.x ?? -200,
						top: plane?.y ?? -200
					},
					children: /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						className: `pf-plane pf-plane--${phase}`,
						"data-sweep": sweeping ? "1" : void 0,
						children: [
							/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("svg", {
								viewBox: "0 0 120 60",
								width: "76",
								height: "38",
								"aria-hidden": "true",
								children: [
									/* @__PURE__ */ (0, react_jsx_runtime.jsx)("path", {
										className: "pf-plane__tail",
										d: "M18 30 L8 14 L17 14 L30 30 Z"
									}),
									/* @__PURE__ */ (0, react_jsx_runtime.jsx)("path", {
										className: "pf-plane__wing",
										d: "M50 29 L40 6 L57 6 L64 29 Z"
									}),
									/* @__PURE__ */ (0, react_jsx_runtime.jsx)("path", {
										className: "pf-plane__wing",
										d: "M50 37 L40 54 L57 54 L64 37 Z"
									}),
									/* @__PURE__ */ (0, react_jsx_runtime.jsx)("path", {
										className: "pf-plane__body",
										d: "M8 30 Q60 26 92 30 Q108 31 117 30 L92 37 Q50 39 8 30 Z"
									}),
									/* @__PURE__ */ (0, react_jsx_runtime.jsx)("circle", {
										className: "pf-plane__prop",
										cx: "116",
										cy: "30",
										r: "3.4"
									})
								]
							}),
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { className: "pf-plane__flame" }),
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { className: "pf-plane__trail" })
						]
					})
				}),
				bullet && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
					className: `pf-bullet${bullet.landed ? " is-landed" : ""}`,
					style: {
						left: bullet.landed ? bullet.to.x : bullet.from.x,
						top: bullet.landed ? bullet.to.y : bullet.from.y
					}
				}),
				sparks.map((s) => /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
					className: "pf-spark",
					style: {
						left: s.x,
						top: s.y
					}
				}, s.id))
			]
		});
	}
	// plugins/plane-flight/src/client-entry.tsx
	__MENG_LOADER__.load({
		id: "plane-flight",
		factory: () => ({
			inject: ["slots"],
			apply(ctx) {
				const slots = ctx.get("slots");
				if (!slots) throw new Error("需要 slots 能力面");
				const style = document.createElement("style");
				style.dataset.plugin = "plane-flight";
				style.textContent = panel_default;
				document.head.appendChild(style);
				const off = slots.register("plane-flight", {
					name: "shell.overlay",
					component: Panel,
					order: 900,
					meta: {
						label: "飞机动画",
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
