import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { access, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { hostRequire } from './host.js'
import { loadConfig, readWorkspace } from './config.js'

const TEMPLATE = new URL('./awareness.default.md', import.meta.url)

async function workspace(t) {
  const dir = await mkdtemp(join(tmpdir(), 'awareness-config-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function putConfig(dir, yaml, body = '共享原则。') {
  await mkdir(join(dir, '.dsh'), { recursive: true })
  const content = yaml === null ? body : `---\n${yaml}\n---\n${body}`
  await writeFile(join(dir, '.dsh', 'awareness.md'), content, 'utf8')
}

function assertSafe(error, ...fragments) {
  assert.equal(error.name, 'AwarenessConfigError')
  assert.equal(typeof error.message, 'string')
  assert.equal(typeof error.publicMessage, 'string')
  assert.ok(error.message.length > 0)
  assert.ok(error.publicMessage.length > 0)
  for (const text of [error.message, error.publicMessage]) {
    for (const fragment of fragments) assert.ok(!text.includes(fragment), `error leaked ${fragment}`)
  }
}

async function expectFailure(promise, code) {
  let result
  try {
    result = await promise
  } catch (error) {
    assert.equal(error.name, 'AwarenessConfigError')
    if (code) assert.equal(error.code, code)
    return error
  }
  assert.fail(`expected failure, got ${JSON.stringify(result)}`)
}

test('resolves the real host yaml package used by DSH', () => {
  const yaml = hostRequire('yaml')
  assert.equal(typeof yaml.parse, 'function')
  assert.equal(typeof yaml.parseDocument, 'function')
  assert.deepEqual(yaml.parse('provider: leaf\nmodel: gpt-6.3-astra'), {
    provider: 'leaf',
    model: 'gpt-6.3-astra',
  })
})

test('missing workspace config falls back to the plugin template without writing', async t => {
  const dir = await workspace(t)
  const config = await loadConfig(dir)

  assert.equal(config.path, join(resolve(dir), '.dsh', 'awareness.md'))
  assert.equal(config.exists, false)
  assert.equal(config.mode, 'dual')
  assert.deepEqual(config.sentinel, { provider: 'agy-cli', model: 'gemini-helium', reasoningEffort: 'low' })
  assert.deepEqual(config.observer, config.sentinel)
  assert.deepEqual(
    [config.firstSeconds, config.minSeconds, config.maxSeconds, config.cooldownSeconds, config.minMessages, config.recent],
    [180, 180, 600, 300, 6, 40],
  )
  assert.ok(config.sentinelPrompt.length > 0)
  assert.equal(config.sentinelPrompt, config.observerPrompt)
  assert.ok(config.minSeconds >= 1 && config.maxSeconds >= config.minSeconds)
  await assert.rejects(access(join(dir, '.dsh')), { code: 'ENOENT' })
})

test('initFile creates the template exclusively and never overwrites', async t => {
  const dir = await workspace(t)
  const template = await readFile(TEMPLATE, 'utf8')
  const first = await loadConfig(dir, {}, true)

  assert.equal(first.exists, true)
  assert.equal(await readFile(join(dir, '.dsh', 'awareness.md'), 'utf8'), template)

  const custom = '---\nmodel: custom/other\n---\n自定义原则'
  await writeFile(join(dir, '.dsh', 'awareness.md'), custom, 'utf8')
  const second = await loadConfig(dir, {}, true)
  assert.equal(second.exists, true)
  assert.deepEqual(second.sentinel, { provider: 'custom', model: 'other', reasoningEffort: 'low' })
  assert.equal(second.sentinelPrompt, '自定义原则')
  assert.equal(await readFile(join(dir, '.dsh', 'awareness.md'), 'utf8'), custom)
})

test('concurrent initFile calls leave one complete config and no temp files', async t => {
  const dir = await workspace(t)
  const template = await readFile(TEMPLATE, 'utf8')
  const [a, b] = await Promise.all([loadConfig(dir, {}, true), loadConfig(dir, {}, true)])

  assert.equal(a.exists, true)
  assert.equal(b.exists, true)
  assert.equal(a.sentinelPrompt, b.sentinelPrompt)
  assert.equal(await readFile(join(dir, '.dsh', 'awareness.md'), 'utf8'), template)
  assert.deepEqual(await readdir(join(dir, '.dsh')), ['awareness.md'])
})

test('model resolution, role inheritance, and mode combinations', async t => {
  const cases = [
    ['provider/model', 'model: neko/gpt-6.2-sol', 'dual', { provider: 'neko', model: 'gpt-6.2-sol', reasoningEffort: 'low' }, { provider: 'neko', model: 'gpt-6.2-sol', reasoningEffort: 'low' }],
    ['nested slash model', 'model: openrouter/anthropic/claude-3', 'dual', { provider: 'openrouter', model: 'anthropic/claude-3', reasoningEffort: 'low' }, { provider: 'openrouter', model: 'anthropic/claude-3', reasoningEffort: 'low' }],
    ['explicit provider+effort', 'provider: deep\nmodel: custom\nreasoningEffort: high', 'dual', { provider: 'deep', model: 'custom', reasoningEffort: 'high' }, { provider: 'deep', model: 'custom', reasoningEffort: 'high' }],
    ['object model', 'model:\n  provider: nested\n  model: deep\n  reasoningEffort: low', 'dual', { provider: 'nested', model: 'deep', reasoningEffort: 'low' }, { provider: 'nested', model: 'deep', reasoningEffort: 'low' }],
    ['separate sentinel & observer', 'sentinel: neko/fast\nobserver:\n  provider: deep\n  model: slow\n  reasoningEffort: high', 'dual', { provider: 'neko', model: 'fast', reasoningEffort: 'low' }, { provider: 'deep', model: 'slow', reasoningEffort: 'high' }],
    ['short observer inherits base provider & effort', 'provider: base\nreasoningEffort: high\nobserver: other', 'dual', { provider: 'base', model: 'gemini-helium', reasoningEffort: 'high' }, { provider: 'base', model: 'other', reasoningEffort: 'high' }],
    ['observer: none forces sentinel-only', 'mode: dual\nobserver: none', 'sentinel-only', { provider: 'agy-cli', model: 'gemini-helium', reasoningEffort: 'low' }, null],
    ['mode: sentinel-only drops observer', 'mode: sentinel-only\nobserver: google/other', 'sentinel-only', { provider: 'agy-cli', model: 'gemini-helium', reasoningEffort: 'low' }, null],
  ]

  for (const [label, yaml, mode, sentinel, observer] of cases) {
    const dir = await workspace(t)
    await putConfig(dir, yaml, '正文')
    const config = await loadConfig(dir)
    assert.equal(config.mode, mode, label)
    assert.deepEqual(config.sentinel, sentinel, label)
    assert.deepEqual(config.observer, observer, label)
    if (observer === null) assert.equal(config.observerPrompt, '', label)
  }
})

test('shared body, Chinese/English role sections, and fenced code protection', async t => {
  const cases = [
    ['Chinese sections', '共享原则。\n\n## 提醒者\n提醒者专属。\n\n## 观察者\n观察者专属。', '共享原则。\n\n提醒者专属。', '共享原则。\n\n观察者专属。'],
    ['English sections', 'Shared.\n\n## Sentinel\nSentinel only.\n\n## Observer\nObserver only.', 'Shared.\n\nSentinel only.', 'Shared.\n\nObserver only.'],
    ['case & colon headings', 'Shared.\n## observer：\nColon heading.\n## SENTINEL:\nCase heading.', 'Shared.\n\nCase heading.', 'Shared.\n\nColon heading.'],
    ['single role section isolated', '共享\n## 提醒者\n只给提醒者', '共享\n\n只给提醒者', '共享'],
    ['fenced heading stays shared', '共享原则。\n```md\n## 观察者\n代码示例。\n```\n结尾。', '共享原则。\n```md\n## 观察者\n代码示例。\n```\n结尾。', '共享原则。\n```md\n## 观察者\n代码示例。\n```\n结尾。'],
  ]

  for (const [label, body, expectedSentinel, expectedObserver] of cases) {
    const dir = await workspace(t)
    await putConfig(dir, '', body)
    const config = await loadConfig(dir)
    assert.equal(config.sentinelPrompt, expectedSentinel, label)
    assert.equal(config.observerPrompt, expectedObserver, label)
  }
})

test('observerPrompt appends a budgeted workspace file to the observer prompt', async t => {
  const dir = await workspace(t)
  await putConfig(dir, 'observerPrompt: .dsh/observer.md', '共享\n## 观察者\n内联观察者')
  await writeFile(join(dir, '.dsh', 'observer.md'), '外部观察者原则。', 'utf8')
  const config = await loadConfig(dir)
  assert.equal(config.sentinelPrompt, '共享')
  assert.equal(config.observerPrompt, '共享\n\n内联观察者\n\n外部观察者原则。')
})

test('observerPrompt failures are fixed and path-free; sentinel-only ignores the file', async t => {
  const missingDir = await workspace(t)
  await putConfig(missingDir, 'observerPrompt: .dsh/missing.md', '正文')
  const missing = await expectFailure(loadConfig(missingDir), 'awareness-config-observer-prompt')
  assert.equal(missing.reason, 'awareness-workspace-missing')
  assertSafe(missing, missingDir, 'missing.md')

  const outsideDir = await workspace(t)
  await putConfig(outsideDir, 'observerPrompt: ../outside-secret.md', '正文')
  const outside = await expectFailure(loadConfig(outsideDir), 'awareness-config-observer-prompt')
  assert.equal(outside.reason, 'awareness-workspace-path')
  assertSafe(outside, outsideDir, 'outside-secret.md')

  const ignoredDir = await workspace(t)
  await putConfig(ignoredDir, 'observer: none\nobserverPrompt: .dsh/missing.md', '正文')
  const ignored = await loadConfig(ignoredDir)
  assert.equal(ignored.mode, 'sentinel-only')
  assert.equal(ignored.observerPrompt, '')
})

test('refs, timing bounds, invalid config rejection, and session overrides', async t => {
  // Valid refs (list trimming & single string) and minimum timing bounds.
  const validDir = await workspace(t)
  await putConfig(
    validDir,
    'refs:\n  - " ref-one "\n  - ref-two\n  - ""\nfirstSeconds: 1\nminSeconds: 1\nmaxSeconds: 1\ncooldownSeconds: 0\nminMessages: 0\neverySteps: 0\nrecent: 0\nmaxUserChars: 1',
    '正文',
  )
  const valid = await loadConfig(validDir)
  assert.deepEqual(valid.refs, ['ref-one', 'ref-two'])
  assert.deepEqual(
    [valid.firstSeconds, valid.minSeconds, valid.maxSeconds, valid.cooldownSeconds, valid.minMessages, valid.everySteps, valid.recent, valid.maxUserChars],
    [1, 1, 1, 0, 0, 0, 0, 1],
  )

  const singleRefDir = await workspace(t)
  await putConfig(singleRefDir, 'refs: solo-ref', '正文')
  assert.deepEqual((await loadConfig(singleRefDir)).refs, ['solo-ref'])

  // Invalid YAML values fail with fixed safe errors.
  const invalidYaml = [
    'firstSeconds: 0',
    'minSeconds: 6\nmaxSeconds: 5',
    'cooldownSeconds: -1',
    'minMessages: -1',
    'minMessages: 201',
    'everySteps: 1001',
    'recent: 201',
    'maxUserChars: 1000001',
    'firstSeconds: 1.5',
    'firstSeconds: "1"',
    'mode: sometimes',
    'model: "a b"',
    'provider: 4',
    'sentinel: none',
    'observer: true',
    'observerPrompt: 5',
    'refs:\n  - ok\n  - 3',
    'refs:\n  a: b',
  ]
  for (const yaml of invalidYaml) {
    const dir = await workspace(t)
    await putConfig(dir, yaml, '正文')
    const error = await expectFailure(loadConfig(dir), 'awareness-config-value')
    assertSafe(error, dir)
  }

  // Non-object overrides rejected cleanly.
  for (const badOverride of ['nope', []]) {
    const error = await expectFailure(loadConfig(validDir, badOverride))
    assertSafe(error, validDir)
  }

  // Session overrides win without mutating file; null/undefined keys keep file values.
  const overrideDir = await workspace(t)
  const original = '---\nmodel: leaf/gpt-6.3-astra\nfirstSeconds: 30\nrecent: 3\nobserver: deep/slow\n---\n共享原则'
  await mkdir(join(overrideDir, '.dsh'), { recursive: true })
  await writeFile(join(overrideDir, '.dsh', 'awareness.md'), original, 'utf8')

  const overridden = await loadConfig(overrideDir, {
    firstSeconds: 1,
    minSeconds: 1,
    maxSeconds: 2,
    cooldownSeconds: 0,
    minMessages: 2,
    everySteps: 3,
    recent: 2,
    maxUserChars: 1024,
    mode: 'sentinel-only',
    model: 'custom/model',
    reasoningEffort: 'high',
    refs: ['override-ref'],
    observerPrompt: '.dsh/never-read.md',
  })
  assert.equal(overridden.mode, 'sentinel-only')
  assert.equal(overridden.observer, null)
  assert.deepEqual(overridden.sentinel, { provider: 'custom', model: 'model', reasoningEffort: 'high' })
  assert.deepEqual(overridden.refs, ['override-ref'])
  assert.equal(overridden.firstSeconds, 1)
  assert.equal(overridden.minMessages, 2)
  assert.equal(await readFile(join(overrideDir, '.dsh', 'awareness.md'), 'utf8'), original)

  const ignored = await loadConfig(overrideDir, { firstSeconds: null, recent: undefined })
  assert.equal(ignored.firstSeconds, 30)
  assert.equal(ignored.recent, 3)

  const forcedOff = await loadConfig(overrideDir, { mode: 'dual', observer: 'none' })
  assert.equal(forcedOff.mode, 'sentinel-only')
  assert.equal(forcedOff.observer, null)
})

test('frontmatter parsing handles BOM, CRLF, empty frontmatter, and plain markdown', async t => {
  const plain = await workspace(t)
  await mkdir(join(plain, '.dsh'), { recursive: true })
  await writeFile(join(plain, '.dsh', 'awareness.md'), '没有 frontmatter 的原则。', 'utf8')
  const plainConfig = await loadConfig(plain)
  assert.equal(plainConfig.sentinelPrompt, '没有 frontmatter 的原则。')
  assert.equal(plainConfig.observerPrompt, '没有 frontmatter 的原则。')

  const bom = await workspace(t)
  await mkdir(join(bom, '.dsh'), { recursive: true })
  await writeFile(join(bom, '.dsh', 'awareness.md'), '\uFEFF---\r\nmodel: x/y\r\n---\r\n正文\r\n', 'utf8')
  const bomConfig = await loadConfig(bom)
  assert.deepEqual(bomConfig.sentinel, { provider: 'x', model: 'y', reasoningEffort: 'low' })
  assert.equal(bomConfig.sentinelPrompt, '正文')

  const empty = await workspace(t)
  await putConfig(empty, '', '正文')
  const emptyConfig = await loadConfig(empty)
  assert.equal(emptyConfig.sentinelPrompt, '正文')
})

test('malformed frontmatter and YAML fail without exposing content or paths', async t => {
  const cases = [
    ['---\nmodel: x/y\n正文', 'awareness-config-parse', undefined],
    ['---\n- a\n- b\n---\n正文', 'awareness-config-parse', undefined],
    ['---\nmodel: [secret-token-xyz\n---\n正文', 'awareness-config-parse', { line: 2, col: 25 }],
    ['---\nmodel: ok/one\nbad: [secret-token-xyz\n---\n正文', 'awareness-config-parse', { line: 3, col: 23 }],
    ['---\nmodel: [unclosed\n正文', 'awareness-config-parse', undefined],
  ]

  for (const [content, code, pos] of cases) {
    const dir = await workspace(t)
    await mkdir(join(dir, '.dsh'), { recursive: true })
    await writeFile(join(dir, '.dsh', 'awareness.md'), content, 'utf8')
    const error = await expectFailure(loadConfig(dir), code)
    assertSafe(error, dir, 'secret-token-xyz')
    if (pos) {
      assert.equal(error.line, pos.line)
      assert.equal(error.col, pos.col)
      assert.match(error.message, new RegExp(`line ${pos.line}, col ${pos.col}`))
      assert.match(error.publicMessage, new RegExp(`第 ${pos.line} 行，第 ${pos.col} 列`))
    }
  }
})

test('workspace root and path failures are fixed and path-free', async t => {
  const dir = await workspace(t)
  const missing = await expectFailure(loadConfig(join(dir, 'nope')), 'awareness-workspace-root')
  assertSafe(missing, dir)

  const file = join(dir, 'root-file')
  await writeFile(file, 'x', 'utf8')
  const notDirectory = await expectFailure(loadConfig(file), 'awareness-workspace-root')
  assertSafe(notDirectory, dir)
})

test('workspace config rejects symlink escapes, directories, and special files', async t => {
  const base = await workspace(t)
  const workspaceDir = join(base, 'ws')
  const outsideDir = join(base, 'outside')
  await mkdir(workspaceDir)
  await mkdir(outsideDir)
  await writeFile(join(outsideDir, 'awareness.md'), '---\nmodel: outside/secret\n---\n秘密', 'utf8')
  await symlink(outsideDir, join(workspaceDir, '.dsh'))
  const escaped = await expectFailure(loadConfig(workspaceDir), 'awareness-workspace-path')
  assertSafe(escaped, base, 'outside')

  const base2 = await workspace(t)
  const ws2 = join(base2, 'ws')
  const outside2 = join(base2, 'outside')
  await mkdir(ws2)
  await mkdir(outside2)
  await writeFile(join(outside2, 'secret.md'), '---\nmodel: outside/secret\n---\n秘密', 'utf8')
  await mkdir(join(ws2, '.dsh'))
  await symlink(join(outside2, 'secret.md'), join(ws2, '.dsh', 'awareness.md'))
  const fileEscape = await expectFailure(loadConfig(ws2), 'awareness-workspace-path')
  assertSafe(fileEscape, base2)

  const base3 = await workspace(t)
  const ws3 = join(base3, 'ws')
  await mkdir(ws3)
  await mkdir(join(ws3, '.dsh'))
  await mkdir(join(ws3, '.dsh', 'awareness.md'))
  const directory = await expectFailure(loadConfig(ws3), 'awareness-workspace-type')
  assertSafe(directory, base3)

  const base4 = await workspace(t)
  const ws4 = join(base4, 'ws')
  await mkdir(ws4)
  await writeFile(join(ws4, '.dsh'), 'not a directory', 'utf8')
  const notDirectory = await expectFailure(loadConfig(ws4), 'awareness-workspace-type')
  assertSafe(notDirectory, base4)
})

test('initFile refuses to create through a .dsh symlink that leaves the workspace', async t => {
  const base = await workspace(t)
  const workspaceDir = join(base, 'ws')
  const outsideDir = join(base, 'outside')
  await mkdir(workspaceDir)
  await mkdir(outsideDir)
  await symlink(outsideDir, join(workspaceDir, '.dsh'))

  const error = await expectFailure(loadConfig(workspaceDir, {}, true), 'awareness-workspace-path')
  assertSafe(error, base)
  await assert.rejects(access(join(outsideDir, 'awareness.md')), { code: 'ENOENT' })
})

test('config symlinks that stay inside the workspace are readable', async t => {
  const dir = await workspace(t)
  await writeFile(join(dir, 'rules.md'), '---\nmodel: inside/rules\n---\n内部规则', 'utf8')
  await mkdir(join(dir, '.dsh'))
  await symlink(join(dir, 'rules.md'), join(dir, '.dsh', 'awareness.md'))
  const config = await loadConfig(dir)
  assert.equal(config.exists, true)
  assert.deepEqual(config.sentinel, { provider: 'inside', model: 'rules', reasoningEffort: 'low' })
  assert.equal(config.sentinelPrompt, '内部规则')
})

test('readWorkspace reads regular files and clips to the character budget', async t => {
  const dir = await workspace(t)
  await mkdir(join(dir, 'sub'))
  await writeFile(join(dir, 'rules.md'), '规则内容', 'utf8')
  await writeFile(join(dir, 'sub', 'deep.md'), '深层规则', 'utf8')

  assert.equal(await readWorkspace(dir, 'rules.md', 1000), '规则内容')
  assert.equal(await readWorkspace(dir, 'rules.md'), '规则内容')
  assert.equal(await readWorkspace(dir, 'sub/deep.md', 100), '深层规则')

  const long = 'a'.repeat(600) + 'b'.repeat(600)
  await writeFile(join(dir, 'long.md'), long, 'utf8')
  const clipped = await readWorkspace(dir, 'long.md', 100)
  assert.equal(clipped.length, 100)
  assert.match(clipped, /…\[截短\]…/)
  assert.ok(clipped.startsWith('a'))
  assert.ok(clipped.endsWith('b'))
  assert.equal((await readWorkspace(dir, 'long.md', 0)).length, 0)
  assert.equal((await readWorkspace(dir, 'long.md', 3)).length, 3)
})

test('readWorkspace rejects escapes, missing files, directories, and FIFOs safely', async t => {
  const base = await workspace(t)
  const ws = join(base, 'ws')
  await mkdir(ws)
  await writeFile(join(base, 'secret.md'), 'TOP-SECRET', 'utf8')
  await mkdir(join(ws, 'sub'))
  await writeFile(join(ws, 'rules.md'), 'rules', 'utf8')
  await symlink('rules.md', join(ws, 'alias.md'))
  await symlink(join(base, 'secret.md'), join(ws, 'leak.md'))

  assert.equal(await readWorkspace(ws, 'alias.md', 100), 'rules')

  for (const relativeFile of ['../secret.md', resolve(base, 'secret.md'), 'x\0y', 'sub']) {
    const error = await expectFailure(readWorkspace(ws, relativeFile, 100))
    assertSafe(error, base, 'secret')
  }
  const traversal = await expectFailure(readWorkspace(ws, '../secret.md', 100), 'awareness-workspace-path')
  assertSafe(traversal, base, 'secret')
  const leak = await expectFailure(readWorkspace(ws, 'leak.md', 100), 'awareness-workspace-path')
  assertSafe(leak, base, 'secret')
  const missing = await expectFailure(readWorkspace(ws, 'missing.md', 100), 'awareness-workspace-missing')
  assertSafe(missing, base, 'missing.md')
  const directory = await expectFailure(readWorkspace(ws, 'sub', 100), 'awareness-workspace-type')
  assertSafe(directory, base)

  let fifoAvailable = true
  try {
    execFileSync('mkfifo', [join(ws, 'pipe')])
  } catch {
    fifoAvailable = false
  }
  if (fifoAvailable) {
    const fifo = await expectFailure(readWorkspace(ws, 'pipe', 100), 'awareness-workspace-type')
    assertSafe(fifo, base)
  }

  const badBudget = await expectFailure(readWorkspace(ws, 'rules.md', -1), 'awareness-workspace-budget')
  assertSafe(badBudget, base)
  const badBudgetType = await expectFailure(readWorkspace(ws, 'rules.md', '100'), 'awareness-workspace-budget')
  assertSafe(badBudgetType, base)
})

test('config files over budget fail instead of reading without bound', async t => {
  const dir = await workspace(t)
  await mkdir(join(dir, '.dsh'))
  await writeFile(join(dir, '.dsh', 'awareness.md'), 'a'.repeat(300_000), 'utf8')
  const error = await expectFailure(loadConfig(dir), 'awareness-workspace-too-large')
  assertSafe(error, dir)
})
