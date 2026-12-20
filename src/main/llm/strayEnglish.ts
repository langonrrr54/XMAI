import type { ConsistencyIssue } from '@shared/types'

/**
 * 中文里夹着的英文词。字母要连续两个以上才算一个词，单个字母多半是编号或量词（J 字头、X 光）；
 * 后面不能紧跟数字或连字符（避免把 DNA、H2O、J-217 这类编号当成夹进去的词）
 */
const STRAY_ENGLISH = /[A-Za-z]{2,}(?![0-9-])/g

/** 常见的缩写和专有名词，不算夹了英文词。"vs"不算在内：中文里应写"甲对乙""甲与乙的冲突" */
const KEEP_ENGLISH = /^(dna|gps|usb|cpu|gpu|ai|app|vip|ceo|cto|cfo|nba|cba|kpi|hr|it|id|ip|ok|etc|no|yes|hi|hello|sorry|boss|siri|wifi|http|www|com|cn|tv|pc|pdf|word|excel|ppt|qq|微信|nb|yyds|cp|ab|abc|bcd|html|css|js|ts|api|url|ufo|fbi|cia|gdp|cpi|pm|am|mm|cm|km|kg|ml|gb|tb|mb|kb)$/

/**
 * 一段文字里夹着的英文词。返回去重后的列表（保留原来的大小写），没有时返回空数组
 */
export function strayEnglishWords(text: string): string[] {
  const found: string[] = []
  for (const word of String(text || '').match(STRAY_ENGLISH) || []) {
    if (KEEP_ENGLISH.test(word.toLowerCase())) continue
    if (!found.includes(word)) found.push(word)
  }
  return found
}

/** 一段文字里有没有夹着英文词 */
export function hasStrayEnglish(text: string): boolean {
  return strayEnglishWords(text).length > 0
}

/**
 * 把一段文字按行拆开，返回其中夹着英文词的那些行（去掉了首尾空白）。
 * 只把这些行交给模型改写，改完后按原样放回去，其余行不动
 */
export function linesWithStrayEnglish(text: string): string[] {
  return String(text || '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && hasStrayEnglish(line))
}

/**
 * 模型改写回来的结果能不能用：条数要和交出去的行数一样多，而且每一行都不再夹英文词。
 * 有一行不合格就整个不用（宁可留着几个英文词，也不能把大纲改乱）
 */
export function rewrittenLinesUsable(original: string[], rewritten: unknown): rewritten is string[] {
  if (!Array.isArray(rewritten) || rewritten.length !== original.length) return false
  return rewritten.every((line) => typeof line === 'string' && line.trim().length > 0 && !hasStrayEnglish(line))
}

/**
 * 大纲或设定里夹了英文词时的处理结果：处理后的文字，以及有没有改动
 */
export interface StrayEnglishFix {
  text: string
  changed: boolean
  /** 交出去改写的行数 */
  lines: number
}

/**
 * 把改写好的行放回原来的位置：原来第几行夹着英文词，就用改写结果的第几句替换它。
 * 交出去的行和改回来的行数量不一致时返回 null
 */
export function placeRewrittenLines(text: string, rewritten: string[]): string | null {
  const original = linesWithStrayEnglish(text)
  if (!rewrittenLinesUsable(original, rewritten)) return null
  let at = 0
  return String(text || '')
    .split('\n')
    .map((line) => {
      if (!line.trim() || !hasStrayEnglish(line)) return line
      const replacement = rewritten[at++]
      // 保留原来的缩进
      const indent = /^\s*/.exec(line)?.[0] || ''
      return indent + replacement.trim()
    })
    .join('\n')
}

/** 审校用的问题描述（交给自动修稿）：正文里夹了英文词 */
export function strayEnglishIssue(text: string): ConsistencyIssue | null {
  const words = strayEnglishWords(text)
  if (!words.length) return null
  return {
    type: 'style',
    severity: 'low',
    description: `文字：正文里夹着英文词（${words.slice(0, 5).join('、')}${words.length > 5 ? '等' : ''}），这是一部中文小说，读者会出戏`,
    evidence: words[0],
    suggestion: '把英文词换成意思相同、符合上下文的中文说法'
  }
}

export type { ConsistencyIssue }
