// Files a researcher imports into a project must never come from the app's own private stores: app data (settings,
// credentials, research-data queues and recent rows, replay, research-v1, the kernel's home). A renderer that knew
// those paths could otherwise copy another account's research data, or a key file, into a project.
import { realpathSync } from 'node:fs'
import { resolve, sep } from 'node:path'

const fold = (p: string, platform: NodeJS.Platform): string => (platform === 'darwin' || platform === 'win32' ? p.toLowerCase() : p)

function real(p: string): string {
  try { return realpathSync.native(p) } catch { return resolve(p) }
}

const within = (file: string, dir: string, platform: NodeJS.Platform): boolean => {
  const root = fold(real(dir), platform)
  return file === root || file.startsWith(root.endsWith(sep) ? root : root + sep)
}

/** True when `src` (after following links) is one of `stores` or inside one, unless it is inside one of `allow`
 *  (the cloud app stages browser uploads under app data: that one folder is the researcher's file, nothing else).
 *  Case-insensitive on macOS and Windows. */
export function insidePrivateStore(src: string, stores: string[], platform: NodeJS.Platform = process.platform, allow: string[] = []): boolean {
  const file = fold(real(src), platform)
  if (allow.filter(Boolean).some((dir) => within(file, dir, platform))) return false
  return stores.filter(Boolean).some((store) => within(file, store, platform))
}
