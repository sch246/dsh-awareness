import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { link, lstat, mkdir, open, readFile, realpath, stat, unlink } from 'node:fs/promises'
import { isAbsolute, join, resolve, sep } from 'node:path'
import { hostRequire } from './host.js'

// The host ships the `yaml` package (through @deepseek-ai/dsh-settings).
// hostRequire() resolves it against the running CLI, not this plugin directory.
const yaml = hostRequire('yaml')

const CONFIG_REL = '.dsh/awareness.md'
const CONFIG_DIR = '.dsh'
const CONFIG_BASENAME = 'awareness.md'
const TEMPLATE_URL = new URL('./awareness.default.md', import.meta.url)

const DEFAULT_READ_CHARS = 64 * 1024
const MAX_READ_CHARS = 1_000_000
const CONFIG_MAX_CHARS = 256 * 1024
const PROMPT_FILE_MAX_CHARS = 100_000
const READ_BYTE_HEADROOM = 4 // UTF-8 encodes one scalar in at most 4 bytes.

const ELLIPSIS = '…[截短]…'
const DEFAULTS = Object.freeze({
  provider: 'agy-cli',
  model: 'gemini-helium',
  reasoningEffort: 'low',
  autoStart: false,
  firstSeconds: 180,
  minSeconds: 180,
  maxSeconds: 600,
  cooldownSeconds: 300,
  minMessages: 6,
  everySteps: 0,
  recent: 40,
  maxUserChars: 48_000,
})

const LIMITS = Object.freeze({
  firstSeconds: [1, 86_400],
  minSeconds: [1, 86_400],
  maxSeconds: [1, 86_400],
  cooldownSeconds: [0, 86_400],
  minMessages: [0, 200],
  everySteps: [0, 1_000],
  recent: [0, 200],
  maxUserChars: [1, 1_000_000],
})

const CONFIG_KEYS = Object.freeze([
  'model',
  'provider',
  'reasoningEffort',
  'sentinel',
  'observer',
  'mode',
  'observerPrompt',
  'refs',
  'autoStart',
  'firstSeconds',
  'minSeconds',
  'maxSeconds',
  'cooldownSeconds',
  'minMessages',
  'everySteps',
  'recent',
  'maxUserChars',
])

const MAX_REFS = 24
const MAX_REF_CHARS = 4_096

// Fixed, path-free failures. Safe to log or show; never derive from fs/YAML error text.
const FAILURES = Object.freeze({
  root: ['awareness-workspace-root', 'workspace root is not available', '工作区不可用'],
  path: ['awareness-workspace-path', 'workspace path is not allowed', '路径超出工作区或不可用'],
  type: ['awareness-workspace-type', 'workspace target is not a regular file', '只支持读取普通文件'],
  missing: ['awareness-workspace-missing', 'workspace file is missing', '文件不存在'],
  read: ['awareness-workspace-read', 'workspace file could not be read', '读取失败'],
  budget: ['awareness-workspace-budget', 'invalid read budget', '读取预算无效'],
  tooLarge: ['awareness-workspace-too-large', 'workspace file exceeds the budget', '文件过大'],
  parse: ['awareness-config-parse', 'awareness config could not be parsed', '配置无法解析'],
  value: ['awareness-config-value', 'invalid awareness configuration', '配置值无效'],
  observerPrompt: ['awareness-config-observer-prompt', 'observer prompt file could not be read', '观察者提示词文件不可读'],
  write: ['awareness-config-write', 'awareness config could not be initialized', '无法创建工作区配置'],
  template: ['awareness-config-template', 'plugin template is unavailable', '模板不可用'],
  overrides: ['awareness-config-overrides', 'invalid session overrides', '会话覆盖配置无效'],
})

function failure(kind, details) {
  const [code, message, publicMessage] = FAILURES[kind]
  const error = new Error(message)
  error.name = 'AwarenessConfigError'
  error.code = code
  error.publicMessage = publicMessage
  if (details) Object.assign(error, details)
  return error
}

