import { app, shell } from 'electron'
import { refuseAppPrivate } from './app-private'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pendingPaperBuild } from './paper-build'
import { checkPath, classify } from './study-transfer'
import { installPack } from './pack'
import { installSampleAssets, SAMPLE_TITLE } from './sample-project'
import { ensureProjectsRoot, getSettings } from './settings'
import type { ProjectSummary } from '../preload/types'
import { safeName } from './project-name'

export { safeName }

/** True when p is root or inside it. Through path.relative, so on Windows the comparison ignores case
 *  (C:\\Users vs c:\\users, as other tools report the drive) the way the file system does. */
export function isWithin(root: string, p: string): boolean {
  const rel = relative(resolve(root), resolve(p))
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel))
}

/** True when p is strictly inside root (root itself does not count). */
export function isInside(root: string, p: string): boolean {
  return isWithin(root, p) && relative(resolve(root), resolve(p)) !== ''
}

function uniqueDir(parent: string, name: string, except?: string): string {
  const base = safeName(name)
  let candidate = join(parent, base)
  for (let i = 2; existsSync(candidate) && candidate !== except; i++) candidate = join(parent, `${base} ${i}`)
  return candidate
}

async function mtimeOf(p: string): Promise<number> {
  try {
    return (await stat(p)).mtimeMs
  } catch {
    return 0
  }
}

async function summarize(dir: string): Promise<ProjectSummary> {
  let latest = await mtimeOf(dir)
  try {
    for (const d of await readdir(dir, { withFileTypes: true })) {
      if (d.name === '.DS_Store') continue
      latest = Math.max(latest, await mtimeOf(join(dir, d.name)))
      // Editing a file in place only touches the file, not its folder: look one level down
      // (notes, artifacts, .humanstudy/threads is covered below).
      if (d.isDirectory() && d.name !== 'node_modules' && d.name !== '.git') {
        for (const f of await readdir(join(dir, d.name)).catch(() => [] as string[])) {
          if (f !== '.DS_Store') latest = Math.max(latest, await mtimeOf(join(dir, d.name, f)))
        }
      }
    }
  } catch {
    /* unreadable folder */
  }
  // Chat threads are saved as files under .humanstudy/threads, so the agent working shows up here.
  for (const f of await readdir(join(dir, '.humanstudy', 'threads')).catch(() => [] as string[])) {
    latest = Math.max(latest, await mtimeOf(join(dir, '.humanstudy', 'threads', f)))
  }
  let artifactCount = 0
  try {
    for (const d of await readdir(join(dir, 'artifacts'), { withFileTypes: true })) {
      if (d.name.startsWith('.')) continue
      latest = Math.max(latest, await mtimeOf(join(dir, 'artifacts', d.name)))
      if (d.isFile() && d.name !== 'preview.html') artifactCount++
    }
  } catch {
    /* no artifacts yet */
  }
  // Finished simulations count too: each run folder with its results page (artifacts/simulations/<run>/results.html).
  for (const d of await readdir(join(dir, 'artifacts', 'simulations'), { withFileTypes: true }).catch(() => [])) {
    if (d.isDirectory() && !d.name.startsWith('.') && existsSync(join(dir, 'artifacts', 'simulations', d.name, 'results.html'))) artifactCount++
  }
  let title: string | undefined
  try {
    const t = (JSON.parse(await readFile(join(dir, 'program.json'), 'utf8')) as { source?: { title?: unknown } }).source?.title
    if (typeof t === 'string' && t.trim() && t.trim() !== basename(dir)) title = t.trim()
  } catch {
    /* no program yet */
  }
  return {
    dir,
    name: basename(dir),
    title,
    updatedAt: new Date(latest || Date.now()).toISOString(),
    hasPaper: existsSync(join(dir, 'paper.pdf')),
    hasProgram: existsSync(join(dir, 'protocol.json')) || existsSync(join(dir, 'program.json')),
    artifactCount,
  }
}

/** Only folders this app created carry the marker, so other folders are never listed, renamed or trashed. */
const MARKER = join('.humanstudy', 'project.json')
export function isProject(dir: string): boolean {
  return existsSync(join(dir, MARKER))
}

export async function listProjects(): Promise<ProjectSummary[]> {
  const root = ensureProjectsRoot()
  const dirs = (await readdir(root, { withFileTypes: true }))
    .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
    .map((d) => join(root, d.name))
    .filter(isProject)
  const out = await Promise.all(dirs.map(summarize))
  return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
}

/** Supplementary files that can come with a paper in one import. */
export const MAX_PAPER_MATERIALS = 20
/** Together with the paper; a project (study file, cloud copy) holds at most 500 MB. */
const MAX_IMPORT_BYTES = 400 << 20

/** The key two names collide under on a case-insensitive file system, as the transfer compares them. */
export const nameKey = (name: string): string => name.normalize('NFC').toLowerCase()

/** A name for a file copied into `folder` that every platform and the study/cloud transfer accept
 *  (study-transfer.ts checkPath/classify) and that is unique among `taken` (nameKey of each existing name). */
