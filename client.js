window.__ModuleLoader__.load({
	id: "dsh-session-turn-guard",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		/** 浏览器端半身：在「设置 → 插件」里给 session-turn-guard 一个可编辑的设置页。 */
		const NAME = "dsh-session-turn-guard";
		/** 本插件页面自己的字典命名空间。 */
		const NS = "settings.sessionTurnGuard";
		/** Host 侧插件条目的 id，也就是设置命名空间。 */
		const PLUGIN_NS = "session-turn-guard";
		try {
			const jsx = require("react/jsx-runtime");
			const primitives = require("@deepseek-ai/dsh-client-ui-primitives");
			/** 英文文案。 */
			const en = {
				title: "Session turn guard",
				description: "Auto-summarize and hand off into a fresh session before a turn-limited provider caps the conversation.",
				providers: "Protected providers",
				providersHint: "Provider route ids, comma separated. Example: my-gateway",
				models: "Protected models",
				modelsHint: "Model ids, comma separated. Leave empty to protect every model of those providers.",
				threshold: "Summarize at (model replies)",
				thresholdHint: "Model replies in this session before it is compacted and handed off. The provider cap here is about 100.",
				mode: "Mode",
				modeHint: "compact-and-new-session | compact | new-session",
				maxRotations: "Handoffs per session",
				maxRotationsHint: "How many times one session may hand off automatically. Default 1.",
				overridden: "Overridden",
				reset: "Reset to default",
				readOnly: "This deployment stores settings read-only.",
				unavailable: "This plugin is not loaded, so it cannot be configured right now.",
				save: "Save",
				saving: "Saving…",
				saveFailed: "The deployment did not accept these values; they were left for you to correct.",
				invalidNumber: "Enter a number, or leave blank to use the default."
			};
			/** 简体中文文案。 */
			const zh = {
				title: "会话轮次保护",
				description: "在按轮数限流的 provider 撞到上限前，自动总结当前工作并交接到一个新会话。",
				providers: "受保护的 provider",
				providersHint: "provider 路由 id，逗号分隔，例如：my-gateway",
				models: "受保护的模型",
				modelsHint: "模型 id，逗号分隔；留空表示这些 provider 下的所有模型都受保护。",
				threshold: "触发轮数（模型回复数）",
				thresholdHint: "本会话累计多少次模型回复后开始总结并交接。该 provider 的上限约为 100 轮。",
				mode: "触发动作",
				modeHint: "compact-and-new-session | compact | new-session",
				maxRotations: "单会话交接次数",
				maxRotationsHint: "同一个会话最多自动交接几次，默认 1 次。",
				overridden: "已覆盖",
				reset: "恢复默认",
				readOnly: "本部署的设置为只读。",
				unavailable: "该插件当前未加载，暂时无法配置。",
				save: "保存",
				saving: "保存中…",
				saveFailed: "本部署没有接受这些值，已保留供你修改。",
				invalidNumber: "请填数字；留空表示使用默认值。"
			};
			/**
			 * 表单框架的文案。
			 * @param t - 本页的字典读取器。
			 * @returns SettingsForm 需要的 labels。
			 */
			function formLabels(t) {
				return {
					unavailable: t("unavailable"),
					readOnly: t("readOnly"),
					saveFailed: t("saveFailed"),
					save: t("save"),
					saving: t("saving")
				};
			}
			/**
			 * 一行设置字段。
			 * @param props - 页面 props。
			 * @param state - 表单快照。
			 * @param name - 字段名。
			 * @param label - 标题。
			 * @param hint - 说明。
			 * @param numeric - 是否数字输入。
			 * @returns 字段元素。
			 */
			function field(props, state, name, label, hint, numeric) {
				const { t } = props;
				const staged = state[name] ?? { text: "" };
				return jsx.jsx(
					primitives.SettingsValueField,
					{
						id: "plugin-config-session-turn-guard-" + name,
						label,
						hint,
						overriddenLabel: t("overridden"),
						resetLabel: t("reset"),
						invalidLabel: t("invalidNumber"),
						...(numeric === true ? { numeric: true } : {}),
						disabled: !state.writable || state.saving,
						...staged,
						onEdit: (text) => {
							props.edit(name, text);
						},
						onReset: () => {
							props.resetField(name);
						}
					},
					name,
				);
			}
			/**
			 * 插件页：摘要行或设置表单。
			 * @param props - 页面 props（view、文案、表单动作与会话状态钩子）。
			 * @returns 摘要文本或表单。
			 */
			function Card(props) {
				const { t } = props;
				if (props.view === "summary") return t("description");
				const state = typeof props.useSessionTurnGuard === "function" ? props.useSessionTurnGuard((snapshot) => snapshot) : undefined;
				if (state === undefined || state === null) return t("unavailable");
				return jsx.jsx(primitives.SettingsForm, {
					labels: formLabels(t),
					state,
					onSave: props.save,
					onDiscard: props.discard,
					children: jsx.jsxs(jsx.Fragment, {
						children: [
							field(props, state, "providers", t("providers"), t("providersHint"), false),
							field(props, state, "models", t("models"), t("modelsHint"), false),
							field(props, state, "thresholdSteps", t("threshold"), t("thresholdHint"), true),
							field(props, state, "mode", t("mode"), t("modeHint"), false),
							field(props, state, "maxRotationsPerSession", t("maxRotations"), t("maxRotationsHint"), true)
						]
					})
				});
			}
			/** 把设置命名空间的暂存表单桥接到页面快照。 */
			class CardController {
				/**
				 * @param scope - 绑定到本插件命名空间的设置作用域。
				 */
				constructor(scope) {
					this.form = new primitives.SettingsFormModel(scope, [
						primitives.settingsTextField("providers"),
						primitives.settingsTextField("models"),
						primitives.settingsNumberField("thresholdSteps"),
						primitives.settingsTextField("mode"),
						primitives.settingsNumberField("maxRotationsPerSession")
					]);
					this.store = this.form.bind(() => this.projection());
				}
				/** @returns 页面读取的快照。 */
				projection() {
					return {
						...this.form.shell(),
						providers: this.form.field("providers"),
						models: this.form.field("models"),
						thresholdSteps: this.form.field("thresholdSteps"),
						mode: this.form.field("mode"),
						maxRotationsPerSession: this.form.field("maxRotationsPerSession")
					};
				}
				/** @returns 槽位注入的钩子与表单动作。 */
				inject() {
					return {
						hooks: {
							sessionTurnGuard: this.store
						},
						...this.form.actions()
					};
				}
				/** 释放表单订阅。 */
				dispose() {
					this.form.dispose();
				}
			}
			/** 需要的浏览器服务。 */
			const inject = ["slots", "locale", "configForms"];
			/**
			 * 把本插件的设置页挂到「设置 → 插件」。
			 * @param ctx - 浏览器插件上下文。
			 */
			function apply(ctx) {
				try {
					ctx.effect(() => ctx.locale.register(NS, { zh, en }), "session-turn-guard: dictionaries");
					const t = ctx.locale.bind(NS);
					const card = new CardController(ctx.configForms.get(PLUGIN_NS));
					ctx.effect(() => () => {
						card.dispose();
					}, "session-turn-guard: form subscription");
					ctx.effect(
						() =>
							ctx.configForms.whileServed([PLUGIN_NS], () =>
								ctx.slots.inject("plugins.item", () =>
									ctx.slots.register(
										{
											name: "plugins.item",
											id: "session-turn-guard",
											order: 45,
											label: () => t("title"),
											locale: NS,
											inject: () => card.inject()
										},
										Card,
									),
								),
							),
						"session-turn-guard: page",
					);
				} catch (error) {
					console.error("[dsh-session-turn-guard] client page unavailable", error);
				}
			}
			exports.NS = NS;
			exports.name = NAME;
			exports.inject = inject;
			exports.apply = apply;
		} catch (error) {
			console.error("[dsh-session-turn-guard] client bundle failed to load", error);
			exports.name = NAME;
			exports.inject = [];
			exports.apply = () => {};
		}
		return module.exports;
	}
});
