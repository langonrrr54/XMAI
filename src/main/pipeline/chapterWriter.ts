/**
 * 单章写作流水线：细纲 → 上下文编排 → 正文流式生成 → 记忆固化 → 审校 → 可选修稿 → 可选去 AI 味
 */
import type { Book, Chapter, ConsistencyIssue, ModelSettings } from '@shared/types'
import { chat, chatStream, extractJson, LlmError } from '../llm/client'
import * as P from '../llm/prompts'
import { chapterWordRange } from '../llm/craftRules'
import { loadSettings } from '../settings'
import { bibleRepo, bookRepo, chapterRepo, deaiRepo, foreshadowRepo, memoryRepo, outlineRepo } from '../db/repo'
import { buildChapterContext } from '../memory/context'
import {
  checkConsistency,
  checkOutlineAgainstRules,
  deAiRewrite,
  ensureChapterEnding,
  fixChapter,
  persistDigest,
  summarizeChapter
} from '../memory/memoryService'
import { generateChapterOutlines, generateShortStructure, volumeOfChapter } from './bookForge'

export interface WriteOptions {
  bookId: string
  chapterNo?: number
  signal?: AbortSignal
  onDelta?: (delta: string, full: string) => void
  onPhase?: (phase: string, message: string) => void
  autoReview?: boolean
  consistencyCheck?: boolean
  /** 写完后自动去 AI 味 */
  autoDeAi?: boolean
  /** 动笔之前先让细纲对照核心设定（默认开启；测试时可以关掉） */
  outlineCheck?: boolean
  /** 重写这一章时带上：上一版被审校指出的问题，这一版必须避免 */
  avoid?: string[]
  /** 结局章：强制收束主线与伏笔，不留新钩子 */
  finale?: boolean
}

export interface WriteResult {
  chapter: Chapter
  issues: ConsistencyIssue[]
  /** 审校环节没有完成（请求失败或模型返回无效结果），章节保持「待审校」 */
  reviewFailed: boolean
}

/** 清洗模型输出：去掉章节标题重复、Markdown 围栏与前言 */
export function cleanNovelText(raw: string, chapterNo: number): string {
  let text = raw.replace(/\r\n/g, '\n').trim()
  text = text.replace(/^```[a-zA-Z]*\s*/g, '').replace(/```\s*$/g, '').trim()
  // 去掉"以下是正文：""好的，我来写"之类的开场
  text = text.replace(/^(好的|当然|没问题)[^\n]{0,40}\n+/g, '')
  text = text.replace(/^以下是[^\n]{0,60}[:：]\s*\n+/g, '')
  // 去掉与章号重复的标题行
  const lines = text.split('\n')
  const titleRe = new RegExp(`^\\s*第?\\s*${chapterNo}\\s*章[\\s:：、.．-].{0,30}$`)
  while (lines.length && (!lines[0].trim() || titleRe.test(lines[0].trim()))) lines.shift()
  text = lines.join('\n').trim()
  // 去掉结尾的"未完待续 / 本章完"
  text = text.replace(/\n*(本章完|未完待续|（本章完）|\(本章完\))\s*$/g, '').trim()
  return curlQuotes(text)
}

/**
 * 成对的英文直引号换成中文引号。实测模型压缩一章时把全部对话都写成了英文直引号（104 个），
 * 中文正文里读起来很扎眼。只换成对的：单个直引号可能是英寸、代码或模型的笔误，不动它
 */
