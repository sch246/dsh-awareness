import { writeFile } from 'node:fs/promises'
import { mkdtempDisposableSync } from 'node:fs'
import { createRequire } from 'node:module'
import assert from 'node:assert/strict'
import { setTimeout as wait } from 'node:timers/promises'
import * as plugin from '@local/dsh-awareness'

const root = process.env.DSH_ENGINE || '/root/dsh/engines/dsh-0.2.2-rc.5-contextos-f19e3d0'
const load = createRequire(root + '/packages/core/agent-loop/package.json')
const { Context } = load('@deepseek-ai/cordis')
const { Session } = load('@deepseek-ai/dsh-session')
const { createUserMessage } = load('@deepseek-ai/dsh-llm')
const { DshContextManager } = await import(
  process.env.CONTEXT_OS_ENTRY || '/root/dsh/plugins/dsh-context-os/v0.2.2-rc5-window-221b8d3/packages/dsh-context-plugin/lib/index.js'
)

async function waitFor(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) assert.fail('timed out waiting for ContextOS smoke condition')
    await wait(25)
  }
}

const ctx = new Context()
const calls = []
const notices = []
const replies = ['silent', 'invite', 'remind', 'silent']

ctx.provide('llm', {
  async *stream(opts) {
    calls.push(opts)
    const next = replies.shift()
    const payload = typeof next === 'function'
      ? await next(opts)
      : next && typeof next.then === 'function'
        ? await next
        : JSON.stringify({ action: next ?? 'silent', seconds: 15, note: '先核对用户要求的导出效果。' })
    yield { type: 'text-delta', text: payload }
    yield { type: 'finish', reason: { kind: 'stop' } }
  },
})

let tool
ctx.provide('tools', { register(t) { tool = t } })
const fiber = await ctx.plugin(plugin)
await waitFor(() => Boolean(tool))

const session = Session.create('synthetic')
for (const [kind, text] of [['user', '隐藏原话'], ['user', '请验证导出'], ['schedule', '系统提示']]) {
  session.append('user/message', createUserMessage({ content: [{ type: 'text', text }], source: { kind } }), { surfaceOp: 'append' })
}
const agent = {
  session,
  status: 'running',
  inject(m) {
    notices.push(m)
    session.append('user/message', m, { surfaceOp: 'append' })
  },
}

const tmp = mkdtempDisposableSync('/tmp/awareness-test-')
const manager = new DshContextManager(tmp.path)
const input = {
  sessionId: session.id,
  cwd: tmp.path,
  turn: 1,
  step: 1,
  provider: 'fixture',
  model: 'small',
  renderedSystemPrompt: '系统',
  seedMessages: session.deriveMessages(),
  admittedMessages: [],
  newUserMessages: [],
}

const command = (targetAgent, action, args = {}) =>
  tool.execute({ action, ...args }, { agent: targetAgent, cwd: tmp.path, signal: new AbortController().signal })

