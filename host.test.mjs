import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtempDisposableSync } from 'node:fs'
import { test } from 'node:test'
import { hostRequire } from './host.js'
import * as plugin from './index.js'

const root = process.env.DSH_ENGINE || process.cwd()
const load = createRequire(root + '/packages/subagent/subagent/package.json')
const { Context } = load('@deepseek-ai/cordis')
const { LlmAdapter } = load('@deepseek-ai/dsh-llm')
const { defineTool } = hostRequire('@deepseek-ai/dsh-tools')

const text = content => [
  { type: 'block-start', index: 0, blockType: 'text' },
  { type: 'text-delta', index: 0, text: content },
  { type: 'block-end', index: 0, block: { type: 'text', text: content } },
  { type: 'finish', reason: { kind: 'stop' } },
]
const toolCall = (name, id) => [
  { type: 'block-start', index: 0, blockType: 'tool-call' },
  { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: '{}' },
  { type: 'block-end', index: 0, block: { type: 'tool-call', name, id, arguments: '{}' } },
  { type: 'finish', reason: { kind: 'tool-calls' } },
]

test('rc5: real caller delivery, child tool loop, hard read-only guard and silent review', async t => {
  const tmp = mkdtempDisposableSync('/tmp/awareness-host-')
  const ctx = new Context()
  t.after(async () => { await ctx.fiber.dispose(); if (/^\/tmp\/awareness-host-\w+$/.test(tmp.path)) tmp.remove() })
  await load('@deepseek-ai/dsh-agent-loop-testkit').mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(load('@deepseek-ai/dsh-agent-loop').default, { agents: [] })
  await ctx.plugin(hostRequire('@deepseek-ai/dsh-subagent').default)
  await ctx.plugin(hostRequire('@deepseek-ai/dsh-subagent-spawn-in-process'), { providerName: 'spawn' })
  const requests = [], executed = [], children = [], notices = []
  const script = [text('{"action":"invite","note":"核对 P6"}'), toolCall('read', 'one'), toolCall('write', 'two'),
    text('{"action":"silent"}'), text('{"action":"remind","note":"核实导出"}')]
  class Scripted extends LlmAdapter {
    async resolveModel(provider, model) { return { provider, id: model, name: model, reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }] } } }
    async *stream(opts) { requests.push(opts); yield* script.shift() }
  }
  ctx.llm.registerAdapter(['agy-cli', 'google', 'leaf', 'neko'], new Scripted())
  ctx.provide('contextProvider', { handlesSession: () => false, async readContextView() { return { rows: [
    { ref: 'parent#p:p1', kind: 'user', active: true, text: '请导出' },
  ] } } })
  function fake(name) {
    return defineTool({ name, description: name, parameters: {}, output: { schema: { type: 'string' }, render: (_, value) => [{ type: 'text', text: value }] },
      async execute() { executed.push(name); return 'P6 evidence' } })
  }
  for (const name of ['read', 'write', 'bash', 'subagent']) ctx.tools.register(fake(name))
  await ctx.plugin(plugin)
  ctx.on('agent/created', ({ agent }) => {
    if (agent.id === 'parent') return
    children.push(agent)
    agent.ctx.tools.register(fake('local_writer'))
    for (const name of ['write', 'bash', 'subagent', 'awareness', 'local_writer']) {
      assert.ok(ctx.tools.checkGuards({ agent, name }))
      if (name !== 'local_writer') assert.equal(ctx.tools.get(name, agent), undefined)
    }
  })
  ctx.on('agent/inbox/inserted', ({ agent, message }) => { if (agent.id === 'parent') notices.push(message) })
  const { agent } = await ctx.agents.create({ sessionId: 'parent', meta: { cwd: tmp.path }, agentOptions: { provider: 'neko', model: 'fixture' } })
  let seq = 0
  async function call(args) {
    const batch = await ctx.tools.execute({ agent, signal: new AbortController().signal,
      calls: [{ type: 'tool-call', id: `call-${++seq}`, name: 'awareness', arguments: JSON.stringify(args) }] })
    const result = batch.results[0].result
    assert.equal(result.isError, false, JSON.stringify(result))
    return JSON.parse(result.content[0].text)
  }
  assert.equal((await call({ action: 'start', firstSeconds: 1, principles: [{ text: 'pin one' }] })).enabled, true)
  const review = await call({ action: 'check' })
  assert.equal(review.action, 'silent', JSON.stringify({ review, requests: requests.length, executed }))
  assert.equal(review.via, 'subagent')
  assert.deepEqual(executed, ['read'])
  assert.match(JSON.stringify(requests[1].messages), /核对 P6/)
  assert.match(JSON.stringify(requests[1].messages), /pin one/)
  assert.equal(requests[1].reasoningEffort, 'low')
  assert.match(JSON.stringify(requests[2].messages), /P6 evidence/)
  assert.match((await call({ action: 'check', target: 'observer' })).advice, /核实导出/)
  assert.equal(children.length, 2)
  assert.ok(children.every(child => !ctx.agents.get(child.id)))
  assert.deepEqual(notices, [])
})