export function portableName(name: string, folder: string, taken: ReadonlySet<string>): string {
  const rawExt = extname(name)
  const ext = /^\.[A-Za-z0-9]{1,12}$/.test(rawExt) ? rawExt.toLowerCase() : ''
  let stem = name.slice(0, name.length - rawExt.length).normalize('NFC')
    .replace(/[\u0000-\u001f\u007f\\/<>:"|?*]/g, '_').replace(/^[. ]+|[. ]+$/g, '').trim()
  // Room for a " 999" suffix and the extension within a 255-byte file name.
  while (Buffer.byteLength(stem) > 180) stem = [...stem].slice(0, -1).join('')
  stem = stem.replace(/[. ]+$/g, '')
  const accepted = (candidate: string) => {
    if (taken.has(nameKey(candidate))) return false
    try { checkPath(`${folder}/${candidate}`); return classify(`${folder}/${candidate}`) !== 'never' } catch { return false }
  }
  for (const base of [stem, `supplement ${stem}`.trim(), 'supplement']) {
    if (!base) continue
    for (let n = 1; n < 1000; n++) {
      const candidate = `${base}${n > 1 ? ` ${n}` : ''}${ext}`
      if (accepted(candidate)) return candidate
    }
  }
  throw new Error(`Could not find a portable name for ${name}.`)
}

export async function createProject(input: { name: string; pdfPath?: string; materials?: string[]; sample?: boolean }): Promise<string> {
  if (input?.sample && input?.pdfPath) {
    throw new Error('Cannot create a sample project and import a PDF in the same operation; choose one source paper.')
  }
  const materials = input?.materials ?? []
  if (!Array.isArray(materials) || materials.length > MAX_PAPER_MATERIALS || materials.some(m => typeof m !== 'string' || !m))
    throw new Error(`Choose at most ${MAX_PAPER_MATERIALS} supplementary files.`)
  if (materials.length && !input?.pdfPath) throw new Error('Supplementary files need the paper itself: choose which file is the paper.')
  const root = ensureProjectsRoot()
  // Never a file from the app's private stores (another account's research data, keys, settings), before any folder is made.
  if (input?.pdfPath) refuseAppPrivate(resolve(input.pdfPath))
  const pdfReal = input?.pdfPath ? resolve(input.pdfPath) : ''
  const extras = [...new Set(materials.map(m => resolve(m)))].filter(m => m !== pdfReal)
  let total = input?.pdfPath ? (await stat(pdfReal)).size : 0
  for (const m of extras) {
    refuseAppPrivate(m)
    const info = await stat(m)
    if (!info.isFile()) throw new Error(`${basename(m)} is not a file.`)
    total += info.size
  }
  if (total > MAX_IMPORT_BYTES) throw new Error(`These files together are larger than ${MAX_IMPORT_BYTES / (1 << 20)} MB, more than a project can hold. Choose fewer files.`)
  let name = (input?.name ?? '').trim()
  const sample = Boolean(input?.sample)
  if (!name && sample) name = SAMPLE_TITLE
  if (!name && input?.pdfPath) name = basename(input.pdfPath).replace(/\.pdf$/i, '')
  let dir: string
  for (;;) {
    dir = uniqueDir(root, name)
    try { await mkdir(dir); break }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
  }
  await mkdir(join(dir, 'artifacts'), { recursive: true })
  await mkdir(join(dir, 'exports'), { recursive: true })
  await mkdir(join(dir, '.humanstudy'), { recursive: true })
  if (input?.pdfPath) await copyFile(resolve(input.pdfPath), join(dir, 'paper.pdf'), 1) // COPYFILE_EXCL (checked above)
  // Appendix, instructions and other materials chosen with the paper go to sources/, like files attached later.
  const imported: string[] = []
  if (extras.length) await mkdir(join(dir, 'sources'), { recursive: true })
  const taken = new Set<string>()
  for (const m of extras) {
    // Unique ignoring case (Data.csv and data.csv are one file on macOS and Windows), and a name the transfer keeps.
    const name = portableName(basename(m), 'sources', taken)
    taken.add(nameKey(name))
    await copyFile(m, join(dir, 'sources', name), 1)
    imported.push(`sources/${name}`)
  }
  if (sample) {
    const sourceDir = app.isPackaged
      ? join(process.resourcesPath, 'sample')
      : join(app.getAppPath(), 'resources', 'protocol-sample')
    await installSampleAssets(sourceDir, dir)
  }
  await installPack(dir)
  if (input?.pdfPath) pendingPaperBuild(dir, true, imported)
  await writeFile(join(dir, MARKER), JSON.stringify({ format: 1, createdAt: new Date().toISOString() }, null, 2) + '\n')
  return dir
}

export async function renameProject(dir: string, name: string): Promise<string> {
  const root = getSettings().projectsRoot
  const from = resolve(dir)
  if (!isInside(root, from) || !isProject(from)) throw new Error('can only rename HumanStudy projects inside the projects folder')
  if (safeName(name) === basename(from)) return from
  const to = uniqueDir(dirname(from), name, from)
  if (to === from) return from
  await rename(from, to)
  return to
}

export async function trashProject(dir: string): Promise<void> {
  const root = getSettings().projectsRoot
  const p = resolve(dir)
  if (!isInside(root, p) || !isProject(p) || p === resolve(root)) throw new Error('refusing to trash a folder that is not a HumanStudy project')
  await shell.trashItem(p)
}
