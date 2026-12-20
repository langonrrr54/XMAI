/**
 * 软件自己查正文里的排版与文风硬伤。
 *
 * 来源：番茄官方作家课堂《投稿前必查：告别"文风呆板"和"错误排版"》的自查项。
 * 这几项不用靠模型判断：破折号多少处、有没有装饰符号、是不是混了英文标点、
 * 段落有没有几百字、段尾是不是停在一句话中间——直接从正文里数出来，模型审校漏了也能兜住。
 * 都是低等级问题，会被自动修稿流程一起交给修稿模型改掉。
 */
import type { ConsistencyIssue } from '@shared/types'

export interface FormatFinding extends ConsistencyIssue {
  /** 用来和审校模型报过的同类问题比对（模型已经报过同一类就不再重复列） */
  match: string
}

const CN = '\u4e00-\u9fff'
/** 破折号（一个或多个连着的—） */
const DASH = /—+/g
/** 当装饰用的非常规符号 */
const SYMBOLS = /[△▲★☆♥♡♛♚♜♞√✓✔☑☒※◆◇■□○●◎¤§¶♠♣♦♨✿❀]/g
/** 紧挨汉字用的英文半角标点（不算数字里的小数点，因为两边要有汉字） */
const ASCII_PUNCT = new RegExp(`[${CN}][,.;:!?]|[,.;:!?][${CN}]`, 'g')
/** 两个汉字之间夹了空格（用前瞻数每一处，连着的"他 说 要 去"才算得出 3 处） */
const CJK_SPACE = new RegExp(`[${CN}](?=[ \\t]+[${CN}])`, 'g')

const flatLen = (s: string): number => s.replace(/\s/g, '').length
const clip = (s: string, n = 30): string => (s.length > n ? `${s.slice(0, n)}…` : s)

/**
 * 查一遍正文。返回发现的问题（等级都是 low）。
 * 每条的 match 是正则：审校模型的清单里已经有同类说法时，调用方据此去重
 */
export function formatIssues(content: string): FormatFinding[] {
  const text = String(content || '')
  if (!text.trim()) return []
  // 这些是按"一整章"来查的（段落长度、章末是否收住）：太短的片段（测试用的小段文字、预览）不查
  if (flatLen(text) < 800) return []
  const out: FormatFinding[] = []
  const add = (description: string, evidence: string, suggestion: string, match: string): void => {
    out.push({ type: 'style', severity: 'low', description, evidence, suggestion, match })
  }

  // 1. 破折号不断：一章里到处是"——"，行文断断续续
  const dashes = text.match(DASH) || []
  if (dashes.length >= 8) {
    const line = text.split('\n').find((l) => /—/.test(l)) || ''
    add(
      `标点：破折号用得太多（全章 ${dashes.length} 处）。番茄官方自查：破折号不断，行文断断续续`,
      clip(line.trim(), 40),
      '把大部分破折号改成逗号或句号，只在真正需要补充说明或语气突转时保留',
      '破折号'
    )
  }

  // 2. 装饰性符号当标点用
  const syms = text.match(SYMBOLS) || []
  if (syms.length >= 2) {
    const uniq = [...new Set(syms)].slice(0, 6).join(' ')
    add(
      `排版：正文里用了 ${syms.length} 处装饰性符号（${uniq}），官方只允许常规中文标点`,
      clip(text.split('\n').find((l) => SYMBOLS.test(l))?.trim() || '', 40),
      '删掉这些装饰性符号，用文字和正常标点表达；分隔线全章统一',
      '装饰性符号|特殊符号|非常规符号'
    )
  }

  // 3. 中文里混用英文半角标点
  const ascii = text.match(ASCII_PUNCT) || []
  if (ascii.length >= 3) {
    add(
      `标点：中文里混用了 ${ascii.length} 处英文半角标点（如「${ascii[0]}」）`,
      clip(ascii.slice(0, 8).join(' '), 40),
      '统一改成中文全角标点，不要在句子中间随意敲空格',
      '英文标点|半角|全角'
    )
  }

  // 4. 中文句子中间夹空格
  const spaces = text.match(CJK_SPACE) || []
  if (spaces.length >= 3) {
    add(
      `排版：中文句子里夹了 ${spaces.length} 处多余的空格`,
      clip(spaces.slice(0, 6).join('、'), 40),
      '删掉汉字之间随意敲的空格',
      '空格'
    )
  }

  const paragraphs = text
    .split(/\n+/)
    .map((p) => p.trim())
    .filter(Boolean)

  // 5. 段落过长：整章不分段或单段几百字
  const longParas = paragraphs.filter((p) => flatLen(p) > 280)
  if (longParas.length) {
    const longest = longParas.reduce((a, b) => (flatLen(a) >= flatLen(b) ? a : b))
    add(
      `排版：有 ${longParas.length} 个段落太长（最长 ${flatLen(longest)} 字），手机上要翻半天`,
      clip(longest, 36),
      '在语气、画面或重点变化的地方分段，每段三到五行',
      '段落.{0,6}(太长|过长)|长段落|一段.{0,4}太长'
    )
  }

  // 6. 乱分行：段尾是逗号、顿号、冒号、分号——一句话被换行拆开了。
  // 人物的话说到一半被别人打断、这一段以引号结尾（"掌门，律法白纸黑字，"）是有意的写法，不算乱分行
  const interruptedSpeech = /[，,、：:；;][”"」』]+[”"」』]*$/
  const broken = paragraphs.filter((p) => /[，,、：:；;]$/.test(p) && !interruptedSpeech.test(p))
  if (broken.length) {
    add(
      `排版：有 ${broken.length} 段停在一句话中间（段尾是逗号、顿号、冒号或分号），句子被换行拆开了`,
      clip(broken[0], 36),
      '把被换行拆开的半句话并回同一段，一句话完整地放在同一段里',
      '换行|分行|拆开|停在半句'
    )
  }

  // 7. 乱分章：本章最后一段停在一句话中间
  const last = paragraphs[paragraphs.length - 1] || ''
  if (last && !/[。！？…!?~～”"」』）)】》]\s*$/.test(last)) {
    add(
      '排版：本章最后一段停在一句话中间（章末没有收成完整的句子）。番茄官方自查：不要在句子没说完时强行分章',
      clip(last, 36),
      '把最后一句写完再结束本章，不要把一句话拆到下一章',
      '没有写完|没写完|停在半句|乱分章|戛然而止|截断'
    )
  }

  // 8. 固定句式反复出现："不是……而是……"一章里用很多次
  const patterns = text.match(/不是[^。！？\n]{0,24}而是/g) || []
  if (patterns.length >= 3) {
    add(
      `文风：固定句式「不是……而是……」全章出现了 ${patterns.length} 次，句式太整齐（官方自查：句式过度工整）`,
      clip(patterns[0] ?? '', 30),
      '把其中大部分换成直接陈述或别的说法，不要反复用同一个关联词句式',
      '不是.{0,6}而是|句式.{0,4}(重复|工整|整齐)|排比'
    )
  }

  return out
}
