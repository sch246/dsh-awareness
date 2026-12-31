import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempDisposableSync, existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { apply } from './index.js'

const realSetTimeout = globalThis.setTimeout
const realWait = ms => new Promise(resolve => realSetTimeout(resolve, ms))

async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) assert.fail('timed out waiting for async lifecycle step')
    await realWait(5)
  }
}

function setup(t, { strictLogger = true } = {}) {
  const tmp = mkdtempDisposableSync('/tmp/awareness-life-')
  const hooks = {}, calls = [], notices = [], replies = [], services = {}, warnings = []
  const agent = { session: { id: 'root', header: { cwd: tmp.path } }, status: 'running', inject: msg => notices.push(msg) }
  let tool, cleanup
  apply({
    logger: {
      info() {},
      warn(reason) {
        warnings.push(String(reason))
        if (strictLogger) throw new Error(reason)
      },
    },
    effect(fn) { cleanup = fn() },
    inject(_, reg) { reg({ tools: { register(value) { tool = value } } }) },
    on(name, fn) { hooks[name] = fn },
    get(name) { return services[name] },
    llm: {
      async *stream(request) {
        calls.push(request)
        const next = replies.shift() ?? { action: 'silent' }
        const resolved = typeof next === 'function'
          ? await next(request)
          : next && typeof next.then === 'function'
            ? await next
            : next
        if (typeof resolved === 'string') {
          yield { type: 'text-delta', text: resolved }
          yield { type: 'finish', reason: { kind: 'stop' } }
        } else if (resolved && resolved.kind === 'error') {
          yield { type: 'finish', reason: resolved }
        } else {
          yield { type: 'text-delta', text: JSON.stringify(resolved) }
          yield { type: 'finish', reason: { kind: 'stop' } }
        }
      },
    },
  })
  t.after(async () => {
    await cleanup?.()
    if (/^\/tmp\/awareness-life-[a-zA-Z0-9]+$/.test(tmp.path)) tmp.remove()
  })
  const call = (action, args = {}, caller = agent) =>
    tool.execute({ action, ...args }, { agent: caller, signal: new AbortController().signal })
  const userMsg = text => ({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
  const stream = ({ sessionId = 'root', purpose, provider = 'neko', messages, signal } = {}) =>
    hooks['llm/stream']({
      sessionId,
      provider,
      purpose,
      signal,
      toolHistory: [],
      messages: messages ?? [
        userMsg('复核原话'),
        { role: 'assistant', content: [{ type: 'text', text: '最近工作' }] },
      ],
    }, () => 'next')
  const step = () => hooks['tools/result']({ agent, name: 'read' })
  const status = value => { agent.status = value; hooks['agent/status']({ agent, status: value }) }
  return { hooks, agent, call, stream, step, status, userMsg, calls, notices, replies, services, warnings, cwd: tmp.path }
}

test('disabled by default without writing .dsh and ignores unrelated or self-referential streams', async t => {
  const { call, stream, step, status, calls, cwd } = setup(t)
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100000 })

  status('running')
  assert.equal(stream(), 'next')
  step()
  t.mock.timers.tick(1_000_000)
  await realWait(20)
  assert.equal(calls.length, 0)
  assert.equal((await call('status')).enabled, false)
  assert.ok(!existsSync(cwd + '/.dsh'))

  await call('start', { firstSeconds: 2, mode: 'sentinel-only' })
  stream({ sessionId: 'other' })
  stream({ sessionId: 'root', purpose: 'dsh-awareness' })
  t.mock.timers.tick(5000)
  await realWait(20)
  assert.equal(calls.length, 0)
})

