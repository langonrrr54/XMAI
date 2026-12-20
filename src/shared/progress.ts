import type { PipelineStatus } from './types'

/** 将写作阶段和当前章节的流式字数换算成整体进度。 */
const STEP_DONE: Record<string, number> = {
  outline: 0.03,
  context: 0.05,
  writing: 0.6,
  extend: 0.6,
  'extend-failed': 0.6,
  condense: 0.6,
  'condense-failed': 0.6,
  short: 0.6,
  ending: 0.66,
  'ending-failed': 0.66,
  deai: 0.72,
  'deai-failed': 0.72,
  memory: 0.78,
  review: 0.9,
  'review-failed': 0.9,
  fix: 0.95,
  'fix-failed': 0.95
}

function textStep(streamedChars: number, wordsPerChapter: number): number {
  const expected = Math.max(1, wordsPerChapter)
  const written = Math.max(0, Math.min(streamedChars / expected, 1))
  return 0.05 + (0.6 - 0.05) * written
}

export function writingPercent(
  status: Pick<PipelineStatus, 'done' | 'total' | 'phase'>,
  streamedChars = 0,
  wordsPerChapter = 2200
): number {
  const total = Math.max(1, status.total || 1)
  const done = Math.max(0, Math.min(status.done || 0, total))
  if (done >= total || status.phase === 'done') return 100
  const step = status.phase === 'writing' ? textStep(streamedChars, wordsPerChapter) : (STEP_DONE[status.phase] ?? 0)
  return Math.max(0, Math.min(99, Math.round(((done + step) / total) * 100)))
}
