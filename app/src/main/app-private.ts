// The app's private stores for import-guard.ts, with the Electron paths filled in. Every path main copies or reads on
// the renderer's behalf (imports, new-project papers, study files) goes through refuseAppPrivate.
//
// Threat model (owner decision, review of #213): the app's own renderer is trusted code; only study artifacts/iframes
// are untrusted. This guard is a safety net so that, in normal use, no account's research data, keys or settings in app
// data are copied into a project another account then sees (shared computer, account switch). It is not a sandbox
// against a hostile renderer; the cloud app is one sandbox per user.
import { app } from 'electron'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { insidePrivateStore } from './import-guard'

export function refuseAppPrivate(src: string): void {
  const userData = app.getPath('userData')
  const stores = [userData, process.env.HUMANSTUDY_KERNEL_HOME ?? '', join(tmpdir(), 'humanstudy-kernel')]
  // The cloud app stages browser uploads in userData/uploads (web/server.cjs UPLOADS): that folder only is allowed.
  const allow = process.env.HUMANSTUDY_RESEARCH_SURFACE === 'web' ? [join(userData, 'uploads')] : []
  if (insidePrivateStore(src, stores, process.platform, allow))
    throw new Error('This file belongs to HumanStudy Hub\'s own app data and cannot be used here.')
}
