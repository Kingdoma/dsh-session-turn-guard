/**
 * 离线冒烟：用假的 cordis ctx / agent / session 驱动插件的事件入口，
 * 验证「不到阈值不动、到阈值 → 压缩 → 建会话 → 复制路由 → 交接消息」整条链路。
 *
 * 运行： node tests/smoke.mjs
 */
import assert from 'node:assert/strict'
import { apply } from '../lib/index.js'

let harnessSeq = 0

function makeHarness({ steps, provider = 'my-gateway', mode = 'compact-and-new-session', applyTimes = 1, dryRun = false, compactReturnsNull = false, workspaceId } = {}) {
	harnessSeq += 1
	const oldId = `session-old-${harnessSeq}`
	const calls = { compact: 0, create: 0, select: [], appended: [], info: [], warn: [] }
	const handlers = new Map()
	const agents = new Map()
	const newSessionId = `session-new-${harnessSeq}`

	const oldSession = { id: oldId, header: { id: oldId, cwd: 'D:\\work', agentPreset: 'standard' } }
	let idle = false
	const oldAgent = {
		id: oldSession.id,
		session: oldSession,
		options: { provider, model: 'my-model' },
		status: 'running',
		model: {
			current: () => ({ provider, model: 'my-model', reasoningEffort: 'high' }),
			select: () => {},
		},
		inbox: { append: () => {} },
	}
	agents.set(oldSession.id, oldAgent)

	let currentSteps = steps
	const services = {
		...(workspaceId === undefined ? {} : { workspaceRegistry: { list: () => [{ id: workspaceId, sessionIds: [oldId] }] } }),
		commands: { register: (definition) => { calls.command = definition; return () => {} } },
		sessionProjections: {
			snapshot: () => ({ values: { sessionStats: { steps: currentSteps, turns: Math.ceil(currentSteps / 2) } } }),
		},
		compaction: {
			async compactNow() {
				calls.compact += 1
				if (compactReturnsNull) return null
				return {
					summary: [{ type: 'text', text: '已完成：修正 A 模块；待办：跑 B 用例。' }],
					shadowedSeqs: [1, 2, 3],
					shadowedTokenCount: 4200,
				}
			},
		},
		sessionController: {
			async create(request) {
				calls.create += 1
				calls.createRequest = request
				agents.set(newSessionId, {
					id: newSessionId,
					session: { id: newSessionId, header: { id: newSessionId, cwd: request.cwd } },
					model: { select: (sel) => calls.select.push(sel) },
					followup: (message) => calls.appended.push({ target: 'followup', message }),
					inbox: { append: () => assert.fail('must use followup(), not inbox.append()') },
				})
				return { sessionId: newSessionId }
			},
		},
	}

	const ctx = {
		logger: { info: (t) => calls.info.push(t), warn: (t) => calls.warn.push(t) },
		effect(fn) {
			const dispose = fn()
			return typeof dispose === 'function' ? dispose : () => {}
		},
		on(event, handler) {
			handlers.set(event, handler)
			return () => {}
		},
		get: (name) => services[name],
		agents: { get: (id) => agents.get(id) },
	}

	for (let i = 0; i < applyTimes; i += 1) apply(ctx, { providers: 'my-gateway', thresholdSteps: 90, mode, dryRun, idleTimeoutMs: 3000, busyRetryDelayMs: 100, maxAttempts: 2 })
	const emit = (session, event) => handlers.get('session/event')?.(session, event)
	return { calls, emit, oldSession, oldAgent, services, setSteps: (n) => (currentSteps = n), agents, newSessionId }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// 1) 未到阈值：什么都不做。
{
	const h = makeHarness({ steps: 89 })
	h.emit(h.oldSession, { type: 'turn/end', data: { turn: 40 } })
	await sleep(50)
	assert.equal(h.calls.compact, 0, 'below threshold must not compact')
	assert.equal(h.calls.create, 0, 'below threshold must not create session')
	console.log('ok 1: below threshold is inert')
}

// 2) 到阈值：压缩 + 建会话 + 复制路由 + 交接消息。
{
	const h = makeHarness({ steps: 90 })
	h.emit(h.oldSession, { type: 'turn/end', data: { turn: 45 } })
	// waitIdle 轮询：把 agent 置空转后等任务跑完
	h.oldAgent.status = 'idle'
	await sleep(1400)
	assert.equal(h.calls.compact, 1, 'should compact once')
	assert.equal(h.calls.create, 1, 'should create one handoff session')
	assert.deepEqual(h.calls.createRequest, { cwd: 'D:\\work', agentPreset: 'standard' })
	assert.deepEqual(h.calls.select, [{ provider: 'my-gateway', model: 'my-model', reasoningEffort: 'high' }])
	assert.equal(h.calls.appended.length, 1, 'should seed exactly one handoff message')
	const seeded = h.calls.appended[0]
	assert.equal(seeded.target, 'followup')
	assert.equal(seeded.message.role, 'user')
	assert.equal(seeded.message.source.kind, 'user')
	const text = seeded.message.content[0].text
	assert.match(text, /自动交接/)
	assert.match(text, /已完成：修正 A 模块/)
	assert.match(text, /已就绪/)
	assert.match(text, /90 轮/)
	console.log('ok 2: compaction + handoff session + model route copy + seeded summary')
}

// 3) 每个会话默认只交接一次：交换手后不再重复开会话。
{
	const h = makeHarness({ steps: 90 })
	h.emit(h.oldSession, { type: 'turn/end', data: { turn: 45 } })
	h.oldAgent.status = 'idle'
	await sleep(1400)
	assert.equal(h.calls.create, 1, 'first handoff creates one session')
	h.setSteps(400) // 已经远超额度和 maxRotationsPerSession
	h.emit(h.oldSession, { type: 'turn/end', data: { turn: 46 } })
	await sleep(100)
	assert.equal(h.calls.compact, 1, 'a handed-off session must not compact again')
	assert.equal(h.calls.create, 1, 'a handed-off session must not spawn another handoff')
	console.log('ok 3: maxRotationsPerSession suppresses repeats')
}

// 4) 非名单内的 provider 不动。
{
	const h = makeHarness({ steps: 400, provider: 'deepseek-account' })
	h.emit(h.oldSession, { type: 'turn/end', data: { turn: 200 } })
	await sleep(100)
	assert.equal(h.calls.compact, 0, 'other providers must be untouched')
	assert.equal(h.calls.create, 0)
	console.log('ok 4: other providers are untouched')
}

// 5) mode: compact 只压缩不开会话。
{
	const h = makeHarness({ steps: 120, mode: 'compact' })
	h.emit(h.oldSession, { type: 'turn/end', data: { turn: 60 } })
	h.oldAgent.status = 'idle'
	await sleep(1400)
	assert.equal(h.calls.compact, 1)
	assert.equal(h.calls.create, 0, 'compact mode must not create a session')
	console.log('ok 5: compact-only mode')
}

// 6) 热重载可能同时存在多个实例：进程级守卫保证同一会话只交接一次。
{
	const h = makeHarness({ steps: 90, applyTimes: 2 })
	h.emit(h.oldSession, { type: 'turn/end', data: { turn: 45 } })
	h.oldAgent.status = 'idle'
	await sleep(1800)
	assert.equal(h.calls.create, 1, 'duplicate plugin instances must still create exactly one handoff session')
	console.log('ok 6: global guard de-duplicates concurrent instances')
}

// 7) dryRun：到阈值也不产生副作用。
{
	const h = makeHarness({ steps: 200, dryRun: true })
	h.emit(h.oldSession, { type: 'turn/end', data: { turn: 100 } })
	h.oldAgent.status = 'idle'
	await sleep(300)
	assert.equal(h.calls.compact, 0, 'dry run must not compact')
	assert.equal(h.calls.create, 0, 'dry run must not create a session')
	console.log('ok 7: dryRun has no side effects')
}

// 8) /turn-guard 命令可感知：status / check / now。
{
	const h = makeHarness({ steps: 40 })
	assert.ok(h.calls.command, 'command definition must be registered')
	const invocation = { agent: h.oldAgent, rawInput: '', commandId: 'cmd-1' }

	const status = await h.calls.command.handler(invocation)
	assert.equal(status.kind, 'success')
	assert.match(status.text, /threshold=90/)
	assert.match(status.text, /受保护/)
	assert.match(status.text, /rotations=0\/1/)

	const check = await h.calls.command.handler({ ...invocation, rawInput: 'check' })
	assert.equal(check.kind, 'success')
	assert.match(check.text, /不会触发/)

	h.setSteps(120)
	h.oldAgent.status = 'idle'
	const check2 = await h.calls.command.handler({ ...invocation, rawInput: 'check' })
	assert.match(check2.text, /会触发/)

	const now = await h.calls.command.handler({ ...invocation, rawInput: 'now' })
	assert.equal(now.kind, 'success')
	assert.equal(h.calls.compact, 1, '/turn-guard now should compact')
	assert.equal(h.calls.create, 1, '/turn-guard now should open a handoff session')
	console.log('ok 8: /turn-guard status/check/now')
}

// 9) 压缩返回 null 时，交接必须带本地兜底摘要；并按旧会话的 workspace 建新会话。
{
	const h = makeHarness({ steps: 95, compactReturnsNull: true, workspaceId: 'workspace-42' })
	// 先喂两条用户请求与一条助手回复，模拟旧会话的滚动缓冲
	h.emit(h.oldSession, { type: 'user/message', surfaceOp: 'append', data: { message: { source: { kind: 'user' }, content: [{ type: 'text', text: '继续实现你 fork 上的内存策略原型' }] } } })
	h.emit(h.oldSession, { type: 'user/message', surfaceOp: 'append', data: { message: { source: { kind: 'user' }, content: [{ type: 'text', text: '顺便把 workspace 分组也接过去' }] } } })
	h.emit(h.oldSession, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '接口改完、单测待跑' }] } } })
	h.emit(h.oldSession, { type: 'turn/end', data: { turn: 60 } })
	h.oldAgent.status = 'idle'
	await sleep(1600)
	assert.equal(h.calls.create, 1, 'handoff still opens a session when compaction yields nothing')
	assert.deepEqual(h.calls.createRequest, { workspaceId: 'workspace-42', agentPreset: 'standard' }, 'the handoff joins the old workspace instead of an ungrouped cwd session')
	const text = h.calls.appended[0].message.content[0].text
	assert.match(text, /本地记录的兜底内容/, 'empty compaction must fall back to the local digest')
	assert.match(text, /继续实现你 fork 上的内存策略原型/)
	assert.match(text, /workspace 分组也接过去/)
	assert.match(text, /接口改完、单测待跑/)
	console.log('ok 9: empty compaction falls back to a local digest and keeps the workspace')
}

console.log('\nall smoke checks passed')
