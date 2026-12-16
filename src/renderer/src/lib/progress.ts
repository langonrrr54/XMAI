/**
 * 写作进度：把"写到哪了"换算成 0~100 的百分比。
 *
 * 以前只按"已经写完几章"算：一次写 3 章时，写第 1 章的二十多分钟里进度一直是 0%，
 * 写完才跳到 33%。现在把正在写的那一章也算进去，按它走到哪一步来算，所以进度会一直往前走。
 */
import type { PipelineStatus } from '@shared/types'

/** 一章里每道工序做完时，这一章完成多少（0~1） */
const STEP_DONE: Record<string, number> = {
  'outline': 0.03,
  'context': 0.05,
  'writing': 0.6,
  'extend': 0.6,
  'extend-failed': 0.6,
  // 写超了字数时的压缩（保留全部节拍和结尾）
  'condense': 0.6,
  'condense-failed': 0.6,
  'short': 0.6,
  // 写完正文后先确认结尾是完整的（没写完就接着写完），再去 AI 味、记摘要、审校、修稿
  'ending': 0.66,
  'ending-failed': 0.66,
  'deai': 0.72,
  'deai-failed': 0.72,
  'memory': 0.78,
  'review': 0.9,
  'review-failed': 0.9,
  'fix': 0.95,
  'fix-failed': 0.95
}

/** 正在写一章正文时，这一章完成多少（0~1）：从准备结束的地方，按已写出的字数走到正文写完 */
function textStep(streamedChars: number, wordsPerChapter: number): number {
  const expected = Math.max(1, wordsPerChapter)
  const written = Math.max(0, Math.min(streamedChars / expected, 1))
  return STEP_DONE.context + (STEP_DONE.writing - STEP_DONE.context) * written
}

/**
 * @param status 写作状态：已完成几章、正在写哪道工序
 * @param streamedChars 正在写的这一章已经写出的字数（写正文时才有）
 * @param wordsPerChapter 这一章的目标字数
 */
export function writingPercent(
  status: Pick<PipelineStatus, 'done' | 'total' | 'phase'>,
  streamedChars = 0,
  wordsPerChapter = 2200
): number {
  const total = Math.max(1, status.total || 1)
  const done = Math.max(0, Math.min(status.done || 0, total))
  // 全部写完：100%。最后一步做完时章节还没有计入"已完成"，所以按它的下一步算
  const finished = done >= total || status.phase === 'done'
  if (finished) return 100
  // 正在写的是第 done + 1 章（从 0 数是 done）。它走到哪了：按工序算，写正文时再按已写出的字数细分
  const step = status.phase === 'writing' ? textStep(streamedChars, wordsPerChapter) : (STEP_DONE[status.phase] ?? 0)
  return Math.max(0, Math.min(99, Math.round(((done + step) / total) * 100)))
}
