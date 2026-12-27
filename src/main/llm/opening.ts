/**
 * 前三章的开篇检查。
 *
 * 读者决定追不追一本书，看的是前三章。实测用软件开的两本书：金手指都拖到第 2 章才登场，主角到第 3 章才第一次赢。
 * 冲着设定来的读者，等不到金手指出现就可能走了。所以生成前三章的细纲之后检查两件事，没做到就让模型按这两条改写细纲：
 * 1. 第 1 章的前三分之一之内，金手指（或本书最核心、最吸引人的设定）登场
 * 2. 第 1~2 章里，主角至少有一次小的胜利
 */
import type { Book } from '@shared/types'

/** 一章细纲里交给检查的部分 */
export interface OpeningOutline {
  title: string
  goal?: string
  beats?: string[]
  hook?: string
}

/** 检查的结论 */
export interface OpeningVerdict {
  /** 第 1 章的前三分之一之内，金手指（或最核心的设定）是否登场 */
  hookEarly: boolean
  /** 第 1~2 章里，主角是否至少有一次小的胜利 */
  earlyWin: boolean
  /** 一句话说明 */
  why: string
}

/** 两条要求做到了几条 */
export function openingScore(verdict: Pick<OpeningVerdict, 'hookEarly' | 'earlyWin'>): number {
  return (verdict.hookEarly ? 1 : 0) + (verdict.earlyWin ? 1 : 0)
}

/** 没做到的要求，写成给模型看的话 */
export function openingProblems(verdict: Pick<OpeningVerdict, 'hookEarly' | 'earlyWin'>): string[] {
  const problems: string[] = []
  if (!verdict.hookEarly) problems.push('第 1 章的前三分之一之内，金手指（或本书最核心、最吸引人的设定）必须登场')
  if (!verdict.earlyWin) problems.push('第 1~2 章里，主角必须至少有一次实实在在的小胜利（反击成功、扳回一局、让对手吃个亏）')
  return problems
}

/**
 * 读出模型的结论。两个判断都必须明确回答了才算；缺一个、或者不是 true/false，就当作没有结论
 */
export function parseOpeningVerdict(answer: unknown): OpeningVerdict | null {
  const v = (answer as { hookEarly?: unknown; earlyWin?: unknown; why?: unknown } | null)
  if (!v || typeof v.hookEarly !== 'boolean' || typeof v.earlyWin !== 'boolean') return null
  return { hookEarly: v.hookEarly, earlyWin: v.earlyWin, why: typeof v.why === 'string' ? v.why.trim() : '' }
}

/** 模型改写回来的细纲能不能用：章数要和原来一样，每章都要有标题 */
export function usableRevisedOutlines<T extends { title?: unknown }>(revised: unknown, count: number): (T & { title: string })[] | null {
  const list = (revised as { chapters?: unknown } | null)?.chapters
  if (!Array.isArray(list) || list.length !== count) return null
  const out: (T & { title: string })[] = []
  for (const item of list) {
    const title = String((item as { title?: unknown } | null)?.title || '').trim()
    if (!title) return null
    out.push({ ...(item as T), title })
  }
  return out
}

const coreOf = (book: Book): string[] => {
  const c = book.concept
  return [
    `【书名】《${book.title}》`,
    `【简介】${book.synopsis || '无'}`,
    c?.goldenFinger ? `【金手指】${c.goldenFinger}` : '【金手指】这本书没有明确的金手指，以最核心、最吸引人的设定为准',
    c?.hook ? `【开篇设想】${c.hook}` : ''
  ].filter(Boolean)
}

/** 检查前三章细纲的指令 */
export function openingCheckSystem(): string {
  return [
    '你是网络小说的开篇编辑。读者决定追不追一本书，看的是前三章。下面给你这本书的核心设定和开头几章的细纲，请检查两件事。',
    '',
    '一、金手指登场是否够早：第 1 章里，金手指（或者这本书最核心、最吸引人的设定）是不是在【前三分之一】就登场了，而不是拖到章节后半，或者拖到第 2 章。',
    '二、主角是否早有过一次小胜利：第 1 章到第 2 章里，主角是不是至少有一次实实在在的小胜利（反击成功、扳回一局、夺回一件东西、让对手吃个亏、让轻视他的人刮目相看），而不是一直挨打、忍让，到第 3 章才第一次还手。',
    '',
    '只按细纲里实际安排的内容判断，不要设想细纲没有写的东西。',
    '',
    '只输出一个 JSON 对象：{"hookEarly":true或false,"earlyWin":true或false,"why":"一句话说明"}',
    '只输出这个 JSON，不要输出其它文字。'
  ].join('\n')
}

export function openingCheckUserPrompt(book: Book, outlines: OpeningOutline[]): string {
  return [
    ...coreOf(book),
    '',
    ...outlines.map((o, index) => [`【第 ${index + 1} 章 ${o.title}】`, o.goal ? `本章目标：${o.goal}` : '', ...(o.beats || []).map((b, i) => `${i + 1}. ${b}`), o.hook ? `结尾钩子：${o.hook}` : ''].filter(Boolean).join('\n')),
    '',
    '请检查这两件事。'
  ].join('\n')
}

/** 让模型按两条要求改写前几章细纲的指令 */
export function openingFixSystem(): string {
  return [
    '你是网络小说的分镜师。下面给你一本书的核心设定、开头几章现有的细纲，以及这几章没有做到的两条开篇要求。请改写这几章的细纲，把要求做到。',
    '',
    '改写时的要求：',
    '- 只调整这几章的安排：把金手指的登场提前，或者在原有情节里安排一次主角的小胜利（反击、翻盘、夺回东西、让对手吃个亏）。不要改变主线、人物和世界观。',
    '- 第 3 章（如果这几章里包含第 3 章）原来的第一次大反击要保留，前面加的小胜利要比它小。',
    '- 保留原来细纲里和这两条要求不冲突的内容：伏笔的埋设与回收、结尾钩子、人物关系，能保留的都保留。',
    '- 全文用中文，不要夹英文词。',
    '',
    '只输出一个 JSON 对象，结构和原来一样：',
    '{"chapters":[{"title":"","goal":"","beats":["",""],"foreshadowPlant":"","foreshadowResolve":"","hook":""}]}',
    'chapters 的章数必须和原来一样，顺序不变。只输出这个 JSON，不要输出其它文字。'
  ].join('\n')
}

export function openingFixUserPrompt(book: Book, outlines: OpeningOutline[], problems: string[]): string {
  return [
    ...coreOf(book),
    '',
    '【没有做到的开篇要求】',
    ...problems.map((p, index) => `${index + 1}. ${p}`),
    '',
    '【现有的细纲】',
    JSON.stringify({ chapters: outlines }),
    '',
    `请改写这 ${outlines.length} 章的细纲，把上面的要求做到。`
  ].join('\n')
}
