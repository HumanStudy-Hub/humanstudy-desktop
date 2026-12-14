// The social-science pack (../pack) bundled into the main process as raw strings, so it ships
// inside the built app without extraResources. Copied into each new project:
//   AGENTS.md                      -> <project>/AGENTS.md   (opencode reads it from the cwd)
//   PROJECT_FORMAT.md              -> <project>/.opencode/PROJECT_FORMAT.md
//   schema/*                       -> <project>/schema/*    (skills cite schema/human-program.schema.json)
//   skills/<name>/**               -> <project>/.opencode/skills/<name>/**  (opencode skill discovery)
//   artifact-kit/*                 -> <project>/.opencode/artifact-kit/*    (offline HTML kit; inline.py embeds it
//                                     into each artifact, so artifacts stay self-contained)
//   runtime/hsenv/**               -> <project>/.opencode/hsenv/**  (the protocol engine that runs protocol.json;
//                                     vendored by scripts/sync_hsenv.sh, app-owned). skills/run and skills/preview
//                                     find it there (their sandbox layout: <root>/skills/<name>, <root>/hsenv)
//   runtime/lib/hs_original_text.py -> not installed: the main process runs it from its own copy to fill in a
//   runtime/lib/hs_approx_text.py      published study's original wording (original-text.ts); hs_approx_text
//                                     places a passage approximately in the researcher's own PDF
import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { assertProjectWritePath, saveProjectText } from './program-save'
import previousHashes from './previous-pack-hashes.json'
import { join } from 'node:path'

const PREFIX = '../../../pack/'
const files = import.meta.glob(
  ['../../../pack/AGENTS.md', '../../../pack/PROJECT_FORMAT.md', '../../../pack/schema/**/*', '../../../pack/skills/**/*', '../../../pack/artifact-kit/*',
    '../../../pack/runtime/hsenv/**/*', '../../../pack/runtime/lib/hs_original_text.py', '../../../pack/runtime/lib/hs_approx_text.py', '../../../pack/runtime/lib/humanstudy_llm.py', '!**/__pycache__/**', '!**/*.pyc'],
  { query: '?raw', import: 'default', eager: true }
) as Record<string, string>

function target(rel: string): string | null {
  if (rel === 'AGENTS.md') return 'AGENTS.md'
  if (rel === 'PROJECT_FORMAT.md') return join('.opencode', rel)
  if (rel.startsWith('schema/')) return rel
  if (rel.startsWith('skills/')) return join('.opencode', rel)
  if (rel.startsWith('artifact-kit/')) return join('.opencode', rel)
  if (rel.startsWith('runtime/hsenv/')) return join('.opencode', rel.slice('runtime/'.length))
  return null
}

/** Pack-relative paths of the vendored protocol engine (pack/runtime/hsenv: VERSION + the hsenv package). */
export const engineFiles = (): string[] =>
  Object.keys(files).filter((k) => k.startsWith(PREFIX + 'runtime/hsenv/')).map((k) => k.slice(PREFIX.length)).sort()

/** Pack-relative paths of the artifact kit (app-owned: always kept at the shipped version). */
export const kitFiles = (): string[] =>
  Object.keys(files).filter((k) => k.startsWith(PREFIX + 'artifact-kit/')).map((k) => k.slice(PREFIX.length))

async function savePackFile(projectDir: string, path: string, content: string): Promise<void> {
  await assertProjectWritePath(projectDir, path)
  await saveProjectText(path, content)
}

export async function installPack(projectDir: string): Promise<void> {
  for (const [key, content] of Object.entries(files)) {
    if (!key.startsWith(PREFIX)) continue
    const dest = target(key.slice(PREFIX.length))
    if (!dest) continue
    const abs = join(projectDir, dest)
    await savePackFile(projectDir, abs, content)
  }
}