test('timing cadence, cooldown, step trigger, dedup, idle pause, and stop', async t => {
  const { call, stream, step, status, calls, notices, replies } = setup(t)
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100000 })

  const settings = await call('start', { initFile: true, firstSeconds: 2, mode: 'sentinel-only' })
  assert.equal(settings.mode, 'sentinel-only')
  assert.equal(settings.observer, null)

  const edit = (cooldown, every) => writeFile(
    settings.path,
    `---\nmodel: leaf/new\nminSeconds: 2\nmaxSeconds: 3\ncooldownSeconds: ${cooldown}\nminMessages: 0\neverySteps: ${every}\nrecent: 0\n---\n复核`,
  )
  await edit(60, 0)
  replies.push(...['一', '二', '二', '三'].map(note => ({ action: 'remind', note, seconds: 100 })))

  stream()
  t.mock.timers.tick(1999)
  await realWait(15)
  assert.equal(calls.length, 0)

  t.mock.timers.tick(1)
  await waitFor(() => notices.length === 1)
  assert.equal(calls[0].provider, 'leaf')
  assert.equal(calls[0].model, 'new')
  assert.deepEqual(JSON.parse(calls[0].messages[0].content[0].text).近期动作_用户编号从1开始, [])

  // During cooldownSeconds=60, automatic checks skip the LLM call completely instead of wasting tokens.
  t.mock.timers.tick(3000)
  await realWait(15)
  assert.equal(calls.length, 1)
  assert.equal(notices.length, 1, 'cooldown skips model call')

  // everySteps=2 triggers on second tool step once cooldown=0 and minSeconds has elapsed; identical note is deduplicated.
  await edit(0, 2)
  t.mock.timers.tick(2000)
  step()
  await realWait(15)
  assert.equal(calls.length, 1)
  step()
  await waitFor(() => notices.length === 2)

  await edit(0, 1)
  t.mock.timers.tick(2000)
  step()
  await waitFor(() => calls.length === 3)
  await realWait(15)
  assert.equal(notices.length, 2, 'dedup')

  // Idle pauses timers; resuming triggers again; stop halts all future checks.
  status('idle')
  t.mock.timers.tick(60_000)
  await realWait(15)
  assert.equal(calls.length, 3)

  status('running')
  stream()
  t.mock.timers.tick(2000)
  await waitFor(() => notices.length === 3)

  await call('stop')
  assert.equal((await call('status')).enabled, false)
  step()
  stream()
  t.mock.timers.tick(900_000)
  await realWait(20)
  assert.equal(calls.length, 4)
})

for (const event of ['stop', 'agent/disposed']) {
  test(`${event} releases an in-flight observer without delivering a late result`, async t => {
    const { call, agent, hooks, services, notices } = setup(t)
    const started = Promise.withResolvers(), end = Promise.withResolvers()
    let disposals = 0
    services.contextProvider = { async readContextView() { return { rows: [{ ref: 'root#p:x', kind: 'user', text: '用户要求' }] } } }
    services.subagents = {
      async startActivation(spec) {
        started.resolve(spec)
        return { result: end.promise, async dispose() { disposals++; end.resolve({ stopReason: 'aborted' }) } }
      },
    }
    const pending = call('check', { target: 'observer' })
    const spec = await started.promise
    assert.equal(spec.delivery, 'caller')
    assert.equal((await call('status')).observerStatus, 'running')
    if (event === 'stop') await call('stop')
    else hooks[event]({ agent })
    assert.equal((await pending).action, 'skipped')
    assert.equal(disposals, 1)
    assert.equal(spec.signal.aborted, true)
    assert.deepEqual(notices, [])
  })
}

test('automatic invite delivers only final assessment, next turn hot-reads firstSeconds', async t => {
  const { call, hooks, agent, stream, status, userMsg, services, calls, notices, replies } = setup(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const config = await call('start', { initFile: true, minMessages: 0 })
  const user = userMsg('新回合')
  services.contextProvider = { async readContextView() { return { rows: [{ ref: 'root#p:p1', kind: 'user', text: '实际任务' }] } } }
  const reviewed = []
  services.subagents = {
    async startActivation(spec) {
      reviewed.push(spec)
      stream({ sessionId: spec.childId })
      const decision = reviewed.length === 1 ? { action: 'silent' } : { action: 'remind', note: '最终意见' }
      return { result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: JSON.stringify(decision) }] }), async dispose() {} }
    },
  }
  replies.push({ action: 'invite', note: '初步疑点', seconds: 15 }, { action: 'invite', note: '初步疑点', seconds: 15 })
  stream()
  t.mock.timers.tick(180_000)
  await waitFor(() => reviewed.length === 1)
  assert.match(reviewed[0].prompt[0].text, /初步疑点/)
  assert.equal(notices.length, 0)

  status('idle')
  await writeFile(config.path, '---\nfirstSeconds: 1\nminSeconds: 1\nminMessages: 0\n---\n本轮新规则')
  hooks['agent/inbox/inserted']({ agent, message: user })
  status('running')
  hooks['agent/inbox/claimed']({ agent, message: user })
  await realWait(25)
  t.mock.timers.tick(1000)
  await waitFor(() => notices.length === 1)
  assert.equal(calls.length, 2)
  assert.match(notices[0].content[0].text, /最终意见/)
  assert.doesNotMatch(notices[0].content[0].text, /初步疑点/)
})

