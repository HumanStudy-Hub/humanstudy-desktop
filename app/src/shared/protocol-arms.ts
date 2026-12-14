import type { ProtocolArm } from './package-readiness'

/** The runnable groups the plan lists: the bounded arm list with its count of the rest, or, when no list was read
 *  (an older app state), every runnable id with nothing more to count. Never both, so nothing is counted twice. */
export function shownGroups(armList: ProtocolArm[], runnableIds: string[], runnableMore: number): { ids: string[]; more: number } {
  if (!armList.length) return { ids: runnableIds, more: 0 }
  return { ids: armList.filter((a) => a.runnable).map((a) => a.id), more: Math.max(0, runnableMore) }
}