function valueError(field) {
  return failure('value', field ? { field } : undefined)
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key)
}

function isInside(root, candidate) {
  return candidate === root || candidate.startsWith(root + sep)
}

function mapFsError(error, kind) {
  if (error?.name === 'AwarenessConfigError') return error
  if (error?.code === 'ENOENT') return failure('missing')
  if (error?.code === 'ENOTDIR' || error?.code === 'EISDIR') return failure('type')
  if (error?.code === 'ELOOP' || error?.code === 'ENAMETOOLONG') return failure('path')
  return failure(kind ?? 'read')
}

async function roots(cwd) {
  if (typeof cwd !== 'string' || cwd.trim() === '' || cwd.includes('\0')) throw failure('root')
  const lexical = resolve(cwd)
  let real
  let info
  try {
    real = await realpath(lexical)
    info = await stat(real)
  } catch (error) {
    throw failure('root')
  }
  if (!info.isDirectory()) throw failure('root')
  return { lexical, real }
}

// Opens a workspace-relative regular file without following a path escape.
// Returns a handle already checked with fstat(); callers must close it.
async function openWorkspaceFile(root, relativeFile) {
  if (typeof relativeFile !== 'string' || relativeFile === '' || relativeFile.includes('\0') ||
      isAbsolute(relativeFile)) throw failure('path')

  const lexical = resolve(root, relativeFile)
  if (!isInside(root, lexical) || lexical === root) throw failure('path')

  let target
  try {
    target = await realpath(lexical)
  } catch (error) {
    throw mapFsError(error, 'read')
  }
  if (!isInside(root, target) || target === root) throw failure('path')

  let info
  try {
    info = await stat(target)
  } catch (error) {
    throw mapFsError(error, 'read')
  }
  if (!info.isFile()) throw failure('type')

  let handle
  try {
    const flags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0)
    handle = await open(target, flags)
  } catch (error) {
    throw mapFsError(error, 'read')
  }
  try {
    const opened = await handle.stat()
    if (!opened.isFile()) throw failure('type')
    if (opened.dev !== info.dev || opened.ino !== info.ino) throw failure('path')
    if (process.platform === 'linux' && !isInside(root, await realpath(`/proc/self/fd/${handle.fd}`))) throw failure('path')
    return { handle, size: opened.size }
  } catch (error) {
    await handle.close().catch(() => {})
    throw mapFsError(error, 'read')
  }
}

async function readRange(handle, position, length) {
  if (length <= 0) return ''
  const buffer = Buffer.allocUnsafe(length)
  let offset = 0
  while (offset < length) {
    let chunk
    try {
      chunk = await handle.read(buffer, offset, length - offset, position + offset)
    } catch {
      throw failure('read')
    }
    if (chunk.bytesRead === 0) break
    offset += chunk.bytesRead
  }
  return buffer.subarray(0, offset).toString('utf8')
}

function clipText(text, maxChars) {
  if (text.length <= maxChars) return text
  if (maxChars <= 0) return ''
  const room = maxChars - ELLIPSIS.length
  if (room <= 0) return text.slice(0, maxChars)
  const head = Math.ceil(room / 2)
  const tail = room - head
  return text.slice(0, head) + ELLIPSIS + (tail > 0 ? text.slice(-tail) : '')
}

