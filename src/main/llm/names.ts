/**
 * 大纲里的人物名字要和设定库对得上。
 *
 * 实测开书时，设定库里的人物卡写的是"管事赵九"，大纲里却叫"刘三刀"，同一个人有两个名字，
 * 写到正文里名字就会混。开书时设定库和大纲是分两次生成的，这种对不上很难完全避免，
 * 所以在大纲生成后核对一次：把设定库里的人物清单和大纲一起交给模型，让它指出
 * "大纲里的哪个叫法，其实就是设定里的哪个人"，软件再按结论把大纲里的叫法统一成设定库里的名字。
 *
 * 哪些词是人名不由软件猜（试过按词形猜，一篇大纲能猜出两千多个"候选"，几乎全是普通词），
 * 由模型通读后指认；软件只做两件事：只接受"目标名字确实在设定库里"的结论，以及按原文精确替换
 */
import type { BibleEntry } from '@shared/types'

/**
 * 这些词是称呼、身份或代号，不是名字：即使模型把它们列为"另一种叫法"，也不替换。
 * 实测模型把"哥哥""师父""孤儿""影子"都列了进来，全部换成人名后，大纲里出现"陈野陈野"这样的重复，
 * 关键台词"你哥哥的手艺，不如你"也被改坏。"影子"这种身份没揭晓的代号，换成人名等于提前泄露谜底
 */
const NOT_A_NAME = new Set(
  '哥哥 弟弟 姐姐 妹妹 父亲 母亲 爸爸 妈妈 爷爷 奶奶 外公 外婆 叔叔 阿姨 伯伯 婶婶 舅舅 姑妈 姑姑 侄子 侄女 儿子 女儿 丈夫 妻子 老公 老婆 未婚妻 未婚夫 恋人 爱人 情人 继父 继母 养父 养母 养子 养女 师父 师傅 师尊 师祖 师叔 师伯 师兄 师姐 师弟 师妹 恩师 徒弟 弟子 长辈 祖先 族人 家人 父母 家属 孩子 小孩 婴儿 少年 少女 青年 中年人 老人 老者 老头 老汉 老妇 妇人 女子 男子 男人 女人 陌生人 路人 行人 孤儿 影子 凶手 死者 证人 嫌疑人 真凶 黑手 内鬼 卧底 线人 上级 上线 下线 雇主 委托人 客户 受害人 警方 警察 局长 队长 组长 主管 经理 老板 掌柜 伙计 管事 管家 佣人 保姆 护卫 侍卫 手下 随从 走狗 帮凶 同伙 修复师 理赔师 专员 记者 法医 医生 大夫 律师 法官 证人 收殓人 殓师 入殓师 送葬人 守夜人 执灯人 记名人 拾尸人 拾尸老头 拾尸者'.split(' ')
)

/** 设定库里登记过的人物名字，连同名字里的说明一起去掉后的写法（"拾尸老头（真名：衡九）"→"拾尸老头""衡九"） */
export function knownPeople(bible: BibleEntry[]): string[] {
  const names: string[] = []
  const add = (value: string): void => {
    const name = value.trim()
    if (name && !names.includes(name)) names.push(name)
  }
  for (const entry of bible) {
    if (entry.kind !== 'character' || !entry.name.trim()) continue
    add(entry.name)
    add(entry.name.replace(/[（(][^（）()]*[）)]/g, ''))
    for (const inner of entry.name.match(/[（(][^（）()]*[）)]/g) || []) add(inner.replace(/[（()）]/g, '').replace(/^[^：:]{1,4}[：:]/, ''))
  }
  return names.filter(Boolean)
}

/** 设定库里的人物清单：名字，加上人物卡里写身份的那一行 */
export function peopleLines(bible: BibleEntry[]): string[] {
  return bible
    .filter((b) => b.kind === 'character' && b.name.trim())
    .map((b) => {
      const content = String(b.content || '')
      const role = content.split('\n').find((line) => /^(身份|角色|职位|职务|地位|职业)[：:]/.test(line.trim()))
      return `- ${b.name.trim()}：${(role || content.split('\n').find((line) => line.trim()) || '').trim().slice(0, 60)}`
    })
}