/** Pack-relative helper scripts that refreshPack keeps current (see refreshPack). */
const HELPERS = ['skills/build/AUTHORING.md', 'skills/build/AUTHORING.VENDORED', 'skills/build/protocol_io.py', 'skills/build/program_io.py', 'skills/build/program_lock.py', 'skills/build/check_program.py', 'schema/build-coverage.json',
  'skills/build/check_quotes.py', 'skills/build/check_results.py', 'skills/build/check_verbatim.py', 'skills/build/check_validity.py',
  'skills/build/sources.py', 'skills/export/agent_package.py', 'skills/export/agent/study_core.py', 'skills/export/agent/mcp_server.py',
  'skills/export/agent/effects_core.py', 'skills/build/effects.py', 'schema/effects.schema.json',
  'skills/simulate/run_confined.py', 'skills/simulate/simkit.py', 'schema/graph-types.json', 'skills/build/sandbox_run.py', 'skills/build/check_package.py', 'skills/build/check_readiness.py',
  'skills/build/check_materials.py', 'skills/export/community.py', 'skills/build/fetch_source.py', 'skills/build/qsf_flow.py',
  'skills/build/check_replies.py', 'skills/build/recorded_answers.py', 'skills/build/package_files/replies.py',
  'skills/build/estimate_run.py', 'skills/build/paper_tables.py', 'skills/build/check_source_use.py', 'skills/build/contract.py',
  'skills/build/docx_text.py', 'skills/build/design_checks.py', 'skills/build/prompt_context.py', 'skills/build/source_pages.py',
  // The protocol route (v0.8): skills/run (vendored run_study/fspec/render + the app's launcher and results page)
  // and skills/preview (vendored build_preview + the app's wrapper), kept at the shipped version.
  'skills/run/run_study.py', 'skills/run/fspec.py', 'skills/run/render.py', 'skills/run/VENDORED',
  'skills/run/app_run.py', 'skills/run/protocol_report.py', 'skills/run/budget.py', 'skills/run/launch.py',
  'skills/run/participants.py',
  'skills/preview/build_preview.py', 'skills/preview/preview.css', 'skills/preview/preview.js', 'skills/preview/VENDORED',
  'skills/preview/make_preview.py']

/** Every app-owned file refreshPack keeps at the shipped version: the helpers and the protocol engine. */
const appOwned = (): string[] => [...HELPERS, ...engineFiles()]

export const packFileCount = (): number => Object.keys(files).length

/** Upgrade untouched default prompts in existing projects; never overwrite custom instructions. */
export async function refreshPack(projectDir: string): Promise<void> {
  // New shipped skills become available in existing projects too. Never replace a researcher file.
  for (const [key, content] of Object.entries(files)) {
    if (!key.startsWith(PREFIX)) continue
    const dest = target(key.slice(PREFIX.length))
    if (!dest) continue
    const abs = join(projectDir, dest)
    if (await readFile(abs, 'utf8').then(() => true).catch(() => false)) continue
    await savePackFile(projectDir, abs, content)
  }
  for (const [rel, hash] of Object.entries(previousHashes)) {
    const dest = target(rel)
    const content = files[PREFIX + rel]
    if (!dest || !content) continue
    const abs = join(projectDir, dest)
    const old = await readFile(abs, 'utf8').catch(() => null)
    if (old === null || (Array.isArray(hash) ? hash : [hash]).includes(createHash('sha256').update(old).digest('hex'))) {
      await savePackFile(projectDir, abs, content)
    }
  }
  // App-owned helper scripts the skills call: kept at the shipped version, also in projects made before them.
  for (const rel of appOwned()) {
    const abs = join(projectDir, target(rel)!)
    const content = files[PREFIX + rel]
    if (content === undefined || (await readFile(abs, 'utf8').catch(() => null)) === content) continue
    await savePackFile(projectDir, abs, content)
  }
  // The artifact kit is vendored code, not researcher instructions: install or update it as shipped.
  for (const rel of kitFiles()) {
    const abs = join(projectDir, target(rel)!)
    const content = files[PREFIX + rel]
    const old = await readFile(abs, 'utf8').catch(() => null)
    if (old === content) continue
    await savePackFile(projectDir, abs, content)
  }
}

/** The checker files the app runs itself (scientific-readiness.ts): the build checks, the schemas and
 *  effects_core.py, as shipped. Never the project's editable .opencode copy, so editing a checker inside a
 *  project cannot change what the app accepts as ready. */
export function trustedCheckFiles(): [string, string][] {
  return Object.entries(files)
    .filter(([key]) => key.startsWith(PREFIX + 'skills/build/') || key.startsWith(PREFIX + 'schema/') || key === PREFIX + 'skills/export/agent/effects_core.py')
    .map(([key, content]) => [key.slice(PREFIX.length), content])
}

/** The protocol engine the app runs itself (protocol-readiness.ts), keyed by its path inside the engine folder
 *  (`hsenv/checks.py`, `VERSION`): the shipped copy, never the project's editable .opencode copy. */
export function trustedEngineFiles(): [string, string][] {
  return engineFiles().map((rel) => [rel.slice('runtime/hsenv/'.length), files[PREFIX + rel]])
}

const PREVIEW_WRAPPER = 'skills/preview/make_preview.py'
export function previewTemplateVersion(): number {
  const version = Number(files[PREFIX + PREVIEW_WRAPPER]?.match(/^TEMPLATE_VERSION = (\d+)$/m)?.[1])
  return Number.isFinite(version) ? version : 0
}

