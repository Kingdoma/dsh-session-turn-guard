/**
 * dsh-session-turn-guard
 *
 * 会话轮次保护：有些 OpenAI-Responses 网关按「本会话模型已回复轮数」硬限流，
 * 到上限直接 400（例如 `session_turn_limit_exceeded`）。这类计数只看请求里携带的
 * 历史，压缩（compact）能续，但会话本身在 GUI 里仍会撞到硬边界。
 *
 * 本插件在到达阈值（默认 90 轮）时自动：
 *   1. 调 ctx.compaction.compactNow() 压缩旧会话 —— 这一步就是「总结当前工作」，
 *      摘要由模型自己写，落在 compaction/summary 事件里；
 *   2. 用 ctx.sessionController.create() 新开一个对话（同 cwd、同 agent preset）；
 *   3. 把旧会话的 model selection（provider/model/reasoningEffort）复制到新会话；
 *   4. 把压缩摘要作为新会话的第一条 user message 放进 inbox，形成交接。
 *
 * 之后旧会话已经压缩过，可以继续用；新会话是干净的计数器，从 0 开始。
 *
 * 除 `@deepseek-ai/schemastery`（Config schema）外只用宿主服务，
 * 不依赖其它 @deepseek-ai/* 包，避免 profile 里解析不到依赖。
 */

import { randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import z from '@deepseek-ai/schemastery'

export const name = 'session-turn-guard'

/** agents 是唯一必须的：其余（compaction / sessionController / sessionProjections / commands）延迟解析。 */
export const inject = ['agents']

/**
 * 插件配置。带 `.volatile()` 的字段是「热更新字段」：设置页能直接改，
 * 改完 `fiber.resolveConfig()` 原地更新引用，不需要重挂插件。
 * 列表类字段用逗号分隔的字符串表达，因为设置页的通用表单只有文本/数字控件。
 */
export const Config = z.object({
	/** 受保护的 provider 路由，逗号分隔。 */
	providers: z
		.string()
		.default('')
		.description('要保护的 provider 路由 id，逗号分隔；留空表示不保护任何 provider')
		.volatile(),
	/** 受保护的模型；空串 = 该 provider 下所有模型。 */
	models: z
		.string()
		.default('')
		.description('要保护的模型 id，逗号分隔；留空表示该 provider 下所有模型')
		.volatile(),
	/** 触发阈值：模型已回复的轮数。 */
	thresholdSteps: z
		.number()
		.default(90)
		.description('触发阈值：本会话模型已回复多少轮后开始总结并新开会话')
		.volatile(),
	/** 触发后的动作。 */
	mode: z
		.string()
		.default('compact-and-new-session')
		.description('compact-and-new-session | compact | new-session')
		.volatile(),
	/** 同一会话最多自动交接几次。 */
	maxRotationsPerSession: z
		.number()
		.default(1)
		.description('同一个会话最多自动交接几次')
		.volatile(),
	/** 演练模式：只记录不动作。 */
	dryRun: z.boolean().default(false).description('演练：只写 trace，不压缩不开新会话').volatile(),
	/** 其余非热更配置。 */
	enabled: z.boolean().default(true),
	skipSubagentSessions: z.boolean().default(true),
	ignoreSessionIds: z.array(z.string()).default([]),
	idleTimeoutMs: z.number().default(180000),
	compactTimeoutMs: z.number().default(900000),
	busyRetryDelayMs: z.number().default(5000),
	maxAttempts: z.number().default(12),
	traceFile: z.string().default(''),
	handoffHeader: z.string().default('【自动交接 · 会话轮次保护】'),
	handoffFooter: z
		.string()
		.default(
			'请以以上摘要为起点继续这项工作。现在不要执行任何工具、也不要修改任何文件，只回复一句「已就绪」，然后等待我的下一条指令。',
		),
})

const DEFAULTS = {
	/** 总开关。 */
	enabled: true,
	/** 需要保护的 provider 路由。 */
	providers: [],
	/** 需要保护的模型；空数组表示该 provider 下所有模型。 */
	models: [],
	/** 触发阈值：按「模型已回复轮数」（step/end 数，即 assistant 消息数）计。 */
	thresholdSteps: 90,
	/**
	 * compact-and-new-session: 先压缩再新开会话交接（默认）
	 * compact:                只压缩，不开新会话
	 * new-session:            只开新会话（摘要为空，仅靠会话元数据交接）
	 */
	mode: 'compact-and-new-session',
	/** 同一个会话最多自动交接几次；默认一次，交接后由新会话继续。 */
	maxRotationsPerSession: 1,
	/** 等待 agent 空闲的最长时间。 */
	idleTimeoutMs: 180000,
	/** 单次压缩的超时；90 轮的摘要请求可能很慢。 */
	compactTimeoutMs: 900000,
	/** agent 忙时重试间隔。 */
	busyRetryDelayMs: 5000,
	/** 压缩最多尝试次数。 */
	maxAttempts: 12,
	/** 跳过 subagent 会话。 */
	skipSubagentSessions: true,
	/** 额外跳过的 session id。 */
	ignoreSessionIds: [],
	/** 演练模式：只记录「本来会做什么」，不压缩、不开新会话。 */
	dryRun: false,
	/** 追踪文件（JSONL）。空串关闭。相对路径按宿主 cwd 解析。 */
	traceFile: '',
	/** 交接消息抬头。 */
	handoffHeader: '【自动交接 · 会话轮次保护】',
	/** 交接消息结尾的行为约束。 */
	handoffFooter:
		'请以以上摘要为起点继续这项工作。现在不要执行任何工具、也不要修改任何文件。只回复一句「已就绪」，然后等待我的下一条指令。',
}

/** 热更新字段在配置里是只读引用盒（`{ get() }`），统一在这里拆开。 */
function unwrap(value) {
	let current = value
	let guard = 0
	while (current !== null && typeof current === 'object' && typeof current.get === 'function' && guard < 8) {
		current = current.get()
		guard += 1
	}
	return current
}

/**
 * 把「逗号/分号/空白分隔的字符串」或数组统一成 id 列表。
 * @param value 原始值（可能是引用盒或数组）。
 * @returns 去重后的 id 列表。
 */
function splitIds(value) {
	const raw = unwrap(value)
	if (Array.isArray(raw)) {
		const items = raw.map((item) => String(unwrap(item) ?? '').trim()).filter((item) => item.length > 0)
		return [...new Set(items)]
	}
	if (typeof raw !== 'string') return []
	const items = raw
		.split(/[,;，；\s]+/)
		.map((item) => item.trim())
		.filter((item) => item.length > 0)
	return [...new Set(items)]
}

/**
 * 合并默认配置。
 * @param {unknown} raw loader 传入的 config 块。
 * @returns 规范化后的配置。
 */
function resolveConfig(raw) {
	const input = raw !== null && typeof raw === 'object' ? raw : {}
	const config = { ...DEFAULTS }
	for (const key of Object.keys(DEFAULTS)) {
		const value = unwrap(input[key])
		if (value !== undefined && value !== null) config[key] = value
	}
	config.providers = splitIds(input.providers ?? DEFAULTS.providers)
	if (config.providers.length === 0) config.providers = [...DEFAULTS.providers]
	config.models = splitIds(input.models ?? [])
	if (!Array.isArray(config.ignoreSessionIds)) config.ignoreSessionIds = []
	const threshold = Number(unwrap(config.thresholdSteps))
	config.thresholdSteps = Number.isFinite(threshold) && threshold > 0 ? Math.floor(threshold) : DEFAULTS.thresholdSteps
	const rotations = Number(unwrap(config.maxRotationsPerSession))
	config.maxRotationsPerSession =
		Number.isFinite(rotations) && rotations > 0 ? Math.floor(rotations) : DEFAULTS.maxRotationsPerSession
	if (!['compact-and-new-session', 'compact', 'new-session'].includes(String(unwrap(config.mode)))) {
		config.mode = DEFAULTS.mode
	}
	return config
}

/** 递归冻结，模拟宿主 createMessage 的不可变消息。 */
function deepFreeze(value) {
	if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
		for (const child of Object.values(value)) deepFreeze(child)
		Object.freeze(value)
	}
	return value
}

