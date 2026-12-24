import { createRequire } from 'node:module'
import { resolve } from 'node:path'

// A link: bundle has no node_modules of its own. Resolve against the running
// CLI or DSH_ENGINE env, not the conversation's cwd.
const engine = process.env.DSH_ENGINE || process.env.DSH_ENGINE_ROOT
const cli = createRequire(engine ? resolve(engine, 'apps/cli/package.json') : process.argv[1] || import.meta.url)

function resolveFallback(anchor) {
  const candidates = [
    process.env.DSH_INSTANCE_DIR ? resolve(process.env.DSH_INSTANCE_DIR, 'engine/apps/cli/package.json') : null,
    resolve(process.cwd(), 'apps/cli/package.json'),
  ].filter(Boolean)
  for (const candidate of candidates) {
    try {
      return createRequire(candidate).resolve(anchor)
    } catch {
      // continue trying next candidate
    }
  }
  return null
}

export function hostRequire(name) {
  const anchor = name === 'yaml' ? '@deepseek-ai/dsh-settings' : name
  let path
  try {
    path = cli.resolve(anchor)
  } catch (error) {
    if (engine || error.code !== 'MODULE_NOT_FOUND') throw error
    path = resolveFallback(anchor)
    if (!path) throw error
  }
  return name === 'yaml' ? createRequire(path)(name) : cli(path)
}
