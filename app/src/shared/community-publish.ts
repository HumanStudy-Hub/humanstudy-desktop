// What the HumanStudy Hub accepts in a community contribution ZIP, mirrored from humanstudy-hub-web
// lib/community-archive.ts contributionPathProblem (main). The Hub checks again; this copy lets the share dialog
// say which files the community library will not take before anything is uploaded, and lets the main process
// refuse locally. Keep the two in step. No imports: the renderer and the main process both use it.

/** Path segments the Hub never publishes (same list as the Hub and the exporter's PRIVATE set). */
const PRIVATE_PARTS = new Set([
  '.env', '.git', '.opencode', '.humanstudy', 'node_modules', '__pycache__', 'threads',
  'conversations', 'chat', 'chats', 'credentials', 'account.json', 'settings.json',
  'human-data', 'runs', 'original-text', 'rehydrated', 'restored', 'researcher',
  'private', 'quarantine',
])

export const COMMUNITY_METADATA = 'CONTRIBUTION.json'
export const COMMUNITY_PROTOCOL = 'protocol.json'
/** The Hub's MAX_CONTRIBUTION_ZIP_BYTES. */
export const COMMUNITY_MAX_ZIP_BYTES = 40 * 1024 * 1024

/** True when the Hub would refuse this file in a contribution (`paired`: the ZIP carries protocol.json). PDFs are
 *  never accepted from the share dialog (the share layers never include the paper). */
export function communityRefusesPath(name: string, paired: boolean): boolean {
  const normalised = name.normalize('NFKC')
  if (/[\\:\x00-\x1f\x7f]/.test(normalised) || normalised.split('/').some((part) => !part || part === '.' || part === '..')) return true
  const parts = name.split('/')
  const lower = normalised.toLowerCase().split('/')
  const filename = lower[lower.length - 1]
  const simulationReport = lower[0] === 'artifacts' && lower[1] === 'simulations' && (filename === 'report.md' || filename === 'summary.md')
  const simulationData = lower.includes('simulations') && !simulationReport
  if (lower.some((part) => PRIVATE_PARTS.has(part) || part.startsWith('.env.')) || simulationData
    || /(?:\.annotations\.json|\.jsonl|\.ndjson|\.log|\.(?:zip|tar|gz|tgz|bz2|xz|7z|rar))$/.test(filename)
    || /^(?:records|responses|raw[-_](?:data|responses|records)|(?:participant|human)[-_](?:data|responses|records))\./.test(filename)) return true
  const root = name === 'program.json' || name === COMMUNITY_METADATA
  const allowed = paired
    ? root || [COMMUNITY_PROTOCOL, 'study.json', 'sources/SOURCE.json'].includes(name) || name.startsWith('sources/open/') || (parts[0] === 'artifacts' && parts.length > 1)
    : root || (parts.length > 1 && ['package', 'artifacts', 'sources'].includes(parts[0]))
  if (!allowed) return true
  return /\.pdf$/.test(filename)
}

/** The files of a share file list that the community library would refuse. */
export function communityRefusedFiles(files: string[]): string[] {
  const paired = files.includes(COMMUNITY_PROTOCOL)
  return files.filter((f) => communityRefusesPath(f, paired))
}