/**
 * 构造一条合法的 user message（与 dsh-llm 的 createUserMessage 等价）。
 * @param {string} text 正文字。
 * @returns 冻结的 user message。
 */
function userMessage(text) {
	return deepFreeze({
		id: randomUUID(),
		role: 'user',
		content: [{ type: 'text', text }],
		source: { kind: 'user' },
	})
}

/**
 * 把 ContentBlock[] 拼成纯文本摘要。
 * @param {unknown} blocks 压缩摘要内容块。
 * @returns 摘要文本。
 */
function blocksToText(blocks) {
	if (!Array.isArray(blocks)) return ''
	const parts = []
	for (const block of blocks) {
		if (block === null || typeof block !== 'object') continue
		if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
	}
	return parts.join('\n').trim()
}

function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * 往滚动缓冲里记一段被压缩过的短文本。
 * @param {string[]} buffer 目标缓冲。
 * @param {string} text 原文。
 * @param {number} limit 保留条数。
 */
function rememberText(buffer, text, limit) {
	const flat = text.replace(/\s+/g, ' ').trim().slice(0, 300)
	if (flat.length === 0) return
	buffer.push(flat)
	while (buffer.length > limit) buffer.shift()
}

/**
 * 注册会话轮次保护。
 * @param {import('@deepseek-ai/cordis').Context} ctx 宿主上下文。
 * @param {unknown} rawConfig loader 配置块。
 */
