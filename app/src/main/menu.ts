// Native application menu. Items that the renderer owns are sent as one `menu:command` message
// ({command, arg?}) to the focused window, so ⌘N in one window does not open dialogs in all of them.
import { BrowserWindow, Menu, app, shell, type MenuItemConstructorOptions } from 'electron'
import type { MenuCommand } from '../preload/types'

export interface MenuHooks {
  newWindow(): void
  checkForUpdates(): void | Promise<void>
}

const DOCS = 'https://humanstudy-hub.com'
const RELEASES = 'https://github.com/HumanStudy-Hub/humanstudy-desktop/releases'

function send(c: MenuCommand): void {
  const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
  win?.webContents.send('menu:command', c)
}

export function buildMenu(hooks: MenuHooks): Menu {
  const mac = process.platform === 'darwin'
  const pane = (label: string, arg: string, n: number): MenuItemConstructorOptions => ({
    label,
    accelerator: `CmdOrCtrl+${n}`,
    click: (_item, _win, event) => send({ command: 'pane', arg, accelerator: Boolean(event?.triggeredByAccelerator) }),
  })
  const template: MenuItemConstructorOptions[] = []
  if (mac) {
    template.push({
      label: app.name,
      submenu: [
        { label: `About ${app.name}`, click: () => app.showAboutPanel() },
        { type: 'separator' },
        { label: 'Settings…', accelerator: 'Cmd+,', click: (_item, _win, event) => send({ command: 'settings', accelerator: Boolean(event?.triggeredByAccelerator) }) },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    })
  }
  template.push(
    {
      label: 'File',
      submenu: [
        { label: 'New project', accelerator: 'CmdOrCtrl+N', click: (_item, _win, event) => send({ command: 'newProject', accelerator: Boolean(event?.triggeredByAccelerator) }) },
        { label: 'New window', accelerator: 'CmdOrCtrl+Shift+N', click: () => hooks.newWindow() },
        { label: 'Open folder…', accelerator: 'CmdOrCtrl+O', click: (_item, _win, event) => send({ command: 'openFolder', accelerator: Boolean(event?.triggeredByAccelerator) }) },
        { type: 'separator' },
        // The same two actions as the project list's ⋯ menu and dropping a study file on the app (study-transfer.ts).
        { label: 'Open a downloaded study…', click: (_item, _win, event) => send({ command: 'openStudy', accelerator: Boolean(event?.triggeredByAccelerator) }) },
        { label: 'Download this study…', click: (_item, _win, event) => send({ command: 'downloadStudy', accelerator: Boolean(event?.triggeredByAccelerator) }) },
        { label: 'Publish to community…', click: (_item, _win, event) => send({ command: 'publishStudy', accelerator: Boolean(event?.triggeredByAccelerator) }) },
        { type: 'separator' },
        // ⌘W closes the open file tab (or Compare) first, like an editor; with none open it closes the window.
        { label: 'Close tab', accelerator: 'CmdOrCtrl+W', click: (_item, _win, event) => send({ command: 'closeTab', accelerator: Boolean(event?.triggeredByAccelerator) }) },
        { role: 'close', label: 'Close window', accelerator: 'CmdOrCtrl+Shift+W' },
        ...(mac
          ? []
          : ([
              { label: 'Settings…', accelerator: 'Ctrl+,', click: (_item, _win, event) => send({ command: 'settings', accelerator: Boolean(event?.triggeredByAccelerator) }) },
              { type: 'separator' },
              { role: 'quit' },
            ] as MenuItemConstructorOptions[])),
      ],
    },
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        pane('Show chat', 'agent', 1),
        pane('Study', 'study', 2),
        pane('Paper', 'paper', 3),
        { label: 'Show or hide files', accelerator: 'CmdOrCtrl+B', click: (_item, _win, event) => send({ command: 'pane', arg: 'files', accelerator: Boolean(event?.triggeredByAccelerator) }) },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
        ...(app.isPackaged
          ? []
          : ([{ type: 'separator' }, { role: 'reload' }, { role: 'toggleDevTools' }] as MenuItemConstructorOptions[])),
      ],
    },
    {
      // Back returns to the tab, citation, study or project the reader came from (renderer nav.ts).
      label: 'Go',
      submenu: [
        { label: 'Back', accelerator: 'CmdOrCtrl+[', click: (_item, _win, event) => send({ command: 'back', accelerator: Boolean(event?.triggeredByAccelerator) }) },
        { label: 'All projects', accelerator: 'CmdOrCtrl+Shift+H', click: (_item, _win, event) => send({ command: 'projects', accelerator: Boolean(event?.triggeredByAccelerator) }) },
      ],
    },
    { role: 'windowMenu' },
    {
      role: 'help',
      submenu: [
        { label: 'Documentation', click: () => void shell.openExternal(DOCS) },
        { label: 'Release notes', click: () => void shell.openExternal(RELEASES) },
        { label: 'Help & feedback…', click: (_item, _win, event) => send({ command: 'settings', arg: 'help', accelerator: Boolean(event?.triggeredByAccelerator) }) },
        { type: 'separator' },
        { label: 'Check for updates…', click: () => void hooks.checkForUpdates() },
      ],
    }
  )
  return Menu.buildFromTemplate(template)
}

export function setupMenu(hooks: MenuHooks): void {
  app.setAboutPanelOptions({ applicationName: app.name, applicationVersion: app.getVersion(), version: '', copyright: 'MIT licence' })
  Menu.setApplicationMenu(buildMenu(hooks))
}
