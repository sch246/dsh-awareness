import { randomUUID } from 'node:crypto'
import { hostRequire } from './host.js'
import { ObservationFailure, failureReason } from './judge.js'
import { principleText } from './context.js'

export const timingKeys = ['firstSeconds', 'minSeconds', 'maxSeconds', 'cooldownSeconds', 'minMessages', 'everySteps', 'recent', 'maxUserChars']
const text = { type: 'string' }
const source = {
  text: { ...text, description: '直接挂载原则文字。text、file、ref 三选一。' },
  file: { ...text, description: '工作区相对路径，每次巡检读取。' },
  ref: { ...text, description: 'ContextOS 精确位置引用，例如 884e122e#p:p_7326bdac。' },
  label: { ...text, description: '材料简称。' },
}
export async function newPin(ctx, state, args) {
  const keys = ['text', 'file', 'ref'].filter(k => args[k]?.trim())
  if (keys.length !== 1) throw new ObservationFailure('choose exactly one of text, file, ref')
  const key = keys[0]
  if (args[key].length > (key === 'text' ? 8000 : 1024)) throw new ObservationFailure('principle too long')
  const pin = { id: randomUUID(), [key]: args[key].trim(), label: args.label?.trim().slice(0, 120) }
  const cwd = key === 'ref' ? state.agent.session.header?.cwd ?? state.cwd : state.cwd
  await principleText(ctx.get('contextProvider'), cwd, pin, 8000)
  return pin
}

export function awarenessTool(execute) {
  const { defineTool } = hostRequire('@deepseek-ai/dsh-tools')
  return defineTool({
    name: 'awareness',
    description: '本会话觉照，默认关闭。start 开启或重设临时选项，stop 停止，status 查看工作区规则及挂载。check 单次复核，无需开启。pin/unpin 增删两角色参考材料。检查会把本会话原话、摘要、近期动作和材料发给配置的模型，可能跨提供商并产生费用。',
    parameters: {
      action: { type: 'string', required: true, enum: ['start', 'stop', 'status', 'check', 'pin', 'unpin'] },
      initFile: { type: 'boolean', description: 'start 时按需创建 .dsh/awareness.md，可直接编辑以长期生效。' },
      mode: { type: 'string', enum: ['dual', 'sentinel-only'] },
      focus: { ...text, description: '本会话临时观察重点。' },
      principles: { type: 'array', items: { type: 'object', additionalProperties: false, properties: source }, description: 'start 时追加初始材料，同 pin。' },
      ...Object.fromEntries(timingKeys.map(k => [k, { type: 'integer' }])),
      target: { type: 'string', enum: ['sentinel', 'observer'], description: 'check 默认先问提醒者，可直接指定观察者。' },
      question: { ...text, description: 'check 时希望复核的问题。' },
      ...source, id: { ...text, description: 'unpin 使用 status 返回的挂载 id。' },
    },
    timeoutMs: 130000,
    output: {
      schema: { type: 'object', properties: {}, additionalProperties: true },
      render: (_, result) => [{ type: 'text', text: JSON.stringify(result) }],
    },
    async execute(args, exec) {
      try {
        return await execute(args, exec)
      } catch (error) {
        throw new Error(`awareness: ${error instanceof ObservationFailure ? error.message : failureReason(error)}`)
      }
    },
  })
}
