// Files a researcher imports into a project must never come from the app's own private stores: app data (settings,
// credentials, research-data queues and recent rows, replay, research-v1, the kernel's home). A renderer that knew
// those paths could otherwise copy another account's research data, or a key file, into a project.
import { realpathSync } from 'node:fs'
import { resolve, sep } from 'node:path'

const fold = (p: string, platform: NodeJS.Platform): string => (platform === 'darwin' || platform === 'win32' ? p.toLowerCase() : p)

function real(p: string): string {
  try { return realpathSync.native(p) } catch { return resolve(p) }
}

/** True when `src` (after following links) is one of `stores` or inside one. Case-insensitive on macOS and Windows. */
export function insidePrivateStore(src: string, stores: string[], platform: NodeJS.Platform = process.platform): boolean {
  const file = fold(real(src), platform)
  return stores.filter(Boolean).some((store) => {
    const root = fold(real(store), platform)
    return file === root || file.startsWith(root.endsWith(sep) ? root : root + sep)
  })
}