export function apply(ctx, rawConfig) {
	const config = resolveConfig(rawConfig)
	/** dryRun 的进程内覆盖（热更新配置里的 dryRun 是只读引用盒，命令只能改本地覆盖）。 */
	let dryRunOverride
	const isDryRun = () => (dryRunOverride === undefined ? config.dryRun === true : dryRunOverride)
	/** 每次读取时重新取热更新字段，设置页改完立刻生效。 */
	const liveList = (key, fallback) => {
		try {
			const fromConfig = splitIds(rawConfig?.[key])
			return fromConfig.length > 0 ? fromConfig : fallback
		} catch {
			return fallback
		}
	}
	/** 每个 session 的自有计数（projection 不可用时的兜底）。 */
	const states = new Map()
	/**
	 * 进程级守卫：profile 热重载会让插件重新 apply（模块缓存不重置），
	 * 用 globalThis 上的共享表保证「同一会话只交接一次」，即使同时存在多个实例。
	 */
	const guardKey = Symbol.for('dsh.session-turn-guard.guard')
	const guard = (globalThis[guardKey] ??= { inflight: new Set(), rotations: new Map() })
	/** 正在交接的 session id（进程级）。 */
	const inflight = guard.inflight
	/** 未结算的异步任务，卸载时统一等待。 */
	const running = new Set()

	const info = (text) => {
		try {
			ctx.logger.info(`[turn-guard] ${text}`)
		} catch {}
	}
	const warn = (text) => {
		try {
			ctx.logger.warn(`[turn-guard] ${text}`)
		} catch {}
	}

	/** 追踪文件（可选）：armed / trigger / compacted / handoff / error 的落地证据。 */
	const tracePath =
		typeof config.traceFile === 'string' && config.traceFile.length > 0
			? isAbsolute(config.traceFile)
				? config.traceFile
				: join(process.cwd(), config.traceFile)
			: ''
	const trace = (kind, payload = {}) => {
		if (tracePath.length === 0) return
		try {
			mkdirSync(dirname(tracePath), { recursive: true })
			appendFileSync(tracePath, `${JSON.stringify({ time: new Date().toISOString(), kind, ...payload })}\n`)
		} catch {}
	}

	if (!config.enabled) {
		info('disabled by config')
		trace('disabled')
		return
	}

	/** 取（或懒建）某 session 的状态。 */
	function stateOf(sessionId) {
		const existing = states.get(sessionId)
		if (existing !== undefined) return existing
		const created = { steps: 0, turns: 0, rotatedAtSteps: -1, prompts: [], replies: [] }
		states.set(sessionId, created)
		return created
	}

	/**
	 * 读「模型已回复轮数」。优先用 sessionStats 投影（整条日志折叠，跨 resume 正确），
	 * 退化为本进程内的自有计数。
	 * @param {import('@deepseek-ai/dsh-session').Session} session 目标 session。
	 * @returns {{steps: number, turns: number}} 计数。
	 */
	function statsOf(session) {
		const own = stateOf(session.id)
		try {
			const projections = ctx.get('sessionProjections')
			if (projections !== undefined && typeof projections.snapshot === 'function') {
				const snapshot = projections.snapshot(session)
				const stats = snapshot?.values?.sessionStats
				if (stats !== null && typeof stats === 'object' && Number.isFinite(stats.steps)) {
					return { steps: stats.steps, turns: Number.isFinite(stats.turns) ? stats.turns : own.turns }
				}
			}
		} catch (error) {
			// 投影不可用（未加载或无状态）：静默退化到自有计数。
		}
		return { steps: own.steps, turns: own.turns }
	}

	/**
	 * 读一个 agent 当前的路由。
	 * @param {import('@deepseek-ai/dsh-agent').Agent} agent 目标 agent。
	 * @returns {{provider: string, model: string, reasoningEffort?: string} | undefined} 路由。
	 */
	function selectionOf(agent) {
		try {
			const current = agent.model.current()
			if (current !== undefined && current !== null && typeof current.provider === 'string' && current.provider.length > 0) {
				return { ...current }
			}
		} catch {}
		const provider = agent.options?.provider
		const model = agent.options?.model
		if (typeof provider === 'string' && provider.length > 0 && typeof model === 'string' && model.length > 0) {
			return { provider, model }
		}
		return undefined
	}

	/** 该 session 是否值得保护。 */
	function eligible(agent) {
		const session = agent.session
		if (config.ignoreSessionIds.includes(session.id)) return false
		const header = session.header
		if (config.skipSubagentSessions) {
			if (header?.origin === 'subagent') return false
			if (typeof header?.delegationDepth === 'number' && header.delegationDepth > 0) return false
		}
		const selection = selectionOf(agent)
		if (selection === undefined) return false
		const providers = liveList('providers', config.providers)
		if (!providers.includes(selection.provider)) return false
		const models = liveList('models', [])
		if (models.length > 0 && !models.includes(selection.model)) return false
		return true
	}

	/** 每次评估阈值时重新取热更新阈值。 */
	function liveThreshold() {
		const value = Number(unwrap(rawConfig?.thresholdSteps))
		return Number.isFinite(value) && value > 0 ? Math.floor(value) : config.thresholdSteps
	}

	/** 每次评估时重新取热更新模式。 */
	function liveMode() {
		const value = String(unwrap(rawConfig?.mode) ?? '')
		return ['compact-and-new-session', 'compact', 'new-session'].includes(value) ? value : config.mode
	}

	/** 每次评估时重新取热更新次数上限。 */
	function liveMaxRotations() {
		const value = Number(unwrap(rawConfig?.maxRotationsPerSession))
		return Number.isFinite(value) && value > 0 ? Math.floor(value) : config.maxRotationsPerSession
	}

	/** 等 agent 空闲，最多 idleTimeoutMs。 */
	async function waitIdle(agent) {
		const deadline = Date.now() + config.idleTimeoutMs
		while (Date.now() < deadline) {
			if (ctx.agents.get(agent.id) !== agent) return false
			if (agent.status === 'idle') return true
			await sleep(Math.min(1000, Math.max(50, deadline - Date.now())))
		}
		return ctx.agents.get(agent.id) === agent && agent.status === 'idle'
	}

	/**
	 * 压缩旧会话，返回摘要文本。
	 * @param {import('@deepseek-ai/dsh-agent').Agent} agent 目标 agent。
	 * @returns {Promise<string>} 摘要文本，失败为空串。
	 */
	async function compactSession(agent) {
		const compaction = ctx.get('compaction')
		if (compaction === undefined || typeof compaction.compactNow !== 'function') {
			warn('no compaction service; skip summarize')
			return ''
		}
		for (let attempt = 1; attempt <= config.maxAttempts; attempt += 1) {
			if (ctx.agents.get(agent.id) !== agent) return ''
			if (!(await waitIdle(agent))) {
				warn(`session ${agent.id}: agent never became idle; skip summarize`)
				return ''
			}
			const controller = new AbortController()
			const timer = setTimeout(() => controller.abort(), config.compactTimeoutMs)
			try {
				const result = await compaction.compactNow(agent, controller.signal)
				if (result === null || result === undefined) {
					info(`session ${agent.id}: no compactable history`)
					trace('compact-skip', { sessionId: agent.id, reason: 'no-range' })
					return ''
				}
				const text = blocksToText(result.summary)
				info(`session ${agent.id}: compacted ${result.shadowedSeqs?.length ?? 0} nodes (~${result.shadowedTokenCount ?? 0} tokens), summary ${text.length} chars`)
				trace('compacted', {
					sessionId: agent.id,
					nodes: result.shadowedSeqs?.length ?? 0,
					shadowedTokens: result.shadowedTokenCount ?? 0,
					summaryChars: text.length,
				})
				return text
			} catch (error) {
				const code = error?.code
				if (code === 'busy') {
					await sleep(config.busyRetryDelayMs)
					continue
				}
				warn(`session ${agent.id}: compaction failed (${String(code ?? 'error')}): ${String(error?.message ?? error)}`)
				trace('compact-skip', {
					sessionId: agent.id,
					reason: `error:${String(error?.message ?? error)}`,
				})
				return ''
			} finally {
				clearTimeout(timer)
			}
		}
		warn(`session ${agent.id}: compaction gave up after ${config.maxAttempts} attempts (busy)`)
		return ''
	}

	/** 组装交接正文。 */
	function handoffText(agent, summaryText, stats, selection) {
		const session = agent.session
		const cwd = session.header?.cwd ?? '(unknown)'
		const lines = [
			config.handoffHeader,
			`旧会话：${session.id}`,
			`路由：${selection.provider}/${selection.model}`,
			`工作目录：${cwd}`,
			`触发原因：该 provider 按会话模型回复轮数限流（上限约 100 轮），本会话已到 ${stats.steps} 轮，已自动压缩并在新会话继续。`,
			'',
			'—— 上一会话工作摘要（压缩生成）——',
			summaryText.length > 0 ? summaryText : fallbackDigest(stateOf(session.id)),
			'—— 摘要结束 ——',
			'',
			config.handoffFooter,
		]
		return lines.join('\n')
	}

	/**
	 * 压缩没有产出任何摘要时的兜底交接：用插件自己攒下的近期用户请求与助手回复片段，
	 * 保证新会话至少拿到「在做什么、做到哪」。不依赖 token meter，也不发额外模型请求。
	 * @param {{prompts: string[], replies: string[]}} state 该会话的滚动缓冲。
	 * @returns 兜底摘要文本。
	 */
	function fallbackDigest(state) {
		const lines = ['(本次压缩没有可用的历史，以下是插件本地记录的兜底内容。)']
		if (state.prompts.length > 0) {
			lines.push('', '最近的用户请求（旧 → 新）：')
			for (const prompt of state.prompts) lines.push(`- ${prompt}`)
		}
		if (state.replies.length > 0) {
			lines.push('', '最近的助手回复片段（截断）：')
			for (const reply of state.replies) lines.push(`- ${reply}`)
		}
		if (state.prompts.length === 0 && state.replies.length === 0) lines.push('', '(旧会话没有留下可用的文本记录。)')
		return lines.join('\n')
	}

	/**
	 * 找出已经把这个会话收进去的 workspace，好让交接会话留在同一个分组里。
	 * @param {import('@deepseek-ai/dsh-session').Session} session 旧会话。
	 * @returns workspace id，宿主没有 workspace 注册表时 undefined。
	 */
	function workspaceOf(session) {
		try {
			const registry = ctx.get('workspaceRegistry')
			const list = typeof registry?.list === 'function' ? registry.list() : []
			const found = list.find((workspace) => Array.isArray(workspace?.sessionIds) && workspace.sessionIds.includes(session.id))
			return typeof found?.id === 'string' && found.id.length > 0 ? found.id : undefined
		} catch (error) {
			warn(`workspace lookup failed: ${String(error?.message ?? error)}`)
			return undefined
		}
	}

	/**
	 * 新开会话并把摘要交接过去。
	 * @param {import('@deepseek-ai/dsh-agent').Agent} agent 旧 agent。
	 * @param {string} summaryText 摘要。
	 * @param {{steps: number, turns: number}} stats 触发时的计数。
	 */
	async function spawnHandoff(agent, summaryText, stats) {
		const controller = ctx.get('sessionController')
		if (controller === undefined || typeof controller.create !== 'function') {
			warn('no sessionController; cannot create handoff session')
			return
		}
		const session = agent.session
		const selection = selectionOf(agent)
		if (selection === undefined) {
			warn(`session ${session.id}: no model selection; skip handoff`)
			return
		}
		const cwd = session.header?.cwd
		const preset = session.header?.agentPreset
		// 留在旧会话所属的 workspace 分组里；`create` 只接受 workspaceId 或 cwd 之一。
		const workspaceId = workspaceOf(session)
		const request = {
			...(workspaceId === undefined ? (cwd === undefined ? {} : { cwd }) : { workspaceId }),
			...(preset === undefined ? {} : { agentPreset: preset }),
		}
		const created = await controller.create(request)
		const newId = created?.sessionId
		if (typeof newId !== 'string' || newId.length === 0) {
			warn(`session ${session.id}: create returned no sessionId`)
			return
		}
		info(`session ${session.id}: opened handoff session ${newId}`)
		trace('handoff', { sessionId: session.id, newSessionId: newId, provider: selection.provider, model: selection.model, workspaceId: workspaceId ?? null })
		const target = ctx.agents.get(newId)
		if (target === undefined) {
			warn(`handoff session ${newId} has no live agent; summary not seeded`)
			return
		}
		try {
			target.model.select(selection)
		} catch (error) {
			warn(`handoff session ${newId}: could not copy model selection: ${String(error?.message ?? error)}`)
		}
		try {
			// followup 会排一个普通回合并唤醒驱动；inbox.append 只入队不唤醒。
			target.followup(userMessage(handoffText(agent, summaryText, stats, selection)))
		} catch (error) {
			warn(`handoff session ${newId}: could not seed handoff message: ${String(error?.message ?? error)}`)
		}
	}

	/** 执行一次交接。 */
	async function rotate(agent, stats, options = {}) {
		const sessionId = agent.session.id
		if (inflight.has(sessionId)) return
		inflight.add(sessionId)
		const state = stateOf(sessionId)
		try {
			const selection = selectionOf(agent)
			const mode = liveMode()
			info(`session ${sessionId}: ${stats.steps} steps >= ${liveThreshold()} on ${String(selection?.provider)} — mode ${mode}`)
			trace('trigger', { sessionId, steps: stats.steps, turns: stats.turns, provider: selection?.provider, model: selection?.model, mode, forced: options.force === true })
			if (isDryRun()) {
				// 演练：只记录「本来会做什么」，不压缩、不开新会话、不记账。
				info(`session ${sessionId}: dry run — would ${mode}`)
				trace('dry-run', { sessionId, steps: stats.steps, mode })
				return
			}
			state.rotatedAtSteps = stats.steps
			guard.rotations.set(sessionId, (guard.rotations.get(sessionId) ?? 0) + 1)
			let summaryText = ''
			if (mode !== 'new-session') summaryText = await compactSession(agent)
			if (mode !== 'compact') await spawnHandoff(agent, summaryText, stats)
		} catch (error) {
			warn(`session ${sessionId}: handoff failed: ${String(error?.stack ?? error)}`)
			trace('error', { sessionId, message: String(error?.message ?? error) })
		} finally {
			inflight.delete(sessionId)
		}
	}

	/** 每个提交事件的入口。 */
	function onSessionEvent(session, event) {
		try {
			const state = stateOf(session.id)
			// 滚动记录近期文本：压缩拿不到历史时用它兜底交接（不额外发模型请求）。
			if (event?.type === 'user/message' && event.surfaceOp === 'append' && event.data?.message?.source?.kind === 'user') {
				rememberText(state.prompts, blocksToText(event.data.message.content), 8)
				return
			}
			if (event?.type === 'assistant/message') {
				rememberText(state.replies, blocksToText(event.data?.message?.content), 3)
				return
			}
			if (event?.type === 'step/end') {
				state.steps += 1
				state.turns = Math.max(state.turns, Number.isFinite(event.data?.turn) ? event.data.turn + 1 : state.turns)
				return
			}
			if (event?.type === 'turn/end') {
				state.turns = Math.max(state.turns, Number.isFinite(event.data?.turn) ? event.data.turn + 1 : state.turns)
				const agent = ctx.agents.get(session.id)
				if (agent === undefined) return
				if (!eligible(agent)) return
				const live = statsOf(session)
				const baseline = state.rotatedAtSteps >= 0 ? state.rotatedAtSteps : 0
				if (live.steps - baseline < liveThreshold()) return
				if (inflight.has(session.id)) return
				if ((guard.rotations.get(session.id) ?? 0) >= liveMaxRotations()) return
				const task = rotate(agent, live)
				running.add(task)
				const retire = () => {
					running.delete(task)
				}
				task.then(retire, retire)
			}
		} catch (error) {
			warn(`event handler failed: ${String(error?.message ?? error)}`)
		}
	}

	ctx.effect(() => {
		const dispose = ctx.on('session/event', onSessionEvent)
		return () => {
			if (typeof dispose === 'function') dispose()
			for (const sessionId of states.keys()) states.delete(sessionId)
		}
	})

	/** 当前会话的状态描述，供 /turn-guard status 使用。 */
	function describeStatus(agent) {
		const live = statsOf(agent.session)
		const state = stateOf(agent.session.id)
		const baseline = state.rotatedAtSteps >= 0 ? state.rotatedAtSteps : 0
		const selection = selectionOf(agent)
		const rotations = guard.rotations.get(agent.session.id) ?? 0
		const since = live.steps - baseline
		const threshold = liveThreshold()
		const providers = liveList('providers', config.providers)
		const models = liveList('models', [])
		const lines = [
			`turn-guard · session ${agent.session.id}`,
			`provider=${selection?.provider ?? '(unknown)'} model=${selection?.model ?? '(unknown)'} ${providers.includes(selection?.provider) ? '(受保护)' : '(不在名单，不受保护)'}`,
			`名单：providers=[${providers.join(', ')}] models=[${models.length > 0 ? models.join(', ') : '全部'}]`,
			`steps=${live.steps} baseline=${baseline} since=${since} threshold=${threshold} → ${since >= threshold ? '已到阈值' : `还差 ${threshold - since} 轮`}`,
			`rotations=${rotations}/${liveMaxRotations()} mode=${liveMode()} dryRun=${isDryRun()} trace=${tracePath.length > 0 ? 'on' : 'off'}`,
			`agent status=${agent.status} inflight=${inflight.has(agent.session.id) ? 'yes' : 'no'}`,
		]
		return lines.join('\n')
	}

	/** `/turn-guard`：让插件在 GUI 里可感知、可手动验证。 */
	const commands = ctx.get('commands')
	if (commands !== undefined && typeof commands.register === 'function') {
		ctx.effect(() =>
			commands.register({
				name: 'turn-guard',
				description: '会话轮次保护：status（状态）/ check（是否会触发）/ now（立即压缩并交接）/ dry on|off',
				handler: async (invocation) => {
					const agent = invocation?.agent
					if (agent === undefined) return { kind: 'error', text: 'turn-guard: no agent in this invocation' }
					const args = String(invocation.rawInput ?? '').trim().split(/\s+/).filter((part) => part.length > 0)
					const sub = (args[0] ?? 'status').toLowerCase()
					try {
						if (sub === 'status') return { kind: 'success', text: describeStatus(agent) }
						if (sub === 'dry') {
							const value = (args[1] ?? '').toLowerCase()
							if (value !== 'on' && value !== 'off') {
								return { kind: 'success', text: `dryRun=${isDryRun()}（用 /turn-guard dry on|off 切换，仅本进程生效）` }
							}
							dryRunOverride = value === 'on'
							info(`dryRun=${isDryRun()}`)
							return { kind: 'success', text: `dryRun=${isDryRun()}` }
						}
						if (sub === 'check') {
							const live = statsOf(agent.session)
							const state = stateOf(agent.session.id)
							const baseline = state.rotatedAtSteps >= 0 ? state.rotatedAtSteps : 0
							const threshold = liveThreshold()
							if (!eligible(agent)) return { kind: 'success', text: '不会触发：该会话不在保护名单内（provider/model 不匹配或属于 subagent）。' }
							if (live.steps - baseline < threshold) {
								return { kind: 'success', text: `不会触发：since=${live.steps - baseline} < threshold=${threshold}` }
							}
							if ((guard.rotations.get(agent.session.id) ?? 0) >= liveMaxRotations()) {
								return { kind: 'success', text: `不会触发：该会话已交接 ${guard.rotations.get(agent.session.id)} 次（上限 ${liveMaxRotations()}）。` }
							}
							return { kind: 'success', text: `会触发：since=${live.steps - baseline} ≥ ${threshold}，mode=${liveMode()}（下一次 turn/end 执行）` }
						}
						if (sub === 'now') {
							if (inflight.has(agent.session.id)) return { kind: 'error', text: 'turn-guard: 该会话正在交接中' }
							if (isDryRun()) return { kind: 'error', text: 'turn-guard: dryRun 打开中，先 /turn-guard dry off' }
							const live = statsOf(agent.session)
							await rotate(agent, live, { force: true })
							const created = guard.rotations.get(agent.session.id) ?? 0
							return { kind: 'success', text: `已执行交接（压缩 + 新会话），该会话累计交接 ${created} 次。新会话见侧边栏。` }
						}
						return { kind: 'success', text: '用法：/turn-guard status | check | now | dry on|off' }
					} catch (error) {
						return { kind: 'error', text: `turn-guard: ${String(error?.message ?? error)}` }
					}
				},
			}),
		)
		info('command /turn-guard registered')
	}

	ctx.effect(() => {
		return async () => {
			await Promise.allSettled([...running])
		}
	})

	info(
		`armed: providers=[${config.providers.join(', ')}] models=[${config.models.join(', ') || 'all'}] threshold=${config.thresholdSteps} steps mode=${config.mode}`,
	)
	if (config.providers.length === 0) {
		warn('providers 为空：本插件当前不保护任何 provider，请在设置页或 patch config 里填上')
	}
	trace('armed', {
		providers: config.providers,
		models: config.models,
		thresholdSteps: config.thresholdSteps,
		mode: config.mode,
		maxRotationsPerSession: config.maxRotationsPerSession,
		cwd: process.cwd(),
	})
}
