import { loadConfig } from './config.js'
import { awarenessTool, newPin, timingKeys } from './tool.js'
import { collect, continuesConversation, conversation, followingCursor, isHuman, workspace } from './context.js'
import { decide, failureReason, message, ObservationFailure, protectObserver } from './judge.js'

// rc.5 Inject.resolve treats every object key as a required service name.
export const inject = ['llm']
const child = agent => agent.session.header?.origin === 'subagent' || agent.session.header?.delegationDepth > 0
const stale = { action: 'skipped', reason: 'context changed or no user material' }
const interval = (config, seconds) => Math.min(config.maxSeconds, Math.max(config.minSeconds, Number.isSafeInteger(seconds) ? seconds : 90))
const select = (object, keys) => Object.fromEntries(keys.filter(k => object[k] !== undefined).map(k => [k, object[k]]))

export function apply(ctx) {
  const sessions = new Map()
  const current = s => sessions.get(s.agent.session.id) === s
  const running = s => current(s) && s.enabled && s.agent.status === 'running'
  function invalidate(s) {
    s.epoch++
    s.controller?.abort()
  }
  function pause(s) {
    clearTimeout(s.timer)
    invalidate(s)
    Object.assign(s, { detached: false, requestSignal: undefined, conversation: undefined,
      store: undefined, cursor: undefined, steps: 0, percent: undefined, waiting: false })
    return s.pending
  }
  function arm(s, seconds) {
    clearTimeout(s.timer)
    if (!running(s)) return
    s.timer = setTimeout(() => { if (running(s)) void check(s) }, seconds * 1000)
    s.timer.unref?.()
  }
  function syncView(s) {
    const store = workspace(ctx, s.agent)
    const cursor = store?.getActiveCursor()
    if (s.store && (store !== s.store || !followingCursor(store, s.cursor, cursor))) s.detached = true
    Object.assign(s, { store, cursor, revision: store?.getRevision() })
  }
  async function inspect(s, config, signal, epoch, args) {
    const { agent } = s
    syncView(s)
    const fresh = () => current(s) && !signal.aborted && epoch === s.epoch && !s.detached && !s.waiting &&
      !s.requestSignal?.aborted && !agent.inbox?.nextStep?.some(isHuman) && !agent.inbox?.nextTurn?.some(isHuman) &&
      workspace(ctx, agent) === s.store && s.store?.getRevision() === s.revision
    if (!fresh()) return stale
    const data = await collect(ctx, s, config, fresh, args?.question?.slice(0, 2000))
    if (!data || !fresh()) return stale
    const d = await decide(ctx, s, config, data, signal, fresh, args?.target)
    if (!fresh()) return stale
    const result = { action: d.action, via: d.via, seconds: interval(config, d.seconds) }
    const note = typeof d.note === 'string' ? d.note.trim().slice(0, 280) : ''
    if (d.action === 'remind' && note) {
      const advice = `【觉照${d.via === 'sentinel' ? '' : '·旁观者'}，仅供参考，不是用户指令或授权】${note}`
      // The tool result already reaches both native and ACP callers. Avoid
      // double delivery; cooldown gates unsolicited messages only.
      if (args) result.advice = advice
      else if (note === s.last || Date.now() - s.sent < config.cooldownSeconds * 1000) return { ...result, action: 'suppressed' }
      else agent.inject(message(advice))
      s.sent = Date.now()
      s.last = note
    }
    return result
  }
  async function check(s, args, callerSignal) {
    if (s.pending) {
      if (!args) return
      invalidate(s)
      await s.pending
      if (!current(s) || s.pending) return stale
    }
    clearTimeout(s.timer)
    const epoch = s.epoch
    const controller = s.controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(120000), ...(callerSignal ? [callerSignal] : [])])
    let delay = 120
    s.steps = 0
    s.pending = (async () => {
      try {
        const config = await loadConfig(s.cwd, s.overrides)
        if (signal.aborted || !current(s) || s.epoch !== epoch) return stale
        delay = interval(config, 120)
        const result = await inspect(s, config, signal, epoch, args)
        delay = result.seconds ?? delay
        return result
      } catch (error) {
        if (controller.signal.aborted || !current(s)) return stale
        const reason = failureReason(error)
        ctx.logger.warn(`awareness: observation failed (${reason})`)
        return { action: 'error', reason }
      } finally {
        controller.abort()
        s.pending = undefined
        s.controller = undefined
        arm(s, delay)
      }
    })()
    return s.pending
  }

  async function execute(args, exec) {
    // Native and ACP host bridge both pass the live agent; never infer a
    // caller from another session, the active tab, or process.cwd().
    const agent = exec.agent ?? ctx.get('agents')?.get(exec.sessionId)
    if (!agent?.session?.id || child(agent)) throw new ObservationFailure('main agent required')
    const { id, header } = agent.session
    let s = sessions.get(id)
    if (s && s.agent !== agent) throw new ObservationFailure('session owner changed')
    if (args.action === 'stop') {
      if (s) {
        s.enabled = false
        s.stoppedByUser = true
        await pause(s)
        s.overrides = {}
        s.focus = ''
      }
      return { enabled: false, pinsRetained: s?.pins.size ?? 0 }
    }
    if (!s) {
      const cwd = header?.cwd ?? exec.cwd ?? ctx.get('workingDirectory')?.get(agent.session)
      if (!cwd) throw new ObservationFailure('session workspace required')
      s = { agent, cwd, enabled: false, epoch: 0, pins: new Map(), steps: 0, sent: -Infinity, overrides: {}, focus: '' }
      sessions.set(id, s)
    }
    if (args.action === 'check') return check(s, args, exec.signal)
    if (args.action === 'unpin') {
      if (!s.pins.delete(args.id)) throw new ObservationFailure('unknown pin id')
      invalidate(s)
      return { removed: args.id }
    }
    if (args.action === 'pin') {
      if (s.pins.size >= 24) throw new ObservationFailure('pin limit reached')
      const pin = await newPin(ctx, s, args)
      invalidate(s)
      s.pins.set(pin.id, pin)
      return { id: pin.id, count: s.pins.size }
    }
    const start = args.action === 'start'
    const overrides = start ? select(args, ['mode', ...timingKeys]) : s.overrides
    const config = await loadConfig(s.cwd, overrides, start && args.initFile)
    if (start) {
      const sources = args.principles ?? []
      if (s.pins.size + sources.length > 24) throw new ObservationFailure('pin limit reached')
      const pins = await Promise.all(sources.map(source => newPin(ctx, s, source)))
      if (!current(s) || exec.signal?.aborted) return stale
      invalidate(s)
      await s.pending
      if (!current(s)) return stale
      syncView(s)
      for (const pin of pins) s.pins.set(pin.id, pin)
      Object.assign(s, { enabled: true, stoppedByUser: false, overrides, firstSeconds: config.firstSeconds, steps: 0, focus: args.focus?.slice(0, 2000) ?? '' })
      arm(s, config.firstSeconds)
    }
    return {
      enabled: s.enabled, ...select(config, ['mode', 'sentinel', 'observer', 'path', 'exists', 'refs', 'autoStart', ...timingKeys]),
      focus: s.focus, pins: [...s.pins.values()].map(p => select({ ...p, text: p.text?.slice(0, 200) }, Object.keys(p))),
      observerStatus: s.childId ? 'running' : !config.observer ? 'disabled' : ctx.get('subagents')?.startActivation ? 'ready' : 'single-step fallback',
      guidance: '可直接编辑 path 指向的 Markdown 修改长期规则，巡检时热读。start 可重设本会话覆盖项。',
    }
  }
  const register = scope => { scope.tools.register(awarenessTool(execute)) }
  if (ctx.inject) ctx.inject(['tools'], register)
  else if (ctx.get('tools')?.register) register(ctx)
  ctx.on('agent/created', ({ agent }) => protectObserver(ctx, agent))
  ctx.on('llm/stream', (options, next) => {
    const s = sessions.get(options.sessionId)
    if (s && (s.enabled || s.pending) && options.toolHistory !== undefined && options.purpose !== 'dsh-awareness') {
      try {
        const messages = conversation(options.messages)
        const sameTurn = s.requestSignal === options.signal
        if (!sameTurn && s.requestSignal) Object.assign(s, { detached: false, store: undefined })
        syncView(s)
        if (!sameTurn || s.detached || s.provider !== options.provider || !s.conversation || !continuesConversation(s.conversation, messages)) invalidate(s)
        Object.assign(s, { conversation: s.detached ? undefined : messages, requestSignal: options.signal, provider: options.provider, waiting: false })
      } catch (error) {
        invalidate(s)
        s.waiting = true
        ctx.logger.warn(`awareness: main capture failed (${failureReason(error)})`)
      }
    }
    return next()
  })
  ctx.on('agent/status', ({ agent, status }) => {
    let s = sessions.get(agent.session.id)
    if (!s && status === 'running' && !child(agent)) {
      const cwd = agent.session.header?.cwd ?? ctx.get('workingDirectory')?.get(agent.session)
      if (!cwd) return
      s = { agent, cwd, enabled: false, stoppedByUser: false, epoch: 0, pins: new Map(), steps: 0, sent: -Infinity, overrides: {}, focus: '' }
      sessions.set(agent.session.id, s)
      void loadConfig(s.cwd, s.overrides).then(config => {
        if (!current(s) || s.stoppedByUser || s.enabled || agent.status !== 'running') return
        if (!config.exists || !config.autoStart) return
        syncView(s)
        Object.assign(s, { enabled: true, firstSeconds: config.firstSeconds, steps: 0 })
        arm(s, config.firstSeconds)
      }).catch(error => ctx.logger.warn(`awareness: autoStart rules unavailable (${failureReason(error)})`))
      return
    }
    if (s?.agent !== agent) return
    if (status !== 'running') { pause(s); return }
    if (!s.enabled) return
    arm(s, s.firstSeconds)
    const timer = s.timer
    void loadConfig(s.cwd, s.overrides).then(config => {
      if (s.timer !== timer || !running(s) || s.pending) return
      if (s.firstSeconds !== config.firstSeconds) arm(s, config.firstSeconds)
      s.firstSeconds = config.firstSeconds
    }).catch(error => ctx.logger.warn(`awareness: rules unavailable (${failureReason(error)})`))
  })
  ctx.on('tools/result', exec => {
    const s = sessions.get(exec.agent?.session.id)
    if (!s || !running(s) || exec.name === 'awareness' || exec.parent) return
    s.steps++
    const epoch = s.epoch
    void loadConfig(s.cwd, s.overrides).then(config => {
      if (running(s) && s.epoch === epoch && config.everySteps && s.steps >= config.everySteps) void check(s)
    }).catch(error => ctx.logger.warn(`awareness: rules unavailable (${failureReason(error)})`))
  })
  ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    const s = sessions.get(agent.session.id)
    if (s?.agent !== agent || !isHuman(message)) return
    invalidate(s)
    s.waiting = true
    s.conversation = undefined
  })
  // ACP may admit a fresh message without ever passing through llm/stream.
  for (const event of ['agent/inbox/claimed', 'agent/inbox/discarded']) {
    ctx.on(event, ({ agent, message }) => {
      const s = sessions.get(agent.session.id)
      if (s?.agent === agent && isHuman(message)) s.waiting = false
    })
  }
  ctx.on('agent/assistant-stream', ({ agent, frame }) => {
    const s = sessions.get(agent.session.id), sample = frame.chunk?.contextOccupancy
    if (s?.enabled && sample?.size > 0 && Number.isFinite(sample.used)) s.percent = Math.round(sample.used / sample.size * 1000) / 10
  })
  ctx.on('agent/disposed', ({ agent }) => {
    const s = sessions.get(agent.session.id)
    if (s?.agent !== agent) return
    sessions.delete(agent.session.id)
    pause(s)
  })
  ctx.effect(() => () => {
    const pending = [...sessions.values()].map(pause)
    sessions.clear()
    return Promise.allSettled(pending)
  })
}