test('in-flight invalidation, fenced/sanitized errors, and paged read-only contextProvider boundary', async t => {
  const remind = JSON.stringify({ action: 'remind', seconds: 15, note: '核对导出文件。' })

  // 1) In-flight invalidation matrix: inbox insert, new user turn, provider switch all drop late remind.
  const invalidationCases = [
    ['inbox inserted', ({ hooks, agent, userMsg }) => hooks['agent/inbox/inserted']({ agent, message: userMsg('新要求') })],
    ['new user message', ({ stream, userMsg }) => stream({ messages: [userMsg('复核原话'), userMsg('新要求')] })],
    ['provider switched', ({ stream }) => { stream({ provider: 'another' }); stream({ provider: 'neko' }) }],
  ]
  for (const [label, trigger] of invalidationCases) {
    const env = setup(t)
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const gate = Promise.withResolvers()
    env.replies.push(gate.promise)
    await env.call('start', { firstSeconds: 1, minMessages: 0, mode: 'sentinel-only' })
    env.stream()
    t.mock.timers.tick(1000)
    await waitFor(() => env.calls.length === 1)
    trigger(env)
    gate.resolve(remind)
    await realWait(20)
    assert.equal(env.notices.length, 0, label)
    t.mock.timers.reset()
  }

  // 2) Fenced JSON accepted; invalid JSON & provider error sanitized (no secret body leak) with 120s retry backoff.
  {
    const env = setup(t, { strictLogger: false })
    t.mock.timers.enable({ apis: ['setTimeout'] })
    env.replies.push(
      ' \n```json\n' + remind + '\n```\n ',
      '无法解析的合成模型正文',
      { kind: 'error', failure: { code: 'RATE_LIMIT', status: 429, message: '合成私有响应' } },
      { action: 'silent' },
    )
    await env.call('start', { firstSeconds: 1, minSeconds: 1, cooldownSeconds: 0, minMessages: 0, mode: 'sentinel-only' })
    env.stream()
    t.mock.timers.tick(1000)
    await waitFor(() => env.notices.length === 1)

    // Invalid JSON -> sanitized warning
    const invalidRes = await env.call('check', { target: 'sentinel' })
    assert.equal(invalidRes.action, 'error')
    assert.match(env.warnings[0], /invalid JSON/)
    assert.doesNotMatch(env.warnings[0], /合成模型正文/)

    // Provider error -> sanitized RATE_LIMIT 429 warning + 120s backoff
    const errRes = await env.call('check', { target: 'sentinel' })
    assert.equal(errRes.action, 'error')
    assert.match(env.warnings[1], /RATE_LIMIT.*429/)
    assert.doesNotMatch(env.warnings[1], /合成私有响应/)

    t.mock.timers.tick(179_999)
    await realWait(15)
    assert.equal(env.calls.length, 3)
    t.mock.timers.tick(1)
    await waitFor(() => env.calls.length === 4)
    t.mock.timers.reset()
  }

  // 3) Paged readContextView joins truncated chunks, filters inactive/omitted/foreign rows, never calls getStore when hasWorkspace=false.
  {
    const env = setup(t)
    const pages = []
    const row = { ref: 'root#p:p1', active: true, kind: 'user', text: '本轮原话' }
    env.services.contextProvider = {
      hasWorkspace: () => false,
      getStore() { assert.fail('不能为观察创建工作区') },
      async readContextView(_cwd, options) {
        pages.push(options.cursor)
        if (!options.cursor) return { rows: [{ ...row, text: '开头' + '长'.repeat(99998), truncated: true }], nextCursor: 'next' }
        return {
          rows: [
            { ...row, offset: 100000, text: '结尾' },
            { ...row, ref: 'root#p:p2', text: '下一条' },
            { ...row, active: false },
            { ...row, omitted: true },
            { ...row, ref: 'outside#p:p3' },
          ],
        }
      },
    }
    env.replies.push({ action: 'silent' })
    await env.call('check', { target: 'sentinel' })
    assert.deepEqual(pages, [undefined, 'next'])
    const data = JSON.parse(env.calls[0].messages[0].content[0].text)
    assert.equal(data.可见原话总数, 2)
    assert.match(data.用户原话[0], /^开头.*截短.*结尾$/)
    assert.equal(data.用户原话[1], '下一条')
  }
})