// Reads at most four bytes per requested character plus a small headroom. This
// bounds memory for huge files even when the caller asks for the whole file.
// When a file is larger than the budget, a bounded head and tail are read so
// clipText can keep both ends instead of reading the entire file.
async function readBounded(handle, size, maxChars, rejectOverBudget) {
  const hardByteLimit = maxChars * READ_BYTE_HEADROOM + READ_BYTE_HEADROOM
  if (rejectOverBudget) {
    if (size > hardByteLimit) throw failure('tooLarge')
    const text = await readRange(handle, 0, size)
    if (text.length > maxChars) throw failure('tooLarge')
    return clipText(text, maxChars)
  }
  if (size <= hardByteLimit) return clipText(await readRange(handle, 0, size), maxChars)

  // At most four bytes encode one character; enough bytes for half the budget
  // from each end guarantee the clip has both ends available.
  const edgeBytes = maxChars * 2 + READ_BYTE_HEADROOM
  const head = await readRange(handle, 0, Math.min(size, edgeBytes))
  const tail = await readRange(handle, Math.max(0, size - edgeBytes), Math.min(size, edgeBytes))
  return clipText(`${head}\n${tail}`, maxChars)
}

function budget(maxChars) {
  if (maxChars === undefined || maxChars === null) return DEFAULT_READ_CHARS
  if (typeof maxChars !== 'number' || !Number.isSafeInteger(maxChars) || maxChars < 0) throw failure('budget')
  return Math.min(maxChars, MAX_READ_CHARS)
}

async function readConfigText(root) {
  const { handle, size } = await openWorkspaceFile(root, CONFIG_REL)
  try {
    return await readBounded(handle, size, CONFIG_MAX_CHARS, true)
  } finally {
    await handle.close().catch(() => {})
  }
}

async function templateText() {
  try {
    return await readFile(TEMPLATE_URL, 'utf8')
  } catch {
    throw failure('template')
  }
}

async function ensureConfigDirectory(root) {
  const candidate = resolve(root, CONFIG_DIR)
  if (!isInside(root, candidate) || candidate === root) throw failure('path')

  let info
  try {
    info = await lstat(candidate)
  } catch (error) {
    if (error?.code !== 'ENOENT') throw mapFsError(error, 'write')
    try {
      await mkdir(candidate, { mode: 0o755 })
    } catch (mkdirError) {
      if (mkdirError?.code !== 'EEXIST') throw failure('write')
    }
  }

  let directory
  let directoryInfo
  try {
    directory = await realpath(candidate)
    directoryInfo = await stat(directory)
  } catch (error) {
    throw mapFsError(error, 'write')
  }
  if (!isInside(root, directory) || directory === root) throw failure('path')
  if (!directoryInfo.isDirectory()) throw failure('type')
  return directory
}

// Create the first file atomically: a sibling temp file is fully written, then
// hard-linked into place. link() fails with EEXIST instead of replacing an
// existing file, and other readers never observe a half-written config.
async function initializeConfig(root, template) {
  const directory = await ensureConfigDirectory(root)
  const target = join(directory, CONFIG_BASENAME)
  const temporary = join(directory, `.${CONFIG_BASENAME}.${process.pid}.${randomUUID()}.tmp`)
  let handle
  try {
    handle = await open(temporary, 'wx', 0o644)
    await handle.writeFile(template, 'utf8')
    await handle.close()
    handle = undefined
    await link(temporary, target)
    return template
  } catch (error) {
    if (error?.code === 'EEXIST') return readConfigText(root)
    if (error?.name === 'AwarenessConfigError') throw error
    throw failure('write')
  } finally {
    if (handle) await handle.close().catch(() => {})
    await unlink(temporary).catch(() => {})
  }
}

function yamlParseFailure(error, lineOffset = 0) {
  const pos = error?.linePos?.[0]
  const rawLine = pos?.line
  const rawCol = pos?.col
  if (typeof rawLine !== 'number' || !Number.isSafeInteger(rawLine) || rawLine < 1) {
    return failure('parse')
  }
  const line = rawLine + lineOffset
  const hasCol = typeof rawCol === 'number' && Number.isSafeInteger(rawCol) && rawCol >= 1
  const details = hasCol ? { line, col: rawCol } : { line }
  const err = failure('parse', details)
  err.message = hasCol
    ? `${err.message} (line ${line}, col ${rawCol})`
    : `${err.message} (line ${line})`
  err.publicMessage = hasCol
    ? `${err.publicMessage}（第 ${line} 行，第 ${rawCol} 列）`
    : `${err.publicMessage}（第 ${line} 行）`
  return err
}

