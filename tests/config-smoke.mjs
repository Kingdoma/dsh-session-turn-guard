/**
 * 宿主侧配置冒烟：Config schema 的默认值、热更新字段（volatile）标记与拆盒行为。
 *
 * 运行： node tests/config-smoke.mjs
 */
import assert from 'node:assert/strict'
import { Config } from '../lib/index.js'

/** @param {unknown} value @returns {unknown} */
const unwrap = (value) => (value !== null && typeof value === 'object' && typeof value.get === 'function' ? value.get() : value)

// 1) 默认值来自 schema
const defaults = Config({})
assert.equal(unwrap(defaults.providers), '')
assert.equal(unwrap(defaults.models), '')
assert.equal(unwrap(defaults.thresholdSteps), 90)
assert.equal(unwrap(defaults.mode), 'compact-and-new-session')
assert.equal(unwrap(defaults.maxRotationsPerSession), 1)
assert.equal(unwrap(defaults.dryRun), false)
assert.equal(defaults.enabled, true)
assert.equal(defaults.traceFile, '')

// 2) 用户值覆盖默认
const custom = Config({ providers: 'a,b', models: 'm1, m2', thresholdSteps: 42, mode: 'compact', maxRotationsPerSession: 3, dryRun: true })
assert.equal(unwrap(custom.providers), 'a,b')
assert.equal(unwrap(custom.thresholdSteps), 42)
assert.equal(unwrap(custom.mode), 'compact')
assert.equal(unwrap(custom.maxRotationsPerSession), 3)
assert.equal(unwrap(custom.dryRun), true)

// 3) 热更新字段在 schema 里带 volatile，设置页才看得到
const dict = Config.dict ?? {}
const volatileKeys = Object.entries(dict)
	.filter(([, child]) => child?.meta?.volatile === true)
	.map(([key]) => key)
	.sort()
assert.deepEqual(volatileKeys, ['dryRun', 'maxRotationsPerSession', 'mode', 'models', 'providers', 'thresholdSteps'])
// 非热更新字段不进设置表单，作为普通配置存在
assert.equal(dict.traceFile?.meta?.volatile, undefined)
assert.equal(dict.enabled?.meta?.volatile, undefined)

// 4) 数字字段拒绝字符串（schemastery 会转换，但非法值必须抛）
assert.throws(() => Config({ thresholdSteps: 'not-a-number' }))

console.log('ok: config schema defaults, overrides and volatile flags')