/** 交给模型核对的内容：人物清单、大纲、判断标准 */
export function nameCheckPrompt(text: string, bible: BibleEntry[]): string {
  return [
    '下面是一部小说的人物设定和一段大纲。设定库和大纲是分两次写成的，请找出大纲里"用了一个设定库里没有的名字或绰号来指代某个已有的人物"的地方。',
    '',
    '【人物设定】',
    ...peopleLines(bible),
    '',
    '【大纲】',
    String(text || '').slice(0, 12000),
    '',
    '只找下面这一种情况：',
    '- 大纲里用一个人名或绰号（例如"刘三刀""老周"）指代某个人物，而设定库里这个人物用的是另一个名字（例如"管事赵九"）。判断依据是身份、职位和经历都相同。',
    '',
    '下面这些都不是"名字对不上"，绝对不要列出来：',
    '- 称呼和身份词：哥哥、师父、恩师、管事、掌柜、老人、孤儿、修复师之类。它们本来就可以和人名同时使用，换成人名会把句子改坏。',
    '- 身份还没有揭晓的代号：例如"影子""凶手""内鬼"。把代号换成人名会提前泄露谜底。',
    '- 设定里没有登记的新人物。',
    '- 大纲里本来就和设定一样的名字。',
    '',
    '只在你完全确定是同一个人时才列出来。拿不准的、只有姓氏相同或身份相近的，都不要列。',
    '',
    '只输出一个 JSON 对象：{"same":[{"name":"大纲里用的名字或绰号（原样照抄）","as":"人物设定里的名字（原样照抄）"}]}',
    '没有需要统一的就输出 {"same":[]}',
    '只输出这个 JSON，不要输出其它文字。'
  ].join('\n')
}

/** 模型核对后要做的替换 */
export interface NameUnification {
  /** 大纲里的叫法 → 设定库里的名字 */
  renames: { name: string; as: string }[]
  changed: boolean
}

/**
 * 设定里是不是把这个叫法当作"身份还没揭晓的代号"（"影子，身份未明"）。
 * 这种叫法换成人名会提前泄露谜底，不替换
 */
function isUndisclosedAlias(name: string, bible: BibleEntry[]): boolean {
  return bible.some((entry) => {
    const content = String(entry.content || '')
    if (!content.includes(name)) return false
    return /身份(未明|不明|成谜|未知|待揭)|真实身份|代号|悬念|未揭晓|谜底/.test(content)
  })
}

/**
 * 按模型的核对结果，定下要做的替换。软件不信任模型的每一条结论，逐条检查：
 * - 目标名字必须和设定库里的某个名字完全一样
 * - 大纲里必须真的出现了这个叫法
 * - 大纲里的叫法必须像一个名字或绰号：两到六个字，不是称呼、身份词或代号（见 NOT_A_NAME），
 *   也不是设定里另一个人物的名字
 * - 设定里把这个叫法当作"身份未明的代号"的，不替换
 * - 同一个叫法只保留第一条结论
 */
export function planNameUnification(text: string, answer: unknown, bible: BibleEntry[]): NameUnification {
  const list = (answer as { same?: unknown } | null)?.same
  const renames: { name: string; as: string }[] = []
  if (Array.isArray(list)) {
    const known = knownPeople(bible)
    for (const item of list) {
      const name = String((item as { name?: unknown } | null)?.name || '').trim()
      const as = String((item as { as?: unknown } | null)?.as || '').trim()
      if (!name || !as || name === as) continue
      if (!known.includes(as)) continue
      if (!String(text || '').includes(name)) continue
      if (name.length < 2 || name.length > 6) continue
      if (NOT_A_NAME.has(name) || known.includes(name)) continue
      // 这个叫法是设定里某个名字的一部分（"赵九"是"管事赵九"的一部分）：它不是另一个名字，不替换
      if (known.some((k) => k.includes(name))) continue
      // 以"人、者、师、员"这类身份后缀结尾的叫法（"收表人""修复师"）多半是身份称呼，不是名字
      if (name.length >= 3 && /[人者师员客手贩匠]/.test(name[name.length - 1])) continue
      if (isUndisclosedAlias(name, bible)) continue
      if (renames.some((r) => r.name === name)) continue
      renames.push({ name, as })
    }
  }
  return { renames, changed: renames.length > 0 }
}

/** 按定下的替换改写大纲。紧挨着目标名字的叫法不替换（"哥哥陈野"里的"哥哥"换成"陈野"就成了"陈野陈野"） */
export function unifyNames(text: string, plan: NameUnification): string {
  let out = String(text || '')
  const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  for (const { name, as } of plan.renames) out = out.replace(new RegExp(`(?<!${escape(as)})${escape(name)}(?!${escape(as)})`, 'g'), as)
  return out
}