function splitFrontmatter(text) {
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  const lines = source.split(/\r?\n/)
  if (!/^---[ \t]*$/.test(lines[0] ?? '')) return { yamlText: null, body: source, lineOffset: 0 }
  let end = -1
  for (let index = 1; index < lines.length; index++) {
    if (/^(?:---|\.\.\.)[ \t]*$/.test(lines[index])) {
      end = index
      break
    }
  }
  if (end === -1) throw failure('parse')
  return {
    yamlText: lines.slice(1, end).join('\n'),
    body: lines.slice(end + 1).join('\n'),
    lineOffset: 1,
  }
}

function parseYaml(text, lineOffset = 0) {
  if (text.trim() === '') return {}
  let parsed
  try {
    parsed = yaml.parse(text, { logLevel: 'error', maxAliasCount: 20 })
  } catch (error) {
    throw yamlParseFailure(error, lineOffset)
  }
  if (parsed === null || parsed === undefined) return {}
  if (!isRecord(parsed)) throw failure('parse')
  return parsed
}

function headingRole(line) {
  const match = /^##[ \t]+(.+?)[ \t]*$/.exec(line)
  if (!match) return null
  const title = match[1].replace(/[ \t]*[:：][ \t]*$/, '').trim()
  if (title === '提醒者') return 'sentinel'
  if (title === '观察者') return 'observer'
  const lower = title.toLowerCase()
  if (lower === 'sentinel') return 'sentinel'
  if (lower === 'observer') return 'observer'
  return null
}

