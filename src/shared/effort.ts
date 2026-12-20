import type { ModelAbilities } from './types'

/** 模型用途格子：设置里每个格子各自选思考档位 */
export type EffortRole = 'default' | 'planner' | 'writer' | 'summarizer' | 'judge'

const ROLES: EffortRole[] = ['planner', 'writer', 'summarizer', 'judge']

/** 一次请求属于哪个用途格子 */
export function effortRoleOf(purpose?: string): EffortRole {
  return purpose && (ROLES as string[]).includes(purpose) ? (purpose as EffortRole) : 'default'
}

/**
 * 每个用途推荐的思考档位，按优先顺序排列。实际用哪一个：取这个模型支持的档位里排在最前面的那一个。
 * 写正文要想得深，用高一些的档；审校和摘要用低档就够（实测审校用 low 比用 high 快好几倍，找出的问题不减）。
 * 做细纲和设定要一次输出很长的内容，高档位下模型服务容易拒绝或拖到超时
 *（实测 glm-5.4 生成设定库：high 下报 502，low 下两分半完成），所以先取中、低档
 */
const RECOMMENDED: Record<EffortRole, string[]> = {
  writer: ['high', 'xhigh', 'extra_high', 'medium', 'max'],
  planner: ['medium', 'low', 'light', 'high'],
  judge: ['low', 'minimal', 'light', 'medium'],
  summarizer: ['low', 'minimal', 'light', 'medium'],
  default: ['medium', 'high', 'low']
}

/**
 * 模型服务没有说明一个模型有哪些思考档位时，设置里给出这些常用档位供选择。
 * 实测：有的模型能在档位之间调节，但模型列表里没有声明档位，只给一个"默认"会让人以为选不了。
 * 模型不认其中某个档位时，发请求的那边会自动不指定档位重发（见 client.ts 的 downgradeEffort）
 */
export const COMMON_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

/** 模型服务是否说明了这个模型有哪些档位 */
export function effortsDeclared(ability: ModelAbilities | undefined): ability is ModelAbilities {
  return !!ability && ability.efforts.length > 0
}

/**
 * 这个用途在这个模型上推荐的档位。
 *
 * - 模型服务说明了它支持哪些档位：取推荐顺序里它支持的第一个。
 *   "默认模型"那一格比较特殊：模型自己带了默认档位的，就用它带的那一档
 * - 没有说明档位（或者还没拉取模型列表）：按推荐顺序的第一个发给模型服务，它不认时软件会自动不指定档位
 * - 模型服务明确说这个模型不能思考：返回空字符串，不指定档位
 */
export function recommendedEffort(role: EffortRole, ability: ModelAbilities | undefined): string {
  if (ability?.supportsReasoning === false) return ''
  if (role === 'default' && ability?.defaultEffort) return ability.defaultEffort
  const wanted = RECOMMENDED[role]
  if (effortsDeclared(ability)) return wanted.find((level) => ability.efforts.includes(level)) || ''
  return wanted[0]
}
