import { app, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, shell } from 'electron';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * macOS GUI apps launched from Finder/Spotlight inherit a minimal launchd environment
 * (stripped PATH and no user shell proxy/gateway vars). Hydrate PATH and key proxy/gateway
 * env vars from the user's login shell once at startup before discovering local agent CLIs.
 */
function hydrateUnixEnvironment() {
  if (process.platform === 'win32') return;
  const home = homedir();
  const candidates = [];
  const inheritKeys = [
    'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
    'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
    'MAGPIE_BASE_URL', 'MAGPIE_URL', 'DRONGO_MAGPIE_URL',
    'ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_BASE_URL',
    'XDG_CONFIG_HOME', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR',
  ];

  try {
    const userShell = process.env.SHELL || (process.platform === 'darwin' ? '/bin/zsh' : '/bin/sh');
    const script = [
      'printf "__DRONGO_PATH__%s__END__\\n" "$PATH"',
      ...inheritKeys.map((k) => `printf "__DRONGO_ENV__${k}=%s__END__\\n" "\${${k}:-}"`),
    ].join('; ');
    const out = execFileSync(userShell, ['-lc', script], {
      encoding: 'utf8',
      timeout: 2500,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const pathMatch = out.match(/__DRONGO_PATH__(.*?)__END__/);
    if (pathMatch?.[1]) {
      candidates.push(...pathMatch[1].split(delimiter));
    }
    for (const key of inheritKeys) {
      if (process.env[key]) continue;
      const m = out.match(new RegExp(`__DRONGO_ENV__${key}=(.*?)__END__`));
      if (m?.[1]) process.env[key] = m[1];
    }
  } catch {
    // Fall back to well-known developer bin directories below.
  }

  candidates.push(...(process.env.PATH || '').split(delimiter));
  candidates.push(
    join(home, '.local', 'bin'),
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/usr/local/bin',
    '/usr/local/sbin',
    join(home, '.npm-global', 'bin'),
    join(home, '.volta', 'bin'),
    join(home, '.bun', 'bin'),
    join(home, 'Library', 'pnpm'),
    join(home, '.local', 'share', 'pnpm'),
    join(home, '.asdf', 'shims'),
    join(home, '.mise', 'shims'),
  );

  const nvmDir = join(home, '.nvm', 'versions', 'node');
  if (existsSync(nvmDir)) {
    try {
      const versions = readdirSync(nvmDir).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
      if (versions[0]) candidates.push(join(nvmDir, versions[0], 'bin'));
    } catch {
      // ignore
    }
  }

  const seen = new Set();
  const merged = [];
  for (const dir of candidates) {
    const clean = dir?.trim();
    if (!clean || seen.has(clean)) continue;
    if (clean.startsWith('/') && !existsSync(clean)) continue;
    seen.add(clean);
    merged.push(clean);
  }
  if (merged.length > 0) {
    process.env.PATH = merged.join(delimiter);
  }
}

hydrateUnixEnvironment();

const __dirname = dirname(fileURLToPath(import.meta.url));
const bundledRoot = join(__dirname, 'app-bundle');
const useBundled = app.isPackaged || existsSync(join(bundledRoot, 'studio'));

if (useBundled) {
  process.env.DRONGO_STUDIO_DIR = join(bundledRoot, 'studio');
}

const coreMod = useBundled
  ? await import(pathToFileURL(join(bundledRoot, 'node_modules/@drongo/core/dist/index.js')).href)
  : await import('@drongo/core');
const cliMod = useBundled
  ? await import(pathToFileURL(join(bundledRoot, 'node_modules/drongo/dist/index.js')).href)
  : await import('drongo');

const { DrongoOrchestrator, ProjectRegistry, readUiPreferences } = coreMod;
const { startServer } = cliMod;

let mainWindow = null;
let serverHandle = null;
let orchestrator = null;
let engineUrl = null;

const singleLock = app.requestSingleInstanceLock();
if (!singleLock) {
  app.quit();
}

app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
});

function installMacMenu() {
  if (process.platform !== 'darwin') return;
  const template = [
    {
      label: app.name,
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'pasteAndMatchStyle' },
        { role: 'delete' },
        { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'forceReload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    {
      label: 'Window',
      submenu: [{ role: 'minimize' }, { role: 'zoom' }, { type: 'separator' }, { role: 'front' }],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

ipcMain.handle('drongo:pick-folder', async () => {
  if (!mainWindow) return null;
  const res = await dialog.showOpenDialog(mainWindow, {
    properties: ['openDirectory', 'createDirectory'],
    title: 'Select Project Folder',
  });
  if (res.canceled || res.filePaths.length === 0) return null;
  return res.filePaths[0];
});

ipcMain.on('drongo:set-theme', (_event, theme) => {
  const isLight = theme === 'light';
  nativeTheme.themeSource = isLight ? 'light' : 'dark';
  if (!mainWindow) return;
  mainWindow.setBackgroundColor(isLight ? '#ffffff' : '#09090b');
  if (process.platform === 'win32') {
    mainWindow.setTitleBarOverlay({
      color: isLight ? '#ffffff' : '#09090b',
      symbolColor: isLight ? '#111113' : '#f4f4f5',
      height: 49,
    });
  }
});

async function ensureEngine() {
  if (engineUrl) return engineUrl;
  let projectDir = process.env.DRONGO_PROJECT_DIR;
  if (!projectDir) {
    const existing = new ProjectRegistry().list().find((p) => existsSync(p.rootPath));
    projectDir = existing ? existing.rootPath : app.isPackaged ? app.getPath('home') : process.cwd();
  }
  orchestrator = await DrongoOrchestrator.open(projectDir);
  try {
    serverHandle = await startServer(orchestrator, 43180);
  } catch {
    serverHandle = await startServer(orchestrator, 0);
  }
  engineUrl = serverHandle.url;
  return engineUrl;
}

async function createWindow() {
  const url = await ensureEngine();
  const isWin = process.platform === 'win32';
  const isMac = process.platform === 'darwin';
  const savedPrefs = readUiPreferences();
  const isLight = savedPrefs.theme === 'light';
  nativeTheme.themeSource = isLight ? 'light' : 'dark';

  mainWindow = new BrowserWindow({
    width: 1380,
    height: 880,
    minWidth: 960,
    minHeight: 640,
    title: 'Drongo',
    backgroundColor: isLight ? '#ffffff' : '#09090b',
    titleBarStyle: isWin ? 'hidden' : isMac ? 'hiddenInset' : 'default',
    ...(isMac ? { trafficLightPosition: { x: 14, y: 17 } } : {}),
    ...(isWin
      ? {
          titleBarOverlay: {
            color: isLight ? '#ffffff' : '#09090b',
            symbolColor: isLight ? '#111113' : '#f4f4f5',
            height: 49,
          },
        }
      : {}),
    autoHideMenuBar: !isMac,
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.webContents.setWindowOpenHandler(({ url: target }) => {
    if (/^https?:\/\//i.test(target)) {
      void shell.openExternal(target);
    }
    return { action: 'deny' };
  });

  await mainWindow.loadURL(url);
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

app.whenReady().then(() => {
  installMacMenu();
  void createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      void createWindow();
    }
  });
});

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    await serverHandle?.close();
    await orchestrator?.close();
  } finally {
    app.quit();
  }
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    void shutdown();
  }
});

app.on('before-quit', (e) => {
  if (!shuttingDown && (serverHandle || orchestrator)) {
    e.preventDefault();
    void shutdown();
  }
});
