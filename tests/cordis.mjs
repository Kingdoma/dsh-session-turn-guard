import { Context, Service } from '@deepseek-ai/cordis'
import { apply, name, inject } from '../lib/index.js'

class Agents extends Service {
  constructor(ctx) { super(ctx, 'agents'); this.map = new Map() }
  get(id) { return this.map.get(id) }
}

const root = new Context()
root.plugin(Agents)
await new Promise((r) => setTimeout(r, 50))
console.log('agents ready:', root.get('agents') !== undefined)

const fiber = root.plugin({ name, inject, apply }, { thresholdSteps: 90 })
await new Promise((r) => setTimeout(r, 200))
console.log('plugin fiber state:', fiber.state, '(2 = active)')

// 无 agent 的 session 事件不应炸
root.emit('session/event', { id: 'session-x', header: { id: 'session-x' } }, { type: 'turn/end', data: { turn: 0 } })
root.emit('session/event', { id: 'session-x', header: { id: 'session-x' } }, { type: 'step/end', data: { turn: 0, step: 0 } })
console.log('events dispatched without throwing')

await root.registry.delete(fiber)
await new Promise((r) => setTimeout(r, 50))
console.log('unloaded cleanly')