/** Generator, engine and kit from the shipped pack, in the layout make_preview.py expects. */
export function trustedPreviewFiles(): [string, string][] {
  const preview = ['build_preview.py', 'preview.css', 'preview.js']
  const paths = [...preview.map(name => 'skills/preview/' + name), PREVIEW_WRAPPER, ...kitFiles()]
  return [
    ...trustedEngineFiles().map(([rel, content]): [string, string] => ['hsenv/' + rel, content]),
    ...paths.map((rel): [string, string] => [rel, files[PREFIX + rel]]),
  ]
}

/** What the app runs to measure a protocol run's model budget (protocol-readiness.ts protocolBudget), in the
 *  sandbox layout run_study.py expects: the engine under hsenv/, the runner and budget.py under skills/run/. */
export function trustedBudgetFiles(): [string, string][] {
  const run = ['run_study.py', 'fspec.py', 'render.py', 'budget.py', 'participants.py'].map((f) => 'skills/run/' + f)
  return [...engineFiles().map((rel): [string, string] => ['hsenv/' + rel.slice('runtime/hsenv/'.length), files[PREFIX + rel]]),
    ...run.filter((rel) => files[PREFIX + rel] !== undefined).map((rel): [string, string] => [rel, files[PREFIX + rel]])]
}

/** What the app runs to prepare a share (share-layers.ts), in the layout community.py expects: the exporter under
 *  skills/export/, the build checks it imports under skills/build/ and the engine under hsenv/. The shipped copy,
 *  never the project's editable .opencode copy, so a project cannot change what is checked before sharing. */
export function trustedShareFiles(): [string, string][] {
  const pick = (key: string): boolean => key === PREFIX + 'skills/export/community.py' || (key.startsWith(PREFIX + 'skills/build/') && key.endsWith('.py'))
  return [
    ...Object.entries(files).filter(([key]) => pick(key)).map(([key, content]): [string, string] => [key.slice(PREFIX.length), content]),
    ...engineFiles().map((rel): [string, string] => ['hsenv/' + rel.slice('runtime/hsenv/'.length), files[PREFIX + rel]]),
  ]
}

/** Put every app-owned file of the pack back at the shipped version (helpers, the run and preview skills, the
 *  engine, the artifact kit), and nothing else. Run before a simulation starts (review 3, S3): the run imports
 *  the approval-binding and scoring code from the project's .opencode copy, which the agent can edit. */
export async function refreshAppOwned(projectDir: string): Promise<void> {
  for (const rel of [...appOwned(), ...kitFiles()]) {
    const content = files[PREFIX + rel]
    const dest = target(rel)
    if (content === undefined || !dest) continue
    const abs = join(projectDir, dest)
    if ((await readFile(abs, 'utf8').catch(() => null)) === content) continue
    await savePackFile(projectDir, abs, content)
  }
}

/** What the app runs to fill in a published study's original wording (original-text.ts): the engine under hsenv/
 *  and the helper, from the shipped copy, never the project's. */
export function trustedOriginalTextFiles(): [string, string][] {
  const helper = files[PREFIX + 'runtime/lib/hs_original_text.py']
  const approx = files[PREFIX + 'runtime/lib/hs_approx_text.py']
  return [...engineFiles().map((rel): [string, string] => ['hsenv/' + rel.slice('runtime/hsenv/'.length), files[PREFIX + rel]]),
    ...(helper !== undefined ? [['hs_original_text.py', helper] as [string, string]] : []),
    ...(approx !== undefined ? [['hs_approx_text.py', approx] as [string, string]] : [])]
}

/** What the app runs for an approved protocol run (protocol-run.ts), in the layout launch.py expects: the engine
 *  under hsenv/, the run skill under skills/run/, the sandbox launcher under skills/build/ and the artifact kit
 *  under artifact-kit/. Written by the main process outside the project, so the agent cannot change what runs. */
export function trustedRunFiles(): [string, string][] {
  const run = ['run_study.py', 'fspec.py', 'render.py', 'app_run.py', 'protocol_report.py', 'launch.py', 'participants.py'].map((f) => 'skills/run/' + f)
  const client = files[PREFIX + 'runtime/lib/humanstudy_llm.py']
  const pick = (rel: string): [string, string][] => (files[PREFIX + rel] !== undefined ? [[rel, files[PREFIX + rel]]] : [])
  return [
    ...engineFiles().map((rel): [string, string] => ['hsenv/' + rel.slice('runtime/hsenv/'.length), files[PREFIX + rel]]),
    ...run.flatMap(pick), ...pick('skills/build/sandbox_run.py'),
    ...(client !== undefined ? [['skills/run/humanstudy_llm.py', client] as [string, string]] : []),
    ...kitFiles().flatMap(pick),
  ]
}