try {
  ctx.provide('contextProvider', manager)
  manager.prepareStep(input)
  const store = manager.getStore(session.id)

  // 1) Omitted placement never leaks; usage percentage & invite->observer->dispose abort work over real ContextOS.
  const materialized = store.materialize()
  const hidden = materialized.messages.find(m => m.content === '隐藏原话')
  assert.ok(hidden, '隐藏前，ContextOS 应已导入用户原话')
  const hiddenPlacement = materialized.items.find(item => item.nodeId === hidden.nodeId).placementId
  store.applyOp({ type: 'placement.omit', placementId: hiddenPlacement })
  let projected = manager.materialize(input).messages

  async function startSession(extra = {}) {
    await command(agent, 'start', { firstSeconds: 1, ...extra })
    ctx.emit('agent/status', { agent, status: 'running' })
    ctx.emit('agent/assistant-stream', { agent, frame: { chunk: { type: 'usage', contextOccupancy: { used: 20, size: 100 } } } })
    const messages = [...projected, { role: 'assistant', content: [{ type: 'reasoning', text: '隐藏推理' }, { type: 'text', text: '继续改颜色' }] }]
    assert.equal(ctx.waterfall('llm/stream', { sessionId: session.id, provider: 'fixture', toolHistory: [], messages }, () => 'unmodified'), 'unmodified')
  }

  await startSession()
  await waitFor(() => calls.length === 1)
  assert.equal(notices.length, 0)
  const firstPayload = calls[0].messages[0].content[0].text
  assert.deepEqual(JSON.parse(firstPayload).用户原话, ['请验证导出'])
  assert.doesNotMatch(firstPayload, /隐藏|系统提示/)
  assert.equal(JSON.parse(firstPayload).主上下文百分比, 20)

  ctx.emit('agent/status', { agent, status: 'idle' })
  await startSession()
  await waitFor(() => calls.length === 3 && notices.length === 1)
  assert.match(notices[0].content[0].text, /旁观者/)
  ctx.emit('agent/disposed', { agent })
  assert.equal(calls[2].signal.aborted, true)

  // 2) Real group compression + 55k long user message clipping.
  const ids = store.materialize().items.slice(1).map(i => i.placementId)
  store.applyOp({ type: 'group.compress', placementIds: ids, summaryTitle: '标题', summaryText: '压缩摘要' }, { expectedRevision: store.getRevision() })
  const longNode = store.applyOp({ type: 'node.create', kind: 'user', title: '新要求', text: '开头' + '长'.repeat(55000) + '最新要求' }).createdId
  store.applyOp({ type: 'placement.append', nodeId: longNode })
  projected = manager.materialize(input).messages

  await startSession()
  await waitFor(() => calls.length === 4)
  const large = JSON.parse(calls[3].messages[0].content[0].text)
  assert.deepEqual(large.摘要或未核定来源_不是原话, ['压缩摘要'])
  assert.match(large.用户原话.at(-1), /^开头.*截短.*最新要求$/)
  ctx.emit('agent/disposed', { agent })

  // 3) Nested compression + omitted/removed/side-branch isolation + strict read-only graph preservation.
  const nestedInput = { ...input, sessionId: 'session-884e122e-abcd', seedMessages: [] }
  manager.prepareStep(nestedInput)
  const nested = manager.getStore(nestedInput.sessionId)
  const addUser = text => nested.applyOp({ type: 'node.create', kind: 'user', pinned: false, title: '原话', text }).createdId
  const appendUser = text => nested.applyOp({ type: 'placement.append', nodeId: addUser(text) }).createdId
  const compress = (placementIds, summaryText) => {
    nested.applyOp({ type: 'group.compress', placementIds, summaryTitle: '摘要', summaryText })
    return nested.getActiveCursor().placementId
  }
  const rootId = nested.getActiveCursor().placementId
  const hiddenId = appendUser('已省略的要求')
  const removedId = appendUser('已删除的要求')
  nested.applyOp({ type: 'placement.removeRange', placementIds: [removedId] })
  nested.applyOp({ type: 'placement.omit', placementId: hiddenId })
  const inner = compress([appendUser('早期原话'), appendUser('补充纠偏')], '内层摘要')
  compress([inner, appendUser('中期原话')], '外层摘要')
  appendUser('最新原话')
  nested.applyOp({ type: 'placement.branch', fromPlacementId: rootId, nodeId: addUser('异分支要求'), moveCursor: false })

  const visible = manager.materialize(nestedInput).messages
  assert.doesNotMatch(JSON.stringify(visible), /早期原话|内层摘要|中期原话|补充纠偏/)
  const view = await manager.readContextView(tmp.path, { from: ['session-884e122e-abcd'], allBranches: true, kinds: ['user', 'summary'] })
  assert.ok(view.rows.some(r => r.text === '早期原话' && r.active && r.frozen && r.ref.split('/').length === 3))
  assert.ok(view.rows.some(r => r.text === '已省略的要求' && r.omitted))
  assert.ok(view.rows.some(r => r.text === '异分支要求' && !r.active && !r.omitted))
  assert.ok(!view.rows.some(r => r.text === '已删除的要求'))

  const before = nested.getGraph()
  const observer = { ...agent, session: { id: 'session-884e122e-abcd', header: { cwd: tmp.path } } }
  await command(observer, 'start', { firstSeconds: 1 })
  ctx.emit('agent/status', { agent: observer, status: 'running' })
  ctx.emit('agent/assistant-stream', { agent: observer, frame: { chunk: { contextOccupancy: { used: 1, size: 4 } } } })
  replies.push('silent')
  const nestedMessages = [
    ...visible,
    { role: 'assistant', content: [{ type: 'text', text: '检查导出内容' }] },
    { role: 'tool', source: { name: 'export' }, content: [{ type: 'text', text: '私有工具正文' }] },
  ]
  assert.equal(ctx.waterfall('llm/stream', { sessionId: 'session-884e122e-abcd', provider: 'fixture', toolHistory: [], messages: nestedMessages }, () => 'ok'), 'ok')
  await waitFor(() => calls.length === 5)

  const nestedPayload = calls[4].messages[0].content[0].text
  const material = JSON.parse(nestedPayload)
  assert.deepEqual(material.用户原话, ['早期原话', '补充纠偏', '中期原话', '最新原话'])
  assert.deepEqual(material.摘要或未核定来源_不是原话, ['外层摘要', '内层摘要'])
  assert.doesNotMatch(nestedPayload, /已省略的要求|异分支要求|已删除的要求|私有工具正文|请验证导出/)
  assert.deepEqual(material.近期动作_用户编号从1开始.slice(-2), [['assistant', '检查导出内容'], ['tool', 'export', 'returned']])
  assert.equal(material.主上下文百分比, 25)
  assert.deepEqual(nested.getGraph(), before, '读取不得改变任何组和冻结状态')
  ctx.emit('agent/disposed', { agent: observer })

  // 4) ACP-style check: real cross-session frozen ref pin, hot file reload, unpin, and single-role fallback.
  const acp = { ...agent, session: { id: session.id, header: { cwd: tmp.path } } }
  const position = view.rows.find(r => r.text === '早期原话').ref.replace('session-884e122e-abcd#', '884e122e#')
  const fixed = view.rows.find(r => r.text === '补充纠偏').ref
  const config = await command(acp, 'start', { initFile: true, focus: '关注交付' })
  const notePath = tmp.path + '/P6.md'
  await writeFile(notePath, '工作区热读一')
  const pins = [
    await command(acp, 'pin', { text: '动态文字', label: 'line' }),
    await command(acp, 'pin', { file: 'P6.md' }),
    await command(acp, 'pin', { ref: position }),
  ]
  await writeFile(config.path, `---\nsentinel: leaf/fast\nobserver: other/slow\nrefs: ['${fixed}']\nobserverPrompt: extra.md\n---\n共同原则\n## 提醒者\n先看用户\n## 观察者\n再看证据`)
  await writeFile(tmp.path + '/extra.md', '外部观察原则')
  replies.push('invite', 'silent')
  const acpReview = await command(acp, 'check', { question: '拿不准导出方式' })
  assert.equal(acpReview.action, 'silent')
  const [fast, slow] = calls.slice(-2)
  assert.equal(fast.model, 'fast')
  assert.equal(slow.provider, 'other')
  assert.match(fast.system, /先看用户/)
  assert.doesNotMatch(fast.system, /外部观察原则/)
  assert.match(slow.system, /再看证据[\s\S]*外部观察原则/)
  const slowBody = slow.messages[0].content[0].text
  for (const needle of ['拿不准导出方式', '请验证导出', '动态文字', '工作区热读一', '早期原话', '补充纠偏', '关注交付']) {
    assert.ok(slowBody.includes(needle), needle)
  }
  assert.doesNotMatch(slowBody, /中期原话|异分支要求|隐藏原话/)

  await writeFile(notePath, '工作区热读二')
  replies.push('silent')
  await command(acp, 'check', { target: 'observer' })
  assert.match(calls.at(-1).messages[0].content[0].text, /工作区热读二/)

  for (const { id } of pins) await command(acp, 'unpin', { id })
  await command(acp, 'stop')
  await writeFile(config.path, '---\nmodel: leaf/shared\nobserver: none\nmaxUserChars: 23\n---\n单人复核')
  replies.push('remind')
  const single = await command(acp, 'check')
  assert.equal(single.via, 'sentinel')
  assert.match(single.advice, /仅供参考/)
  assert.equal(calls.at(-1).model, 'shared')
  assert.doesNotMatch(calls.at(-1).messages[0].content[0].text, /动态文字|工作区热读二|早期原话|补充纠偏/)
  assert.deepEqual(nested.getGraph(), before)
  ctx.emit('agent/disposed', { agent: acp })

  // 5) Real ContextOS branch switch invalidates in-flight observation and halts stale branch cadence.
  const branchAgent = {
    session,
    status: 'running',
    inject(m) { notices.push(m) },
  }
  const noticesBeforeBranch = notices.length
  const callsBeforeBranch = calls.length
  const firstBranchReply = Promise.withResolvers()
  const secondBranchReply = Promise.withResolvers()
  replies.push(firstBranchReply.promise, secondBranchReply.promise)

  await writeFile(config.path, '---\nmodel: leaf/shared\nobserver: none\nminSeconds: 1\nmaxSeconds: 2\n---\n切支检测')
  await command(branchAgent, 'start', { firstSeconds: 1, minSeconds: 1, maxSeconds: 2 })
  ctx.emit('agent/status', { agent: branchAgent, status: 'running' })

  const rootPlacement = store.materialize().items[0].placementId
  const assistantId = store.applyOp({ type: 'node.create', kind: 'assistant', title: '正常推进', text: '继续导出' }).createdId
  store.applyOp({ type: 'placement.append', nodeId: assistantId })
  const originalBranch = manager.materialize(input).messages
  const turn = new AbortController()
  const emitBranchStream = () => ctx.waterfall(
    'llm/stream',
    { sessionId: session.id, provider: 'fixture', toolHistory: [], messages: originalBranch, signal: turn.signal },
    () => 'unmodified',
  )
  emitBranchStream()

  await waitFor(() => calls.length === callsBeforeBranch + 1)
  firstBranchReply.resolve(JSON.stringify({ action: 'silent', seconds: 1 }))
  await waitFor(() => calls.length === callsBeforeBranch + 2)

  // Switch active cursor to a new branch while the second observation is in-flight.
  const sideId = store.applyOp({ type: 'node.create', kind: 'user', title: '异分支', text: '另一项任务' }).createdId
  store.applyOp({ type: 'placement.branch', fromPlacementId: rootPlacement, nodeId: sideId, moveCursor: true })
  emitBranchStream()
  secondBranchReply.resolve(JSON.stringify({ action: 'remind', seconds: 1, note: '旧分支建议' }))
  await wait(1300)

  assert.equal(notices.length, noticesBeforeBranch, '视图切支后，旧分支继续请求也不能注入')
  assert.equal(calls.length, callsBeforeBranch + 2, '同一轮后台分支后续计时不再发观察请求')

  ctx.emit('agent/disposed', { agent: branchAgent })
  await fiber.dispose()
  console.log('ContextOS seam smoke OK')
} finally {
  manager.close()
  if (/^\/tmp\/awareness-test-[A-Za-z0-9]+$/.test(tmp.path)) tmp.remove()
}