test('rc5: plugin fiber dispose aborts an in-flight observer subagent without orphan child or late notice', async t => {
  const tmp = mkdtempDisposableSync('/tmp/awareness-host-')
  const ctx = new Context()
  t.after(async () => { await ctx.fiber.dispose(); if (/^\/tmp\/awareness-host-\w+$/.test(tmp.path)) tmp.remove() })
  await load('@deepseek-ai/dsh-agent-loop-testkit').mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(load('@deepseek-ai/dsh-agent-loop').default, { agents: [] })
  await ctx.plugin(hostRequire('@deepseek-ai/dsh-subagent').default)
  await ctx.plugin(hostRequire('@deepseek-ai/dsh-subagent-spawn-in-process'), { providerName: 'spawn' })

  const childStarted = Promise.withResolvers()
  const children = [], notices = []
  class Hanging extends LlmAdapter {
    async resolveModel(provider, model) { return { provider, id: model, name: model, reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }] } } }
    async *stream(opts) {
      childStarted.resolve(opts)
      await new Promise((_, reject) => {
        if (opts.signal?.aborted) reject(opts.signal.reason)
        else opts.signal?.addEventListener('abort', () => reject(opts.signal.reason), { once: true })
      })
    }
  }
  ctx.llm.registerAdapter(['agy-cli', 'google', 'leaf', 'neko'], new Hanging())
  ctx.provide('contextProvider', { handlesSession: () => false, async readContextView() { return { rows: [
    { ref: 'parent#p:p1', kind: 'user', active: true, text: '请导出' },
  ] } } })
  const awarenessFiber = await ctx.plugin(plugin)
  ctx.on('agent/created', ({ agent }) => { if (agent.id !== 'parent') children.push(agent) })
  ctx.on('agent/inbox/inserted', ({ agent, message }) => { if (agent.id === 'parent') notices.push(message) })

  const { agent } = await ctx.agents.create({ sessionId: 'parent', meta: { cwd: tmp.path }, agentOptions: { provider: 'neko', model: 'fixture' } })
  const pendingCheck = ctx.tools.execute({
    agent,
    signal: new AbortController().signal,
    calls: [{ type: 'tool-call', id: 'call-dispose-1', name: 'awareness', arguments: JSON.stringify({ action: 'check', target: 'observer' }) }],
  })

  const streamOpts = await childStarted.promise
  assert.equal(children.length, 1)
  await awarenessFiber.dispose()

  const batch = await pendingCheck
  const result = batch.results[0].result
  assert.equal(result.isError, false, JSON.stringify(result))
  assert.equal(JSON.parse(result.content[0].text).action, 'skipped')
  assert.equal(streamOpts.signal.aborted, true)
  assert.equal(ctx.agents.get(children[0].id), undefined)
  assert.deepEqual(notices, [])
})