// Sections are split on role headings only, and headings inside fenced code are
// left as content. Text before the first role heading is shared by both roles.
function splitSections(body) {
  const buckets = { shared: [], sentinel: [], observer: [] }
  let current = 'shared'
  let fence = null
  for (const line of body.split('\n')) {
    const marker = /^[ \t]*(`{3,}|~{3,})/.exec(line)
    if (marker) {
      const char = marker[1][0]
      if (!fence) fence = { char, length: marker[1].length }
      else if (char === fence.char && marker[1].length >= fence.length) fence = null
    }
    if (!fence) {
      const role = headingRole(line)
      if (role) {
        current = role
        continue
      }
    }
    buckets[current].push(line)
  }
  return {
    shared: buckets.shared.join('\n').trim(),
    sentinel: buckets.sentinel.join('\n').trim(),
    observer: buckets.observer.join('\n').trim(),
  }
}

function joinPrompt(...parts) {
  return parts.map(part => part.trim()).filter(Boolean).join('\n\n')
}

function cleanString(value, field) {
  if (typeof value !== 'string') throw valueError(field)
  const text = value.trim()
  if (!text || text.includes('\0')) throw valueError(field)
  return text
}

function optionalString(value, field) {
  if (value === undefined || value === null) return undefined
  return cleanString(value, field)
}

// Parses "provider/model" or a bare model name. Nested slashes belong to the
// model id (e.g. openrouter/anthropic/claude-sonnet).
function parseModelText(value, field) {
  const text = cleanString(value, field)
  if (/\s/.test(text)) throw valueError(field)
  const slash = text.indexOf('/')
  if (slash === -1) return { model: text }
  if (slash === 0 || slash === text.length - 1) throw valueError(field)
  return { provider: text.slice(0, slash), model: text.slice(slash + 1) }
}

function resolveBase(raw) {
  const topProvider = optionalString(raw.provider, 'provider')
  const topEffort = optionalString(raw.reasoningEffort, 'reasoningEffort')
  let provider = topProvider ?? DEFAULTS.provider
  let model = DEFAULTS.model
  let effort = topEffort ?? DEFAULTS.reasoningEffort

  if (raw.model !== undefined && raw.model !== null) {
    if (typeof raw.model === 'string') {
      if (topProvider !== undefined) {
        model = cleanString(raw.model, 'model')
      } else {
        const spec = parseModelText(raw.model, 'model')
        provider = spec.provider ?? provider
        model = spec.model
      }
    } else if (isRecord(raw.model)) {
      const objectProvider = optionalString(raw.model.provider, 'model.provider')
      const objectEffort = optionalString(raw.model.reasoningEffort, 'model.reasoningEffort')
      if (objectProvider !== undefined) provider = objectProvider
      if (raw.model.model !== undefined && raw.model.model !== null) {
        if (typeof raw.model.model !== 'string') throw valueError('model.model')
        if (objectProvider !== undefined || topProvider !== undefined) {
          model = cleanString(raw.model.model, 'model.model')
        } else {
          const spec = parseModelText(raw.model.model, 'model.model')
          provider = spec.provider ?? provider
          model = spec.model
        }
      }
      if (objectEffort !== undefined) effort = objectEffort
    } else {
      throw valueError('model')
    }
  }
  if (topEffort !== undefined) effort = topEffort
  return { provider, model, reasoningEffort: effort }
}

function resolveRole(value, base, field) {
  if (value === undefined || value === null) return { ...base }
  if (typeof value === 'string') {
    const spec = parseModelText(value, field)
    return {
      provider: spec.provider ?? base.provider,
      model: spec.model,
      reasoningEffort: base.reasoningEffort,
    }
  }
  if (!isRecord(value)) throw valueError(field)

  const provider = optionalString(value.provider, `${field}.provider`)
  const effort = optionalString(value.reasoningEffort, `${field}.reasoningEffort`)
  let resolvedProvider = provider ?? base.provider
  let model = base.model
  if (value.model !== undefined && value.model !== null) {
    if (typeof value.model !== 'string') throw valueError(`${field}.model`)
    if (provider !== undefined) {
      model = cleanString(value.model, `${field}.model`)
    } else {
      const spec = parseModelText(value.model, `${field}.model`)
      resolvedProvider = spec.provider ?? resolvedProvider
      model = spec.model
    }
  }
  return {
    provider: resolvedProvider,
    model,
    reasoningEffort: effort ?? base.reasoningEffort,
  }
}

function disabledRole(value) {
  if (value === false) return true
  return typeof value === 'string' && value.trim().toLowerCase() === 'none'
}

function resolveMode(value) {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw valueError('mode')
  const mode = value.trim().toLowerCase()
  if (mode !== 'dual' && mode !== 'sentinel-only') throw valueError('mode')
  return mode
}

function booleanField(value, field, fallback) {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'boolean') throw valueError(field)
  return value
}

function integerField(value, field, fallback) {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw valueError(field)
  const [min, max] = LIMITS[field]
  if (value < min || value > max) throw valueError(field)
  return value
}

function resolveRefs(value) {
  if (value === undefined || value === null) return []
  let list
  if (typeof value === 'string') list = [value]
  else if (Array.isArray(value)) list = value
  else throw valueError('refs')
  if (list.length > MAX_REFS) throw valueError('refs')

  const refs = []
  for (const entry of list) {
    if (typeof entry !== 'string') throw valueError('refs')
    const text = entry.trim()
    if (!text) continue
    if (text.length > MAX_REF_CHARS || text.includes('\0')) throw valueError('refs')
    refs.push(text)
  }
  return refs
}

function resolveObserverPromptPath(value) {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw valueError('observerPrompt')
  const path = value.trim()
  if (!path || path.length > 4_096 || path.includes('\0')) throw valueError('observerPrompt')
  return path
}

function pickConfig(value) {
  const picked = {}
  for (const key of CONFIG_KEYS) {
    if (hasOwn(value, key) && value[key] !== undefined && value[key] !== null) picked[key] = value[key]
  }
  return picked
}

export async function loadConfig(cwd, overrides = {}, initFile = false) {
  if (overrides === null || overrides === undefined) overrides = {}
  if (!isRecord(overrides)) throw failure('overrides')

  const { lexical, real } = await roots(cwd)
  const path = join(lexical, CONFIG_REL)

  let exists = true
  let text
  try {
    text = await readConfigText(real)
  } catch (error) {
    if (error?.code !== FAILURES.missing[0]) throw error
    if (!initFile) {
      exists = false
      text = await templateText()
    } else {
      text = await initializeConfig(real, await templateText())
    }
  }

  const { yamlText, body, lineOffset } = splitFrontmatter(text)
  const fileConfig = pickConfig(parseYaml(yamlText ?? '', lineOffset))
  const overrideConfig = pickConfig(overrides)
  const raw = { ...fileConfig, ...overrideConfig }

  const base = resolveBase(raw)
  if (disabledRole(raw.sentinel)) throw valueError('sentinel')
  const sentinel = resolveRole(raw.sentinel, base, 'sentinel')

  const observerDisabled = disabledRole(raw.observer)
  const requestedMode = resolveMode(raw.mode)
  // observer: none is an explicit hard disable and wins over mode: dual, so a
  // session override can switch a dual workspace to sentinel-only by itself.
  const mode = observerDisabled || requestedMode === 'sentinel-only' ? 'sentinel-only' : 'dual'
  const observer = mode === 'dual' ? resolveRole(raw.observer, base, 'observer') : null

  const sections = splitSections(body)
  const sentinelPrompt = joinPrompt(sections.shared, sections.sentinel)
  let observerPrompt = ''
  if (mode === 'dual') {
    const external = resolveObserverPromptPath(raw.observerPrompt)
    let extra = ''
    if (external !== undefined) {
      try {
        extra = await readWorkspace(real, external, PROMPT_FILE_MAX_CHARS)
      } catch (error) {
        throw failure('observerPrompt', { reason: error?.code })
      }
    }
    observerPrompt = joinPrompt(sections.shared, sections.observer, extra)
  }

  const refs = resolveRefs(raw.refs)
  const autoStart = booleanField(raw.autoStart, 'autoStart', DEFAULTS.autoStart)
  const firstSeconds = integerField(raw.firstSeconds, 'firstSeconds', DEFAULTS.firstSeconds)
  const minSeconds = integerField(raw.minSeconds, 'minSeconds', DEFAULTS.minSeconds)
  const maxSeconds = integerField(raw.maxSeconds, 'maxSeconds', DEFAULTS.maxSeconds)
  const cooldownSeconds = integerField(raw.cooldownSeconds, 'cooldownSeconds', DEFAULTS.cooldownSeconds)
  const minMessages = integerField(raw.minMessages, 'minMessages', DEFAULTS.minMessages)
  const everySteps = integerField(raw.everySteps, 'everySteps', DEFAULTS.everySteps)
  const recent = integerField(raw.recent, 'recent', DEFAULTS.recent)
  const maxUserChars = integerField(raw.maxUserChars, 'maxUserChars', DEFAULTS.maxUserChars)

  if (minSeconds > maxSeconds) throw valueError('minSeconds')

  return {
    path,
    exists,
    mode,
    sentinel,
    observer,
    sentinelPrompt,
    observerPrompt,
    refs,
    autoStart,
    firstSeconds,
    minSeconds,
    maxSeconds,
    cooldownSeconds,
    minMessages,
    everySteps,
    recent,
    maxUserChars,
  }
}

export async function readWorkspace(cwd, relativeFile, maxChars) {
  const { real } = await roots(cwd)
  const limit = budget(maxChars)
  const { handle, size } = await openWorkspaceFile(real, relativeFile)
  try {
    return await readBounded(handle, size, limit, false)
  } finally {
    await handle.close().catch(() => {})
  }
}
