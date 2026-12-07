import type { WorkType } from './types'

/** 新手试写有明确的停止点，确认方向后再连续写作。 */
export function firstDraftCount(workType: WorkType, targetChapters: number): number {
  return workType === 'short' ? 1 : Math.max(1, Math.min(3, Math.floor(targetChapters) || 1))
}