function curlQuotes(text: string): string {
  const straight = (text.match(/"/g) || []).length
  if (!straight || straight % 2) return text
  let open = true
  return text.replace(/"/g, () => {
    const mark = open ? '\u201c' : '\u201d'
    open = !open
    return mark
  })
}

function pickChapterNo(bookId: string): number {
  const last = chapterRepo.lastCompleted(bookId) || chapterRepo.last(bookId)
  return (last?.chapterNo || 0) + 1
}

/** 正文有多少个字（不算空白） */
export function countChars(text: string): number {
  return String(text || '').replace(/\s/g, '').length
}

/**
 * 篇幅比要求的上限长多少以上才算偏长。
 * 用户要求一章 2000~2500 字最合适。以前要超出上限一成五（将近 2900 字）才压缩，
 * 结果写出来 2700 字上下的章都原样留着；现在超出上限半成（2625 字）就压缩
 */
const OVER_LONG = 1.05

/** 这一章的正文是不是比要求的上限长 */
export function isOverLong(content: string, book: Book): boolean {
  return countChars(content) > chapterWordRange(book.wordsPerChapter).max * OVER_LONG
}

/** 正文里带单位的数量："两天""十一例""七十二小时"。压缩前后用来对照，少了的就是被删掉的信息 */
function quantities(text: string): string[] {
  // 两个字的单位要排在单字单位前面，否则"七十二小时"只会认出"七十二时"
  const units = '小时|分钟|公里|公斤|厘米|个|天|日|年|月|点|分|秒|时|例|件|层|副|条|张|只|把|人|岁|块|元|万|斤|米|里|号|遍|成|倍'
  const found = text.match(new RegExp(`[一二三四五六七八九十百千零两半\\d]+(?:${units})`, 'g')) || []
  // "一次""一种""一点"是泛指的说法，删了也不丢信息，不算数量
  const generic = /^[一二三四五六七八九十百零两\d]*(次|种|点|些)$/
  return [...new Set(found.filter((q) => !generic.test(q)))]
}

/**
 * 压缩之后原文里的数量有没有少。实测压缩时把"现场勘查加身份核实压了两天"整句删了：
 * 数字本身不重要，重要的是"有人压了两天才送来"这条线索。少了的让模型补回去
 */
export function missingQuantities(before: string, after: string): string[] {
  return quantities(before).filter((q) => !after.includes(q))
}

/**
 * 补进去的这句话，和这一段里已有的内容是不是重复了。
 * 实测补"现场勘查加身份核实压了两天"时，模型把原文整句搬了回来（"那个女的，……，昨晚才送来"），
 * 而这一段里已经说过"昨晚送来那个女的"，读起来就是同一件事说了两遍。
 * 做法：把这句话切成几个字的片段，和这一段原来的文字比，大半都已经在里面，就算重复
 */
export function repeatsExisting(added: string, paragraph: string): boolean {
  const squeeze = (s: string): string => s.replace(/[\s，。、；：！？,.;:!?“”"‘’'（）()]/g, '')
  const fresh = squeeze(added)
  const have = squeeze(paragraph)
  if (!fresh || !have) return false
  // 三个字一组、每次往后挪一个字。压缩稿常常换了个说法（"昨晚才送来"写成"昨晚送来"），
  // 所以一组里错一个字也算对上
  const near = (piece: string): boolean => {
    for (let i = 0; i + piece.length <= have.length; i++) {
      let diff = 0
      for (let k = 0; k < piece.length && diff < 2; k++) if (have[i + k] !== piece[k]) diff++
      if (diff < 2) return true
    }
    return false
  }
  const pieces: string[] = []
  for (let i = 0; i + 3 <= fresh.length; i++) pieces.push(fresh.slice(i, i + 3))
  if (!pieces.length) return have.includes(fresh)
  // 实测：整句照搬原文时约一半对得上，只补缺少的半句时不到三成，全新的内容约一成
  return pieces.filter(near).length / pieces.length >= 0.4
}

/**
 * 把压缩时删掉的数量补回正文。不让模型重写整章（实测它会顺手改写别的段落），而是让它只回答
 * "哪一段需要补、补好之后这一段是什么样的"，由软件核对：去掉补进去的句子，这一段其余的文字必须
 * 和原来一字不差，否则不采用；补进去的话不能和这一段已有的内容重复。句子放在段里的哪个位置由模型定
 * （对话里的信息要放进引号里）。补不上就返回空字符串（保持压缩后的版本）
 */
async function restoreQuantities(
  model: ModelSettings,
  original: string,
  condensed: string,
  missing: string[],
  signal?: AbortSignal
): Promise<string> {
  if (!missing.length) return ''
  // 段落按压缩稿现在的样子编号，模型只需回答段号
  const paragraphs = condensed.split(/\n\s*\n/).map((p) => p.trim())
  const numbered = paragraphs.map((p, i) => `（第 ${i + 1} 段）${p}`).join('\n')
  // 第一遍没补上的数量，带着"上一遍为什么没用"再问一遍
  let todo = [...missing]
  let note = ''
  /** 每一段最终补成的样子 */
  const changes = new Map<number, string>()
  for (let attempt = 0; attempt < 2 && todo.length; attempt++) {
    let answered: unknown[] | null = null
    try {
      const res = await chat(
        model,
        [
          {
            role: 'system',
            content: [
              '下面是同一章的原文和压缩稿。压缩稿删掉了原文里的几处数量信息（见清单），这些是有用的线索，不能丢。',
              '请为清单上的每一个数量，从原文里找到含有它的那句话，把它放进压缩稿合适的那一段里，并给出补好之后的这一段。',
              '- 只补这一段里还没有的那部分：这一段已经说过的内容（谁、什么时候、做了什么）不要再写一遍，只把带着数量的那半句补进去，并改成和前后文接得上的说法。',
              '- 除了补进去的部分，这一段其余的文字必须和压缩稿一字不差：不改写、不删减、不调换顺序。',
              '- 补进去的部分必须原样带着这个数量，用原文的说法，不要加入新的情节。',
              '- 这句话原本是人物说的，就要放在这一段的引号里面；是叙述，就放在引号外面。',
              note,
              '- 直接输出 JSON，不要解释。'
            ]
              .filter(Boolean)
              .join('\n')
          },
          {
            role: 'user',
            content: [
              `【要补回来的数量】\n${todo.map((q) => `- ${q}`).join('\n')}`,
              `【压缩稿（已按段编号）】\n${numbered}`,
              `【原文】\n${original}`,
              '输出格式：{"paragraphs":[{"quantity":"两天","no":3,"added":"补进去的那部分","paragraph":"补好之后的这一段"}]}'
            ].join('\n\n')
          }
        ],
        { purpose: 'judge', temperature: 0.1, json: true, signal }
      )
      const data = extractJson<{ paragraphs?: unknown }>(res.content)
      answered = Array.isArray(data?.paragraphs) ? data.paragraphs : []
    } catch (err) {
      if (signal?.aborted) throw err
      answered = []
    }
    const rejected: string[] = []
    const next = new Map<number, string>()
    for (const entry of answered) {
      const e = (entry || {}) as { quantity?: unknown; no?: unknown; added?: unknown; paragraph?: unknown }
      const quantity = typeof e.quantity === 'string' ? e.quantity.trim() : ''
      const added = typeof e.added === 'string' ? e.added.trim() : ''
      const paragraph = typeof e.paragraph === 'string' ? e.paragraph.trim() : ''
      const no = Number(e.no)
      // 段号要在范围内；补进去的话要带着这个数量，不能太长（借机加戏）；补好的段里要有这句话
      if (!todo.includes(quantity) || !added.includes(quantity) || added.length > 120) {
        if (todo.includes(quantity)) rejected.push(quantity)
        continue
      }
      if (!Number.isInteger(no) || no < 1 || no > paragraphs.length) {
        rejected.push(quantity)
        continue
      }
      if (!paragraph.includes(added) || added.length >= paragraph.length) {
        rejected.push(quantity)
        continue
      }
      // 这一轮里同一段已经有别的数量补进去了：在这一轮补过的版本上继续核对
      const before = next.get(no) || paragraphs[no - 1]
      // 把这句话从补好的段里去掉，剩下的必须和原来的那一段一样（只差空白不算）
      const rest = paragraph.replace(added, '').replace(/\s/g, '')
      if (rest !== before.replace(/\s/g, '')) {
        rejected.push(quantity)
        continue
      }
      // 补进去的内容这一段里已经有了：不采用
      if (repeatsExisting(added, before)) {
        rejected.push(quantity)
        continue
      }
      next.set(no, paragraph)
    }
    if (!next.size) {
      note = ''
      continue
    }
    for (const [no, paragraph] of next) changes.set(no, paragraph)
    // 下一遍在补过的段落上继续
    for (const [no, paragraph] of next) paragraphs[no - 1] = paragraph
    todo = rejected
    note = rejected.length
      ? `- 上一次补这几处时没有采用：${rejected.join('、')}。原因：补进去的话和那一段已有的内容重复了，或者改动了别的文字。这一次只补带着数量的最短的半句话。`
      : ''
  }
  if (!changes.size) return ''
  const text = cleanNovelText(paragraphs.join('\n\n'), 0)
  // 补完必须真的多了数量，而且不能借机把篇幅拉回原样
  if (text && missingQuantities(original, text).length < missing.length && countChars(text) < countChars(original)) return text
  return ''
}

/**
 * 把偏长的一章压回字数范围：保留全部节拍和结尾钩子，只删重复和闲笔。
 *
 * 写完正文时用，自动修改之后也用。自动修改多半是补一句解释，每改一轮都可能变长，
 * 实测一章从 2694 字改到 3059 字，所以改完之后要看一眼篇幅，超了再压一次
 *
 * 一次压不到位就再压一次（最多两次）。实测 glm-5.4 写的 3106 字，第一次压到 2760 字，还是超了。
 * 两次都压不进范围、而篇幅确实变短了，就采用压得最短的那一版；完全没有变短就不采用。
 * 返回压缩后的正文；没有可采用的压缩结果时返回空字符串
 */
export async function condenseToRange(
  book: Book,
  chapterNo: number,
  goal: string,
  beats: string[],
  content: string,
  opts: { finale?: boolean; signal?: AbortSignal; onPhase?: (phase: string, message: string) => void; reason?: string } = {}
): Promise<string> {
  const settings = loadSettings()
  const range = chapterWordRange(book.wordsPerChapter)
  const written = countChars(content)
  // 和写作、审校看到的是同一批设定：硬设定、能力体系、世界观。实测压缩时没有带上设定，模型把一条线索改了意思
  // （"十一个签名都是郑安"被改成"七八个不同的名字"），所以把设定交给它，并在指令里要求事实一字不改
  const rules = bibleRepo
    .list(book.id)
    .filter((b) => b.locked || b.kind === 'rule' || b.kind === 'power' || b.kind === 'world')
    .map((b) => `【${b.name}】${b.content}`)
    .join('\n')
    .slice(0, 6000)
  opts.onPhase?.('condense', `${opts.reason || `正文偏长（${written} 字）`}，压缩中`)
  let best = content
  for (let round = 0; round < 2; round++) {
    try {
      const squeezed = await chatStream(
        settings.model,
        [
          {
            role: 'system',
            content: `${P.writerSystem(book.styleProfile, book.wordsPerChapter, opts.finale, chapterNo)}\n\n${P.condenseChapterSystem(range.min, range.max, round > 0)}`
          },
          { role: 'user', content: P.condenseChapterUserPrompt(goal, beats, best, rules) }
        ],
        {
          purpose: 'writer',
          temperature: settings.model.temperature,
          // 压缩途中不把生成的文字当作这一章的正文：中断时保留的是原来写好的整章
          signal: opts.signal
        }
      )
      const text = cleanNovelText(squeezed.content, chapterNo)
      const len = countChars(text)
      if (text && len >= range.min * 0.95 && len <= range.max * 1.1) {
        const missing = missingQuantities(content, text)
        const restored = missing.length ? await restoreQuantities(settings.model, content, text, missing, opts.signal) : ''
        if (restored) opts.onPhase?.('condense', `压缩稿少了 ${missing.length} 处数量信息（如 ${missing[0]}），已补回`)
        opts.onPhase?.('condense', `已压缩到 ${len} 字`)
        return restored || text
      }
      if (text && len < countChars(best) && len >= range.min * 0.95) {
        // 压短了但还偏长：记下这一版，还有机会就再压一次
        best = text
        if (round < 1) opts.onPhase?.('condense', `第 ${round + 1} 次压缩到 ${len} 字，还是偏长，再压一次`)
        continue
      }
      opts.onPhase?.('condense-failed', `第 ${round + 1} 次压缩后的篇幅不合适（${len} 字），没有采用`)
      break
    } catch (err) {
      if (opts.signal?.aborted) throw err
      opts.onPhase?.('condense-failed', `压缩未完成：${(err as Error).message}，保留原来的正文`)
      break
    }
  }
  if (best && best !== content) {
    // 两次都没压进范围，但已经明显变短：采用最短的那一版，总比原来超得很多强
    const missing = missingQuantities(content, best)
    const restored = missing.length ? await restoreQuantities(settings.model, content, best, missing, opts.signal) : ''
    if (restored) opts.onPhase?.('condense', `压缩稿少了 ${missing.length} 处数量信息（如 ${missing[0]}），已补回`)
    opts.onPhase?.('condense', `两次压缩后为 ${countChars(restored || best)} 字，仍略高于 ${range.max} 字，已采用压缩后的版本`)
    return restored || best
  }
  return ''
}

export async function writeChapter(opts: WriteOptions): Promise<WriteResult>{
  const settings = loadSettings()
  const book = bookRepo.get(opts.bookId)
  if (!book) throw new Error('书籍不存在')

  if (book.workType === 'short') return writeShortStory(book, opts)

  const chapterNo = opts.chapterNo || pickChapterNo(opts.bookId)
  opts.onPhase?.('outline', `准备第 ${chapterNo} 章细纲`)

  // 1) 细纲：没有就先生成
  let outline = outlineRepo.chapters(opts.bookId).find((o) => o.seq === chapterNo)
  if (!outline) {
    await generateChapterOutlines(opts.bookId, chapterNo, 5)
    outline = outlineRepo.chapters(opts.bookId).find((o) => o.seq === chapterNo)
  }
  // 1.5) 动笔之前先让细纲对照一遍核心设定。细纲里安排了和硬设定冲突的情节时，照着写出来一定会被审校指出，
  // 而修稿只能在正文里改几个字，改不动细纲里的安排（实测：细纲安排主角刚接下执念当晚就整夜听见遗言循环，
  // 设定里遗言循环是逾期七天的惩罚）。有冲突就先把细纲的那一条改掉，再照改过的细纲写
  if (outline && opts.outlineCheck !== false) {
    opts.onPhase?.('outline', `核对第 ${chapterNo} 章细纲和设定有没有冲突`)
    const checked = await checkOutlineAgainstRules(book, chapterNo, outline.goal, outline.beats, opts.signal)
    if (checked.notes.length) {
      outline = { ...outline, goal: checked.goal, beats: checked.beats }
      outlineRepo.upsertChapter(outline)
      for (const note of checked.notes) opts.onPhase?.('outline', `写之前改了细纲：${note}`)
    }
  }
  const chapterTitle = outline?.title || `第${chapterNo}章`
  const beats = outline?.beats || []
  const goal = outline?.goal || ''

  // 2) 上下文
  opts.onPhase?.('context', '编排分层记忆上下文')
  const pack = await buildChapterContext({
    book,
    chapterNo,
    chapterTitle,
    outline: goal,
    beats
  })
  const prev = chapterRepo.getByNo(opts.bookId, chapterNo - 1)
  const userPrompt = P.chapterUserPrompt({
    book,
    chapterNo,
    chapterTitle,
    outline: goal,
    beats,
    contextBlocks: pack.blocks.map((b) => ({ label: b.label, content: b.content })),
    previousTail: prev?.content ? prev.content.slice(-700) : '',
    avoid: opts.avoid
  })

  // 3) 生成正文
  opts.onPhase?.('writing', `正在写第 ${chapterNo} 章（已注入 ${pack.blocks.length} 层记忆，约 ${pack.estimatedTokens} tokens）`)
  const res = await chatStream(
    settings.model,
    [
      { role: 'system', content: P.writerSystem(book.styleProfile, book.wordsPerChapter, opts.finale, chapterNo) },
      { role: 'user', content: userPrompt }
    ],
    {
      purpose: 'writer',
      temperature: settings.model.temperature,
      onDelta: opts.onDelta,
      signal: opts.signal
    }
  )

  let content = cleanNovelText(res.content, chapterNo)
  if (!content) throw new LlmError('生成为空，请检查模型配置')

  // 4) 篇幅不足时补写一次（只补一次，避免无限循环）
  const target = book.wordsPerChapter
  const range = chapterWordRange(target)
  // 短于字数范围的下限就补写（一章 2000~2500 字最合适，下限是 2000）。
  // 以前按目标的 80% 算（1760 字），写出一千七八百字的章也会直接放过
  if (content.length < range.min) {
    opts.onPhase?.('extend', `正文偏短（${content.length} 字，少于 ${range.min} 字），补写中`)
    try {
      const ext = await chatStream(
        settings.model,
        [
          {
            role: 'system',
            content: `${P.writerSystem(book.styleProfile, book.wordsPerChapter, opts.finale, chapterNo)}\n\n你已经写了本章前半部分，现在紧接着往下写，直到把本章节拍全部完成。不要重复已写内容，不要重新开头。`
          },
          {
            role: 'user',
            content: `【本章任务】${goal}\n【节拍】${beats.join('；')}\n【已写内容（末尾）】\n${content.slice(-1200)}\n\n请直接续写后文。`
          }
        ],
        {
          purpose: 'writer',
          temperature: settings.model.temperature,
          signal: opts.signal,
          onDelta: opts.onDelta
        }
      )
      const more = cleanNovelText(ext.content, chapterNo)
      if (more && !content.endsWith(more.slice(0, 20))) content = `${content}\n\n${more}`
    } catch (err) {
      console.warn('[writer] 补写失败，保留当前正文', err)
      opts.onPhase?.('extend-failed', `补写未成功（${content.length}/${target} 字），保留现有正文`)
    }
  }
  if (content.length < target * 0.6) {
    opts.onPhase?.('short', `正文偏短：${content.length} 字（目标 ${target}）`)
  }
  // 写超了也要管：一章 2000~2500 字最合适，超过上限一截就压缩（见 condenseToRange）
  if (isOverLong(content, book)) {
    const squeezed = await condenseToRange(book, chapterNo, goal, beats, content, {
      finale: opts.finale,
      signal: opts.signal,
      onPhase: opts.onPhase,
      reason: `正文偏长（${countChars(content)} 字，超过 ${chapterWordRange(book.wordsPerChapter).max} 字）`
    })
    if (squeezed) content = squeezed
  }

  // 5) 落库
  const { volumeNo } = volumeOfChapter(opts.bookId, chapterNo)
  let chapter = chapterRepo.upsert({
    bookId: opts.bookId,
    chapterNo,
    volumeNo,
    title: chapterTitle,
    outline: [goal, ...beats.map((b, i) => `${i + 1}. ${b}`)].join('\n'),
    content,
    status: 'drafted'
  })
  outlineRepo.setStatus(opts.bookId, 'chapter', chapterNo, 'done')

  // 6) 记忆固化 + 7) 审校
  const reviewed = await reviewAndPersist(book, chapter.id, pack.factsDigest, opts)
  bookRepo.touch(book.id)
  return reviewed
}

/**
 * 写完正文之后还要做几道工序。每道工序都要等模型想完才有结果，期间窗口里没有新文字，
 * 所以进度里带上"第几步/共几步"，让人知道还要等多久。
 */
const STEP_LABELS: Record<string, string> = {
  memory: '记录本章内容',
  review: '审校',
  fix: '修稿',
  deai: '去掉 AI 味'
}

/**
 * 某个工序排第几步、一共几步。
 * 修稿只在审出问题时才做，所以总数在审校结束前按 3 步算，审出问题后按 4 步算，
 * 这样显示出来的步数始终是连着的。
 */
export function stepLabel(phase: string, hasFix = false): string {
  // 工序的先后：去 AI 味排最前面（它要重写整章的表达，放在审校之后会改出新的问题）
  const order = hasFix ? ['deai', 'memory', 'review', 'fix'] : ['deai', 'memory', 'review']
  const index = order.findIndex((p) => phase === p || phase.startsWith(p + '-'))
  if (index < 0) return ''
  return `第 ${index + 1} 步/共 ${order.length} 步：${STEP_LABELS[phase.replace(/-.*$/, '')]}`
}

/** 记忆固化 + 审校 + 可选修稿（长篇小说与短故事共用） */
async function reviewAndPersist(
  book: Book,
  chapterId: string,
  factsDigest: string,
  opts: WriteOptions
): Promise<WriteResult> {
  const settings = loadSettings()
  let chapter = chapterRepo.get(chapterId)
  if (!chapter) throw new Error('章节不存在')
  const chapterNo = chapter.chapterNo

  // 先确认这一章的结尾是写完的。写正文时只看字数够不够，正文可能停在了半截而字数是够的；
  // 整章审校对"没有写完"又不总是看得出来，所以在这里单独检查一遍，没写完就接着写完。
  // 放在生成摘要之前：摘要是按正文写的，要在正文完整之后再写
  opts.onPhase?.('ending', '正在确认结尾是否完整…')
  try {
    const ending = await ensureChapterEnding(book, chapter, chapter.content, opts.signal)
    if (ending.content !== chapter.content) {
      chapter = chapterRepo.upsert({
        bookId: book.id,
        chapterNo,
        volumeNo: chapter.volumeNo,
        title: chapter.title,
        outline: chapter.outline,
        content: ending.content,
        status: chapter.status === 'published' ? 'published' : chapter.status
      })
      opts.onPhase?.('ending', ending.note)
    }
  } catch (err) {
    if (opts.signal?.aborted) throw err
    // 确认结尾这一步没完成：不影响已经写好的正文，后面的工序照常进行
    opts.onPhase?.('ending-failed', `确认结尾未完成：${(err as Error).message}`)
  }

  // 先去 AI 味，再记摘要、审校、修稿。去 AI 味会把整章的表达重写一遍：放在审校之后，它会改出新的前后不一致
  // （实测把"先取了钱"这类衔接改没了，审校改好的地方也可能被改回去），而这时已经没人再审了。
  // 放在前面，审校和修稿看到的就是最终的文字。只改表达不改情节，原稿会备份，随时可以恢复。失败不影响已经写好的正文
  if (opts.autoDeAi ?? settings.writing.autoDeAi) {
    opts.onPhase?.('deai', stepLabel('deai'))
    try {
      const result = await deAiRewrite(chapter.content)
      if (result.changed && result.text.trim()) {
        // 先备份原稿，再覆盖（和手动去 AI 味一样，可以在章节列表里恢复）
        deaiRepo.backup({
          bookId: chapter.bookId,
          chapterId: chapter.id,
          chapterNo: chapter.chapterNo,
          content: chapter.content
        })
        chapter = chapterRepo.upsert({
          bookId: chapter.bookId,
          chapterNo: chapter.chapterNo,
          volumeNo: chapter.volumeNo,
          title: chapter.title,
          content: result.text,
          status: chapter.status === 'published' ? 'published' : chapter.status
        })
        deaiRepo.mark(chapter.bookId, chapter.id)
      }
    } catch (err) {
      // 去 AI 味失败不中断写作：原正文已保存，之后可以在章节列表里手动去 AI 味
      opts.onPhase?.('deai-failed', `第 ${chapter.chapterNo} 章自动去 AI 味未完成，已保留原正文。`)
      console.warn('[writer] 自动去 AI 味失败', err)
    }
  }

  opts.onPhase?.('memory', `${stepLabel('memory')}：${book.workType === 'short' ? '生成故事摘要与状态更新' : '生成本章摘要与状态更新'}`)
  // 把已有的未回收伏笔告诉摘要模型：它会沿用已有的名字，不会把同一件事换个说法再登记一遍
  const digest = await summarizeChapter(
    chapterNo,
    chapter.title,
    chapter.content,
    foreshadowRepo.open(book.id).map((f) => f.name),
    book.id
  )
  await persistDigest(book, chapterId, chapterNo, digest)
  chapter = chapterRepo.get(chapterId)!

  let issues: ConsistencyIssue[] = []
  // 审校环节没有完成（请求失败或模型返回无效结果），章节保持「待审校」
  let reviewFailed = false
  const autoReview = opts.autoReview ?? settings.writing.autoReview
  const doConsistency = opts.consistencyCheck ?? settings.writing.consistencyCheck
  if (autoReview || doConsistency) {
    opts.onPhase?.('review', `${stepLabel('review')}：一致性审校`)
    // 审校失败不中断写作：正文和摘要都已落库，只记录警告。连续写作收尾时会自动补审。
    issues = await checkConsistency(chapter.content, factsDigest, book.workType, chapterNo, (message) => {
      reviewFailed = true
      opts.onPhase?.('review-failed', message)
      memoryRepo.add(book.id, 'review', message, 2)
    }, undefined, book.id)
    const serious = issues.filter((i) => i.severity !== 'low')
    if (serious.length) {
      const label = book.workType === 'short' ? '短故事' : `第${chapterNo}章`
      memoryRepo.add(book.id, 'review', `${label}审校：${serious.map((i) => i.description).join('；')}`, 2)
    }
    // 自动修稿覆盖所有等级的问题，低等级的小毛病也改掉：
    // 不留"问题未解决"的章节，才算写完能直接发布
    const fixable = issues
    if (autoReview && fixable.length) {
      opts.onPhase?.(
        'fix',
        `${stepLabel('fix', true)}（发现 ${fixable.length} 个问题，其中严重 ${issues.filter((i) => i.severity === 'high').length} 个）`
      )
      try {
        const fixed = await fixChapter(chapter.content, fixable)
        if (fixed && fixed !== chapter.content) {
          chapter = chapterRepo.upsert({
            bookId: book.id,
            chapterNo,
            volumeNo: chapter.volumeNo,
            title: chapter.title,
            content: fixed,
            status: chapter.status === 'published' ? 'published' : 'drafted'
          })
          // 修过的正文要再审一遍才算审校过，所以不打"已审校"，留给收尾补审来复审
          const newDigest = await summarizeChapter(
            chapterNo,
            chapter.title,
            fixed,
            foreshadowRepo.open(book.id).map((f) => f.name),
            book.id
          )
          await persistDigest(book, chapter.id, chapterNo, newDigest)
          chapter = chapterRepo.get(chapter.id)!
        }
      } catch (err) {
        // 修稿失败同样不中断写作：原正文已保存，章节保持「待审校」
        const message = `第 ${chapterNo} 章自动修稿未完成，已保留原正文。${(err as Error).message}`
        opts.onPhase?.('fix-failed', message)
        memoryRepo.add(book.id, 'review', message, 2)
      }
    } else if (!reviewFailed) {
      // 审校完成且没有需要修的问题
      chapterRepo.markReviewed(chapter.id)
      chapter = chapterRepo.get(chapter.id)!
    }
  }

  // 去 AI 味已经挪到审校之前（见上），这里不再做
  return { chapter, issues, reviewFailed }
}

/**
 * 短故事：一次性写完整篇（不分章、不拆卷、不留连载钩子）
 */
async function writeShortStory(book: Book, opts: WriteOptions): Promise<WriteResult> {
  const settings = loadSettings()
  const chapterNo = 1

  opts.onPhase?.('outline', '准备故事结构')
  let structure = outlineRepo.chapters(book.id).find((o) => o.seq === 1)
  if (!structure) {
    await generateShortStructure(book.id)
    structure = outlineRepo.chapters(book.id).find((o) => o.seq === 1)
  }
  const goal = structure?.goal || ''
  const beats = structure?.beats || []

  opts.onPhase?.('context', '编排人物与设定上下文')
  const pack = await buildChapterContext({
    book,
    chapterNo,
    chapterTitle: book.title,
    outline: goal,
    beats
  })
  const userPrompt = P.shortStoryUserPrompt({
    book,
    structure: { goal, beats },
    blocks: pack.blocks.map((b) => ({ label: b.label, content: b.content }))
  })

  const target = Math.max(1500, book.wordsPerChapter)
  opts.onPhase?.('writing', `正在写完整篇（目标 ${target} 字）`)
  const res = await chatStream(
    settings.model,
    [
      { role: 'system', content: P.shortStorySystem(book.styleProfile, target) },
      { role: 'user', content: userPrompt }
    ],
    {
      purpose: 'writer',
      temperature: settings.model.temperature,
      onDelta: opts.onDelta,
      signal: opts.signal
    }
  )

  let content = cleanNovelText(res.content, 1)
  if (!content) throw new LlmError('生成为空，请检查模型配置')

  // 篇幅不足时补写一次，要求推进到结局
  if (content.length < target * 0.85) {
    opts.onPhase?.('extend', `正文偏短（${content.length} 字），补写中`)
    try {
      const ext = await chatStream(
        settings.model,
        [
          {
            role: 'system',
            content: `${P.shortStorySystem(book.styleProfile, target)}\n\n你已经写了故事的前半部分，现在接着写完后半部分，并给出完整结局。不要重复已写内容，不要重新开头。`
          },
          {
            role: 'user',
            content: `【故事结构】${goal}\n【已写内容（末尾）】\n${content.slice(-1200)}\n\n请直接续写至结局。`
          }
        ],
        {
          purpose: 'writer',
          temperature: settings.model.temperature,
          onDelta: opts.onDelta,
          signal: opts.signal
        }
      )
      const more = cleanNovelText(ext.content, 1)
      if (more && !content.endsWith(more.slice(0, 20))) content = `${content}\n\n${more}`
    } catch (err) {
      console.warn('[writer] 短故事补写失败', err)
      opts.onPhase?.('extend-failed', `补写未成功（${content.length}/${target} 字），保留现有正文`)
    }
  }

  const chapter = chapterRepo.upsert({
    bookId: book.id,
    chapterNo: 1,
    volumeNo: 1,
    title: book.title,
    outline: [goal, ...beats.map((b, i) => `${i + 1}. ${b}`)].join('\n'),
    content,
    status: 'drafted'
  })
  outlineRepo.setStatus(book.id, 'chapter', 1, 'done')

  const reviewed = await reviewAndPersist(book, chapter.id, pack.factsDigest, opts)
  // 只有字数达到目标的 85% 才标记「已完成」；
  // 否则保留 writing 状态，让用户知道这是残篇，可以重写。
  const finalWords = chapterRepo.get(chapter.id)?.wordCount || 0
  const doneEnough = finalWords >= target * 0.85
  bookRepo.update(book.id, { status: doneEnough ? 'completed' : 'writing' })
  if (!doneEnough) {
    opts.onPhase?.('short', `字数不足（${finalWords}/${target}），已保留为草稿，可重写`)
  }
  bookRepo.touch(book.id)
  return reviewed
}

/**
 * 仅重写正文（沿用现有细纲）。
 * 先生成、成功后再替换旧正文：请求失败或用户中断时，原章节内容保持不变，
 * 不会出现"点重写 -> 网络抖动 -> 整章变空"的丢稿。
 */
export async function rewriteChapter(
  bookId: string,
  chapterNo: number,
  opts: Omit<WriteOptions, 'bookId' | 'chapterNo'>
): Promise<Chapter> {
  const existing = chapterRepo.getByNo(bookId, chapterNo)
  const backup = existing
    ? { title: existing.title, content: existing.content, status: existing.status, summary: existing.summary }
    : null
  const { chapter } = await writeChapter({ ...opts, bookId, chapterNo })
  if (!chapter.content.trim() && backup && backup.content.trim()) {
    chapterRepo.update(chapter.id, {
      title: backup.title,
      content: backup.content,
      status: backup.status,
      summary: backup.summary
    } as never)
    throw new Error('重写未产出正文，已保留原稿')
  }
  return chapter
}

export function nextChapterNo(book: Book): number {
  return pickChapterNo(book.id)
}