test('requires both minSeconds and minMessages (counting steps, not parallel tool spam), backs off when stalled or right after awareness', async t => {
  const { call, hooks, agent, stream, step, userMsg, calls, notices, replies } = setup(t)
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100000 })

  const inbox = agent.inbox = { nextStep: [], nextTurn: [] }
  const rawInject = agent.inject
  agent.inject = msg => {
    inbox.nextStep.push(msg)
    rawInject(msg)
  }

  const assistantMsg = (id, text) => ({ id, role: 'assistant', content: [{ type: 'text', text }] })
  const toolMsg = (id, name = 'read') => ({ id, role: 'tool', source: { name }, isError: false, content: [{ type: 'text', text: 'ok' }] })

  await call('start', { firstSeconds: 10, minSeconds: 10, maxSeconds: 120, cooldownSeconds: 0, minMessages: 3, everySteps: 2, mode: 'sentinel-only' })
  replies.push(
    { action: 'remind', note: '第一次提醒', seconds: 10 },
    { action: 'remind', note: '第二次提醒', seconds: 10 },
    { action: 'remind', note: '第三次提醒', seconds: 10 },
  )

  // 1 user + 1 assistant + 4 parallel tool results = only 2 progress steps (< minMessages=3): defers with zero LLM calls!
  const msgs = [userMsg('任务'), assistantMsg('a1', '开始'), toolMsg('t1a'), toolMsg('t1b'), toolMsg('t1c'), toolMsg('t1d')]
  stream({ messages: [...msgs] })
  t.mock.timers.tick(10_000)
  await realWait(20)
  assert.equal(calls.length, 0)

  // Another assistant step arrives (3 progress steps >= 3) while time gate elapsed -> wakes deferred check and sends reminder #1.
  msgs.push(assistantMsg('a2', '继续'))
  stream({ messages: [...msgs] })
  await waitFor(() => notices.length === 1)
  assert.equal(calls.length, 1)
  assert.equal(inbox.nextStep.length, 1)

  // Main session stalls with unconsumed awareness in inbox: even after long ticks, no LLM calls and no stacked reminders.
  t.mock.timers.tick(10_000)
  await realWait(20)
  t.mock.timers.tick(20_000)
  await realWait(20)
  t.mock.timers.tick(40_000)
  await realWait(20)
  assert.equal(calls.length, 1)
  assert.equal(notices.length, 1)

  // Main session consumes awareness into conversation, then emits only 1 assistant + 4 parallel tools (= 1 step < 3): still backed off.
  const consumed = inbox.nextStep.shift()
  hooks['agent/inbox/claimed']({ agent, message: consumed })
  msgs.push(consumed, assistantMsg('a3', '收到'), toolMsg('t2a'), toolMsg('t2b'), toolMsg('t2c'), toolMsg('t2d'))
  stream({ messages: [...msgs] })
  t.mock.timers.tick(80_000)
  await realWait(20)
  assert.equal(calls.length, 1)
  assert.equal(notices.length, 1)

  // Manual check still works on demand even while automatic checks are backed off.
  const manual = await call('check', { target: 'sentinel' })
  assert.equal(manual.action, 'remind')
  assert.match(manual.advice, /第二次提醒/)
  assert.equal(notices.length, 1)

  // 3 more assistant steps + everySteps=2 satisfied, but minSeconds (10s) hasn't elapsed since last check!
  // Both minSeconds and minMessages must pass before automatic trigger fires.
  msgs.push(assistantMsg('a4', '推进'), toolMsg('t3'), assistantMsg('a5', '核对'), toolMsg('t4'), assistantMsg('a6', '收尾'))
  stream({ messages: [...msgs] })
  step()
  step()
  await realWait(20)
  assert.equal(calls.length, 2)

  // Once minSeconds (10s) elapses, automatic check triggers cleanly.
  t.mock.timers.tick(10_000)
  await waitFor(() => notices.length === 2)
  assert.equal(calls.length, 3)
})
