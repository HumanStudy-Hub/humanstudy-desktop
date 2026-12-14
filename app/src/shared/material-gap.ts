/** A reason that names missing original material (where pasting text or a supplement link helps). The gap labels the
 *  build writes (source_unavailable, not_reported) are the structured signal; otherwise material words, en or zh,
 *  never a model, runtime or allowance problem. */
export function isMaterialGap(why?: string): boolean {
  if (!why) return false
  if (/\b(?:source_unavailable|not_reported)\b/.test(why)) return true
  if (/\b(?:model|runtime|allowance|engine|budget|key|network|timeout)\b|模型|运行时|额度|网络|引擎|预算|密钥|超时|下载失败/i.test(why)) return false
  return /\b(?:materials?|wording|text|story|stories|stimul\w*|questionnaire|vignette|supplement\w*|appendix|instructions?)\b|原文|材料|措辞|故事|问卷|补充材料|附录|指导语/i.test(why)
}

