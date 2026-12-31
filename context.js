import { readWorkspace } from './config.js'
import { ObservationFailure } from './judge.js'

function clip(text, n) {
  const gap = '…[截短]…'
  if (text.length <= n) return text
  if (n <= gap.length + 1) return text.slice(-n)
  const tail = Math.floor((n - gap.length) / 2)
  return text.slice(0, n - gap.length - tail) + gap + text.slice(-tail)
}

function fit(lines, budget) {
  if (lines.reduce((n, s) => n + s.length, 0) <= budget) return lines
  const limit = Math.max(1, Math.floor(budget / 80))
  if (limit < 3) return [clip(lines.at(-1), budget)]
  const selected = lines.length > limit ? [lines[0], '…[省略中间若干条]…', ...lines.slice(2 - limit)] : lines
  let rest = budget
  const result = []
  for (let i = selected.length - 1; i >= 0; i--) {
    result[i] = clip(selected[i], Math.floor(rest / (i + 1)))
    rest -= result[i].length
  }
  return result
}
export const isHuman = m => m?.role === 'user' && m.source?.kind === 'user'
export const isAwareness = m => m?.role === 'user' && m.source?.kind === 'dsh-awareness'
export const isMainMessage = m => isHuman(m) || m?.role === 'assistant' || m?.role === 'tool'
// Progress counts model/user turns rather than individual parallel tool results.
export const isProgressMessage = m => isHuman(m) || m?.role === 'assistant'
export const hasPendingAwareness = agent =>
  !!(agent?.inbox?.nextStep?.some(isAwareness) || agent?.inbox?.nextTurn?.some(isAwareness))
export const conversation = messages => messages.filter(isMainMessage)
export const progressMessages = messages => messages.filter(isProgressMessage)
const observationText = m => (Array.isArray(m.content) ? m.content : []).map(b => {
  if (b.type === 'text') return b.text
  if (b.type === 'tool-call') return `[${b.name}: ${typeof b.input?.description === 'string' ? clip(b.input.description, 180) : ''}]`
  return ''
}).filter(Boolean).join('\n')

const sameMessage = (a, b) => a === b || (a.id && b.id ? a.id === b.id && a.role === b.role :
  a.role === b.role && a.source?.kind === b.source?.kind &&
  (a.role === 'tool' ? a.isError === b.isError : observationText(a) === observationText(b)))

const messageKey = m => {
  if (m.id) return `id:${m.id}`
  const body = m.role === 'tool' ? `${m.source?.name ?? m.source?.toolName ?? ''}:${m.isError ? 1 : 0}` : observationText(m)
  return `${m.role}:${m.source?.kind ?? ''}:${body}`
}

export function advanceMessageCount(previous, next) {
  if (!Array.isArray(next) || !next.length) return 0
  if (!Array.isArray(previous) || !previous.length) return next.length
  if (previous.length <= next.length && previous.every((m, i) => sameMessage(m, next[i]))) {
    return next.length - previous.length
  }
  const seen = new Map()
  for (const m of previous) {
    const k = messageKey(m)
    seen.set(k, (seen.get(k) ?? 0) + 1)
  }
  let added = 0
  for (const m of next) {
    const k = messageKey(m)
    const remaining = seen.get(k) ?? 0
    if (remaining > 0) seen.set(k, remaining - 1)
    else added++
  }
  return added
}

export function messagesAfterAwareness(messages) {
  if (!Array.isArray(messages) || !messages.length) return null
  for (let i = messages.length - 1; i >= 0; i--) {
    if (isAwareness(messages[i])) {
      let count = 0
      for (let j = i + 1; j < messages.length; j++) {
        if (isProgressMessage(messages[j])) count++
      }
      return count
    }
  }
  return null
}

export function continuesConversation(previous, next) {
  return previous.length <= next.length && previous.every((m, i) => {
    const n = next[i]
    return m === n || (m.id === n.id && m.role === n.role &&
      (m.role === 'tool' ? m.isError === n.isError : observationText(m) === observationText(n)))
  }) && !next.slice(previous.length).some(isHuman)
}

export function workspace(ctx, agent) {
  const provider = ctx.get('contextProvider')
  return provider?.hasWorkspace?.(agent.session.id) ? provider.getStore?.(agent.session.id) : null
}

export function followingCursor(store, previous, next) {
  if (!previous || !next || previous.kind === 'empty') return true
  if (previous.kind === 'slice') return next.kind === 'slice' && previous.sliceId === next.sliceId
  if (next.kind !== 'placement') return false
  if (previous.placementId === next.placementId) return true
  return store.getCompiledActiveView(next).entries.some(entry => entry.placementId === previous.placementId)
}

