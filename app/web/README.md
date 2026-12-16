# The web edition

The same app, run in a browser: the desktop **main process, renderer and preload are not changed**.
humanstudy-hub.com/try gives each signed-in user a Vercel Sandbox of their own that runs the main
process in Node, the agent kernel and the research runtime; the browser talks to it directly.

```
browser ──▶ https://<sandbox>.vercel.run
            server.cjs ── /ipc/<channel>  ─▶ ipcMain.handle(channel)   (out/main/index.js, unchanged)
                       ── /events (SSE)   ◀─ webContents.send
                       ── /hsfile/<path>  ─▶ the hsfile:// protocol handler
                       ── /upload, /download   picked files in, saved files out
            opencode (HumanStudy edition, Linux) + Python runtime, as on desktop
```

| File | Role |
|---|---|
| `electron-shim.cjs` | The `electron` module in Node: `app`, `BrowserWindow`, `ipcMain`, `dialog`, `shell`, `safeStorage`, `protocol`, `net`; dialogs never block, `shell.openExternal` opens a tab in the browser. |
| `electron-updater-shim.cjs` | No self-update: the sandbox image is updated by the launcher. |
| `deadline.cjs` | The provider deadline (`HS_DEADLINE_AT` from the launcher): the server ends the visit as a timeout 25 s before the sandbox's hard limit, through the normal bounded quit; the page shows the time left. |
| `server.cjs` | HTTP server around the main process: token auth (cookie after `/?t=`), IPC, a resumable event stream (`Last-Event-ID`), project files, uploads, downloads, and `/__seed`, which the launcher uses to sign the app in as the website's user. |
| `browser-electron.ts` | The `electron` module the preload (`src/preload/index.ts`) is compiled against for the browser: `ipcRenderer` over fetch/SSE, `webUtils.getPathForFile` uploads, file pickers, downloads, the "session ended" notice. |
| `image/setup.sh`, `image/start.sh` | Build the sandbox base image; start the server in it. |
| `web.test.mjs` | Server tests against the real main process with the mock kernel. |

What differs from desktop, all outside the shared code: folder pickers return nothing (projects live in
the sandbox's projects folder), "Show in Finder" does nothing, save dialogs become browser downloads,
closing the tab with unsaved edits asks through the browser, "Download this study" / "Open a downloaded study"
(`src/main/study-transfer.ts`) ride on the same download and upload (so a study file online is capped at the 200 MB upload limit), and model access for simulations uses the
key path (`relaySupported()` is macOS-only), inside the user's own sandbox.

## Build and run locally

```sh
node scripts/build-web.mjs        # rebuilds desktop bundles, then -> out/web
HS_WEB_INSECURE=1 HUMANSTUDY_KERNEL=mock PORT=5310 node out/web/server.cjs
node --test web/web.test.mjs
```

## The sandbox image

```sh
# Use the web archive from the approved Desktop release tag.
web_archive='humanstudy-web-<version>.tgz'
# Linux x64, baseline x64 and arm64 were verified on hs-v1.19.0-2; hs-v1.19.6 adds web search (OPENCODE_ENABLE_EXA).
# The Linux kernel tag is image/KERNEL (shipped in the archive); setup.sh takes an override as its argument.
# Run from a directory linked to the project: vercel link --scope human-study-hub --project humanstudy-hub-web
vercel sandbox create --name hs-web-img --vcpus 2 --timeout 30m
vercel sandbox copy "$web_archive" hs-web-img:/vercel/sandbox/web.tgz
vercel sandbox exec hs-web-img -- bash -lc 'mkdir -p /vercel/sandbox/hs/app && tar -xzf /vercel/sandbox/web.tgz -C /vercel/sandbox/hs/app && bash /vercel/sandbox/hs/app/setup.sh'
vercel sandbox snapshot hs-web-img --stop --expiration 0      # -> TRY_SNAPSHOT_ID on humanstudy-hub-web
```

`setup.sh` installs the Linux kernel from the HumanStudy-Hub/opencode release, verifies its
`SHA256SUMS.txt` and starts the app once so it installs
the research runtime (`PYTHON_ASSETS` has Linux entries for this). The image holds nothing user- or
install-specific.

Check the kernel tag's published Linux assets and `SHA256SUMS.txt` before using it for a new
image. The browser image uses the matching Linux kernel build, whose release tag can differ
from the Desktop installer tag.

Signed in, every project is also kept in the account's private cloud storage by the same code as on desktop
(`src/main/project-sync*.ts`; Supabase bucket `projects` and table `project_sync`, owner-only, defined in
humanstudy-hub-web `supabase/migrations/*_project_sync.sql`). A new or reset sandbox lists the account's projects
and downloads one when it is opened, so keeping projects no longer depends on the sandbox snapshot.

Each user's sandbox is persistent. To update existing sandboxes, set the launcher's
`TRY_APP_URL` and `TRY_APP_SHA256` from the approved release assets. The startup script verifies
the digest and installs the app on the next start. Projects, accounts and conversations live
outside the app folder.

The kernel follows the app: when the installed app's `KERNEL` tag differs from `$HS/kernel/TAG`, `start.sh`
starts the server as before and downloads the Linux kernel in the background (`start.sh kernel`, verified
against the release's `SHA256SUMS.txt`, log in `$HS/kernel-update.log`). The new kernel replaces the old file
by rename and is used from the agent's next start; a failed download keeps the installed kernel and is retried
on the next start. To move the web edition to a new kernel, change `image/KERNEL` in the release.

## Release identity

Every web build includes `build-manifest.json`: `version`, `gitsha`, `packhash`, and
`dirty`. The pack hash covers sorted `[relative path, SHA-256]` pairs for the raw
pack files bundled by `pack.ts`; no timestamps, machine paths, or account data.
The builder rebuilds main/renderer first, so old output cannot be stamped as new.
Tagged CI builds reject a package-version mismatch or a dirty source tree.

`GET /healthz` exposes `{ok, ready, build}` with this public identity. Older builds
without a manifest report `build: null`; the launcher must treat missing identity
as unknown, not current. Runtime environment version overrides do not change it.

The [tagged release workflow](../../.github/workflows/release.yml) attaches `humanstudy-web-<version>.tgz`, its `.tgz.sha256`, and
`.manifest.json` to the existing draft for the same tag after installer jobs pass.
This does not publish the draft, change a sandbox image, or update `/try` configuration.
Before rollout, compare the archive checksum and health identity with the approved tag.
