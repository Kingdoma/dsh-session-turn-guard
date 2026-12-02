/**
 * 浏览器半身的离线冒烟：伪造 react/jsx-runtime 与 ui-primitives，跑一遍
 * `window.__ModuleLoader__.load` → `inject` → `apply` → 组件渲染，
 * 确认字段列表、槽位注册和 summary 分支都成立。
 *
 * 运行： node tests/client-smoke.mjs
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const bundlePath = join(here, '..', 'client.js')

let captured
globalThis.window = {
	__ModuleLoader__: {
		load(definition) {
			captured = definition
		},
	},
}

// 载入 bundle（它只会调用 window.__ModuleLoader__.load）
const source = readFileSync(bundlePath, 'utf8')
await import(`data:text/javascript;base64,${Buffer.from(source, 'utf8').toString('base64')}`)
assert.ok(captured, 'bundle must register itself with the module loader')
assert.equal(captured.id, 'dsh-session-turn-guard')

/** 极简 jsx 运行时：把元素记录成普通对象。 */
const jsxRuntime = {
	Fragment: Symbol('Fragment'),
	jsx: (type, props, key) => ({ type, props, key }),
	jsxs: (type, props, key) => ({ type, props, key }),
}

/** 假 primitives：记录字段声明与渲染。 */
class FakeFormModel {
	constructor(scope, fields) {
		this.scope = scope
		this.fields = fields
		this.disposed = false
	}
	bind(projection) {
		this.projection = projection
		return { kind: 'store', get: projection }
	}
	shell() {
		return { available: true, writable: true, dirty: false, invalid: false, saving: false, failed: false }
	}
	field(name) {
		return { text: `${name}-value`, overridden: false, invalid: false }
	}
	actions() {
		return { save: () => {}, discard: () => {}, edit: () => {}, resetField: () => {} }
	}
	dispose() {
		this.disposed = true
	}
}
const primitives = {
	Fragment: Symbol('Fragment'),
	SettingsForm: 'SettingsForm',
	SettingsValueField: 'SettingsValueField',
	SettingsFormModel: FakeFormModel,
	settingsTextField: (name) => ({ name, kind: 'text' }),
	settingsNumberField: (name) => ({ name, kind: 'number' }),
}

const requireStub = (id) => {
	if (id === 'react/jsx-runtime') return jsxRuntime
	if (id === '@deepseek-ai/dsh-client-ui-primitives') return primitives
	throw new Error(`unexpected require: ${id}`)
}

const plugin = captured.factory(requireStub)
assert.equal(plugin.name, 'dsh-session-turn-guard')
assert.deepEqual(plugin.inject, ['slots', 'locale', 'configForms'])
assert.equal(typeof plugin.apply, 'function')

// 假浏览器 ctx
const recorded = { registrations: [], locales: [] }
const scope = { namespace: 'session-turn-guard' }
const ctx = {
	effect(fn) {
		const dispose = fn()
		return typeof dispose === 'function' ? dispose : () => {}
	},
	locale: {
		register(ns, dictionaries) {
			recorded.locales.push({ ns, dictionaries })
			return () => {}
		},
		bind: () => (key) => key,
	},
	configForms: {
		get(ns) {
			recorded.scope = ns
			return scope
		},
		whileServed(namespaces, factory) {
			recorded.served = namespaces
			return factory()
		},
	},
	slots: {
		inject(name, factory) {
			recorded.injectSlot = name
			return factory()
		},
		register(registration, component) {
			recorded.registrations.push({ registration, component })
			return () => {}
		},
	},
}

plugin.apply(ctx)

assert.equal(recorded.scope, 'session-turn-guard', 'form must bind the plugin namespace')
assert.deepEqual(recorded.served, ['session-turn-guard'])
assert.equal(recorded.injectSlot, 'plugins.item')
assert.equal(recorded.registrations.length, 1, 'exactly one settings page registered')
const { registration, component } = recorded.registrations[0]
assert.equal(registration.name, 'plugins.item')
assert.equal(registration.id, 'session-turn-guard')
assert.equal(typeof registration.label, 'function')

// 表单字段
const face = registration.inject()
assert.ok(face.hooks.sessionTurnGuard, 'slot face must publish the snapshot store')
const projection = face.hooks.sessionTurnGuard.get()
for (const key of ['providers', 'models', 'thresholdSteps', 'mode', 'maxRotationsPerSession']) {
	assert.ok(projection[key], `projection must expose ${key}`)
}
assert.equal(projection.writable, true)

// summary 分支不渲染表单
const summary = component({ t: (key) => key, view: 'summary' })
assert.equal(summary, 'description')

// form 分支渲染出 5 个字段
const form = component({
	t: (key) => key,
	view: 'form',
	useSessionTurnGuard: (select) => select(projection),
	save: () => {},
	discard: () => {},
	edit: () => {},
	resetField: () => {},
})
assert.equal(form.type, 'SettingsForm')
const children = form.props.children.props.children
assert.equal(children.length, 5, 'five editable fields')
assert.deepEqual(
	children.map((node) => node.props.id),
	[
		'plugin-config-session-turn-guard-providers',
		'plugin-config-session-turn-guard-models',
		'plugin-config-session-turn-guard-thresholdSteps',
		'plugin-config-session-turn-guard-mode',
		'plugin-config-session-turn-guard-maxRotationsPerSession',
	],
)
assert.equal(children[2].props.numeric, true, 'threshold is a numeric field')
assert.equal(children[3].props.numeric, undefined, 'mode is a text field')

console.log('ok: client bundle registers one settings page with 5 fields')