// Read only this session's active path. A frozen row is still part of that path.
export async function readHistory(provider, { id, header }, store, fresh) {
  const options = { from: [id], kinds: ['user', 'summary'], allBranches: false, limit: 100, budget: 100000 }
  const original = [], summaries = []
  let cursor, partial
  do {
    const page = await provider.readContextView(header.cwd, { ...options, cursor })
    if (!fresh()) return
    if (cursor && page.nextCursor === cursor) return
    for (const row of page.rows) {
      if (row.omitted || row.subagent || !row.ref.startsWith(`${id}#`)) continue
      // Native log rows have no branch information. Don't mix them into a graph view.
      if (row.active === false || (store && row.active !== true)) continue
      // A single long body can span multiple pages. Join it before taking head/tail excerpts.
      if (row.offset && (row.ref !== partial?.ref || row.offset !== partial.text.length)) return
      const text = row.offset ? partial.text + row.text : row.text
      partial = row.truncated ? { ref: row.ref, text } : undefined
      if (partial) continue
      if (row.kind === 'summary') summaries.push(clip(text, 1200))
      if (row.kind === 'user') original.push(text || '[非文本]')
    }
    cursor = page.nextCursor
  } while (cursor)
  if (!partial) return { original, summaries }
}

export function snapshot(state, config, history, session) {
  const { original, summaries } = history ?? { original: [], summaries: [] }
  const recent = []
  // Older ContextOS versions project summaries as user messages. Only corroborate
  // text present in the request; never send extra messages from the native session.
  const known = !history && state.store && session.deriveMessages
    ? new Set(session.deriveMessages().filter(isHuman).map(observationText)) : null
  for (const m of state.conversation ?? []) {
    if (m.role === 'tool') {
      recent.push(['tool', m.source?.name ?? m.source?.toolName ?? 'tool', m.isError ? 'error' : 'returned'])
    } else if (isHuman(m)) {
      if (history) continue
      const text = observationText(m)
      if (known && m.id?.startsWith('ctx_') && !known.has(text)) summaries.push(clip(text, 1200))
      else {
        original.push(text || '[非文本]')
        recent.push(['user', original.length])
      }
    } else {
      const text = observationText(m)
      if (text) recent.push(['assistant', clip(text, 700)])
    }
  }
  if (!original.length && !summaries.length) return
  const lines = fit(original, config.maxUserChars)
  return { 用户原话: lines, 可见原话总数:original.length, 摘要或未核定来源_不是原话:fit(summaries, 6000), 近期动作_用户编号从1开始: config.recent ? recent.slice(-config.recent) : [], 主上下文百分比: state.percent ?? '未知', 上次建议: state.last ?? null }
}

export async function principleText(provider, cwd, source, budget) {
  if (source.text) return clip(source.text, budget)
  if (source.file) return readWorkspace(cwd, source.file, budget)
  const { ref } = source
  if (!provider?.readContextView || !/^[^#\s]+#[^#\s]+$/.test(ref)) throw new ObservationFailure('exact ContextOS ref required')
  const page = await provider.readContextView(cwd, { from: [ref], allBranches: false, budget, limit: 100 })
  // ContextOS expands a short session label and may return descendants for a group.
  const [name, position] = ref.split('#')
  const rows = page.rows.filter(row => {
    const [session, path] = row.ref.split('#')
    const matches = session === name || (/^[0-9a-f]{8}$/i.test(name) && session.replace(/^session-/, '').startsWith(name))
    return matches && (path === position || path?.startsWith(position + '/')) &&
      !row.omitted && row.active !== false
  })
  if (!rows.length) throw new ObservationFailure('reference missing, inactive or omitted')
  return clip(rows.map(r => r.text).join('\n'), budget) + (page.nextCursor ? '…[截短]' : '')
}

export async function collect(ctx, state, config, fresh, question) {
  const provider = ctx.get('contextProvider')
  const { agent, cwd } = state
  const historyCwd = agent.session.header?.cwd ?? cwd
  let history
  if (provider?.readContextView && historyCwd) {
    history = await readHistory(provider, { id: agent.session.id, header: { cwd: historyCwd } }, state.store, fresh)
    if (!history || !fresh()) return
  }
  const data = snapshot(state, config, history, agent.session)
  if (!data) return
  const sources = [...state.pins.values(), ...config.refs.map(ref => ({ ref }))]
  const budget = Math.min(8000, Math.floor(32000 / Math.max(1, sources.length)))
  const principles = []
  for (const source of sources) {
    if (!fresh()) return
    const text = await principleText(provider, historyCwd, source, budget)
    principles.push({ label: source.label ?? source.file ?? source.ref, text })
  }
  return { ...data, 本轮关注: state.focus, 主代理问题: question, 参考原则: principles }
}
