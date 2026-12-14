import { app, nativeTheme } from 'electron'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import type { Settings } from '../preload/types'
import { isOwnProvider } from './kernel/own-keys'

const file = (): string => join(app.getPath('userData'), 'settings.json')
// Only the launch environment can opt into permission prompts.
const startupPermission = process.env.HUMANSTUDY_PERMISSION === 'ask' ? 'ask' : 'project'

export function expandHome(p: string): string {
  if (p === '~') return homedir()
  if (p.startsWith('~/')) return join(homedir(), p.slice(2))
  return p
}

/** In the home folder, not under Documents: macOS guards Documents/Desktop/Downloads with a
 * privacy prompt, and a build that is not yet notarized is simply denied (EPERM on scandir).
 * The name is distinct from ~/humanstudy-style folders on case-insensitive disks. */
export function defaultProjectsRoot(): string {
  return join(homedir(), 'HumanStudy Hub')
}
const RETIRED_ROOTS = [join(homedir(), 'HumanStudy'), join(homedir(), 'Documents', 'HumanStudy Projects')]

function defaults(): Settings {
  return {
    theme: 'light',
    busyEnter: 'queue',
    permission: 'project',
    model: 'anthropic/claude-haiku-5.5',
    projectsRoot: defaultProjectsRoot(),
    notifications: true,
  }
}

function sanitize(raw: Partial<Settings>, base: Settings): Settings {
  const s: Settings = { ...base, permission: 'project' }
  if (raw.theme === 'light' || raw.theme === 'dark' || raw.theme === 'system') s.theme = raw.theme
  if (raw.busyEnter === 'queue' || raw.busyEnter === 'interrupt') s.busyEnter = raw.busyEnter
  if (typeof raw.notifications === 'boolean') s.notifications = raw.notifications
  // The assistant's model is fixed for researchers (it must read page images; the hosted gateway decides
  // the rest). Only the developer path (own keys) may pick another one.
  if (process.env.HUMANSTUDY_DEV_KEYS === '1' && typeof raw.model === 'string' && raw.model.trim()) s.model = raw.model.trim()
  // The researcher's own API key: they choose the provider and, freely, its model (an empty model or an
  // empty provider clears the choice).
  // Only a patch that names a field changes it.
  if ('ownProvider' in raw) {
    const before = s.ownProvider
    if (isOwnProvider(raw.ownProvider)) s.ownProvider = raw.ownProvider
    else delete s.ownProvider
    // A model belongs to its provider.
    if (s.ownProvider !== before && !('ownModel' in raw)) delete s.ownModel
    if (!s.ownProvider) delete s.ownModel
  }
  if ('ownModel' in raw) {
    const model = typeof raw.ownModel === 'string' ? raw.ownModel.trim() : ''
    if (s.ownProvider && /^[\w./:@-]{1,120}$/.test(model)) s.ownModel = model
    else delete s.ownModel
  }
  if (typeof raw.projectsRoot === 'string' && raw.projectsRoot.trim()) {
    const root = resolve(expandHome(raw.projectsRoot.trim()))
    // The first default collided with other folders; never keep it.
    if (!RETIRED_ROOTS.some((r) => r.toLowerCase() === root.toLowerCase())) s.projectsRoot = root
  }
  return s
}

let current: Settings | null = null

export function getSettings(): Settings {
  if (current) return current
  let raw: Partial<Settings> = {}
  try {
    raw = JSON.parse(readFileSync(file(), 'utf8')) as Partial<Settings>
  } catch {
    /* first run or unreadable: defaults */
  }
  current = sanitize(raw, defaults())
  return current
}

export function setSettings(patch: Partial<Settings>): Settings {
  const next = sanitize(patch ?? {}, getSettings())
  mkdirSync(app.getPath('userData'), { recursive: true })
  writeFileSync(file(), JSON.stringify(next, null, 2))
  current = next
  applySettings()
  return next
}

/** Side effects of settings: theme, projects root folder, kernel model env. */
export function applySettings(): void {
  const s = getSettings()
  nativeTheme.themeSource = s.theme
  process.env.HUMANSTUDY_MODEL = s.model
  process.env.HUMANSTUDY_PERMISSION = startupPermission
  ensureProjectsRoot()
}

export function ensureProjectsRoot(): string {
  const root = getSettings().projectsRoot
  if (!existsSync(root)) mkdirSync(root, { recursive: true })
  return root
}
