import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createDesktopAccount, backupProjectToPuter } from '../src/desktop/puter-auth.js';
import { isDesktop, getDesktopBridge, getFfmpegExportBridge } from '../src/desktop/bridge.js';
import { Library } from '../src/storage/library.js';
import { desktopBackend } from '../src/storage/backends.js';
import { aiAvailable } from '../src/media/tts.js';
import { Home } from '../src/ui/home.js';
import { accountButton } from '../src/ui/topbar.js';
import { createAiPanel } from '../src/ui/ai-panel.js';
import { generatePanel } from '../src/ui/panels/generate.js';
import { createAssetsPanel } from '../src/ui/panels/index.js';
import { openShareDialog, reviewAvailable } from '../src/ui/review/share-dialog.js';
import { createReviewPanel } from '../src/ui/review/review-panel.js';
import { EditorStore } from '../src/model/store.js';
import { createProject } from '../src/model/project.js';
import { fixture, clip, onMain } from './helpers.js';

function createMemoryDesktopStorage() {
  const scopes = { library: new Map(), cache: new Map() };
  const mapFor = (scope) => {
    if (!scopes[scope]) scopes[scope] = new Map();
    return scopes[scope];
  };
  return {
    readText: vi.fn(async (scope, relPath) => {
      const val = mapFor(scope).get(relPath);
      if (val === undefined) return null;
      return typeof val === 'string' ? val : new TextDecoder().decode(val);
    }),
    writeText: vi.fn(async (scope, relPath, text) => {
      mapFor(scope).set(relPath, String(text));
    }),
    readBytes: vi.fn(async (scope, relPath) => {
      const val = mapFor(scope).get(relPath);
      if (val === undefined) return null;
      return val instanceof Uint8Array ? val : new TextEncoder().encode(String(val));
    }),
    writeBytes: vi.fn(async (scope, relPath, bytes) => {
      mapFor(scope).set(relPath, bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
    }),
    remove: vi.fn(async (scope, relPath) => {
      mapFor(scope).delete(relPath);
    }),
    list: vi.fn(async (scope, relDir = '') => {
      const prefix = relDir ? `${relDir.replace(/\/+$/, '')}/` : '';
      const seen = new Set();
      const out = [];
      for (const key of mapFor(scope).keys()) {
        if (!prefix || key.startsWith(prefix)) {
          const rest = key.slice(prefix.length);
          const slash = rest.indexOf('/');
          const name = slash >= 0 ? rest.slice(0, slash) : rest;
          if (!name || seen.has(name)) continue;
          seen.add(name);
          out.push({ name, isDir: slash >= 0 });
        }
      }
      return out;
    }),
    getPaths: vi.fn(async () => ({ library: 'C:\\Users\\Test\\Sibcut\\Library', cache: 'C:\\Users\\Test\\Sibcut\\Cache' })),
  };
}

function createMockDesktopBridge({ signedInUser = null, signInResult = null, canceled = false } = {}) {
  let currentUser = signedInUser;
  const storage = createMemoryDesktopStorage();
  const puterAuth = {
    getStatus: vi.fn(async () => ({
      signedIn: Boolean(currentUser),
      user: currentUser,
      picture: null,
    })),
    signIn: vi.fn(async () => {
      if (canceled) return { canceled: true };
      currentUser = signInResult || { username: 'alice' };
      globalThis.puter = {
        env: 'web',
        ai: { chat: vi.fn(), txt2img: vi.fn(), txt2speech: vi.fn(), speech2txt: vi.fn() },
        auth: {
          isSignedIn: () => Boolean(currentUser),
          getUser: async () => currentUser,
          getProfilePicture: async () => null,
          signOut: async () => { currentUser = null; },
        },
        fs: {
          write: vi.fn(async (path) => ({ path, name: path.split('/').pop() })),
        },
      };
      return { user: currentUser, picture: null };
    }),
    signOut: vi.fn(async () => {
      currentUser = null;
    }),
  };

  const ffmpegExport = {
    getCapabilities: vi.fn(async () => ({ available: true, encoders: ['libx264'], hardware: false })),
    showSaveDialog: vi.fn(async () => ({ canceled: false, filePath: 'C:\\Exports\\out.mp4' })),
    start: vi.fn(async () => ({ sessionId: 's1' })),
    writeVideo: vi.fn(async () => {}),
    writeAudio: vi.fn(async () => {}),
    finish: vi.fn(async () => ({ ok: true })),
    cancel: vi.fn(async () => {}),
  };

  return {
    isDesktop: true,
    platform: 'win32',
    arch: 'x64',
    storage,
    puterAuth,
    ffmpegExport,
  };
}

describe('Optional Puter Sign-In for Sibcut Desktop', () => {
  let root;
  const disposables = [];

  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    document.body.replaceChildren();
    root = document.createElement('div');
    document.body.append(root, Object.assign(document.createElement('div'), { id: 'live-region' }));
    delete globalThis.puter;
    delete window.sibcutDesktop;
  });

  afterEach(() => {
    while (disposables.length) {
      const d = disposables.pop();
      d?.dispose?.();
      d?.close?.();
    }
    document.querySelectorAll('.menu, .dialog-backdrop, .toast').forEach((el) => el.remove());
    document.body.replaceChildren();
    delete globalThis.puter;
    delete window.sibcutDesktop;
    vi.restoreAllMocks();
  });

  it('starts offline on Desktop without prompting for Puter sign-in and keeps local editing & FFmpeg export working', async () => {
    const bridge = createMockDesktopBridge();
    window.sibcutDesktop = bridge;

    expect(isDesktop()).toBe(true);
    expect(getDesktopBridge()).toBe(bridge);
    expect(getFfmpegExportBridge()).toBe(bridge.ffmpegExport);

    const account = createDesktopAccount({ bridge });
    await account.checkStatus();

    expect(bridge.puterAuth.signIn).not.toHaveBeenCalled();
    expect(account.user).toBeNull();
    expect(account.status).toBe('signed-out');
    expect(account.isSignedIn).toBe(false);

    const library = new Library(desktopBackend(bridge, 'library'), { coverCache: desktopBackend(bridge, 'cache') });
    const project = await library.createProject({ name: 'Offline Film', ratio: '16:9' });

    const home = new Home(root, {
      library,
      account,
      onOpen: vi.fn(),
      onCreate: vi.fn(),
      onImportFiles: vi.fn(),
    });
    disposables.push(home);
    await home.load();

    expect(home.projects.map((p) => p.name)).toEqual(['Offline Film']);
    expect(root.querySelector('.storage-where').textContent).toContain('Saved locally on this PC');
    expect(root.querySelector('.side-user').textContent).toBe('Local (Offline)');
    expect(bridge.puterAuth.signIn).not.toHaveBeenCalled();

    const store = new EditorStore(project);
    expect(aiAvailable({ library, account, store })).toBe(false);
    expect(reviewAvailable({ library, account, store })).toBe(false);

    const caps = await getFfmpegExportBridge().getCapabilities();
    expect(caps.available).toBe(true);
    expect(bridge.puterAuth.signIn).not.toHaveBeenCalled();
  });

  it('gates AI assistant behind optional Puter sign-in and resumes cleanly once authenticated', async () => {
    const bridge = createMockDesktopBridge({ signInResult: { username: 'alice' } });
    window.sibcutDesktop = bridge;
    const account = createDesktopAccount({ bridge });
    const library = new Library(desktopBackend(bridge, 'library'));
    const p = fixture();
    onMain(p, clip('video', 0, 4));
    const store = new EditorStore(p);

    const panel = createAiPanel({ store, library, account, editor: { el: root } });
    disposables.push(panel);
    root.append(panel.el);
    panel.open();

    const signInArea = panel.el.querySelector('.ai-signin');
    expect(signInArea.hidden).toBe(false);
    const signInBtn = signInArea.querySelector('button');
    expect(signInBtn.textContent).toContain('Sign in to Puter');

    signInBtn.click();
    await vi.waitFor(() => expect(account.user?.username).toBe('alice'));

    expect(bridge.puterAuth.signIn).toHaveBeenCalledTimes(1);
    expect(signInArea.hidden).toBe(true);
    expect(panel.el.querySelector('.ai-log').hidden).toBe(false);
    expect(panel.el.querySelector('.ai-composer').hidden).toBe(false);
  });

  it('gates AI picture generation behind optional Puter sign-in and refreshes the Assets panel on sign-in', async () => {
    const bridge = createMockDesktopBridge({ signInResult: { username: 'alice' } });
    window.sibcutDesktop = bridge;
    const account = createDesktopAccount({ bridge });
    const library = new Library(desktopBackend(bridge, 'library'));
    const p = fixture();
    const store = new EditorStore(p);
    const ctx = { store, library, account, media: { poster: vi.fn(async () => null) }, actions: { importFiles: vi.fn(), addAsset: vi.fn() } };

    const genSignedOut = generatePanel(ctx);
    expect(genSignedOut.el.textContent).toContain('Sign in to generate pictures');

    const assets = createAssetsPanel(ctx);
    disposables.push(assets);
    root.append(assets.el);
    assets.show('captions');
    expect(assets.el.textContent).not.toContain('Sign in to generate captions');
    expect(assets.el.querySelector('a[href="https://gemini.google.com/app"]')).not.toBeNull();

    await account.onSignIn();
    expect(aiAvailable(ctx)).toBe(true);
    expect(assets.el.textContent).not.toContain('Sign in to generate captions');
    const genSignedIn = generatePanel(ctx);
    expect(genSignedIn.el.querySelector('#gen-text')).not.toBeNull();
  });

  it('gates cloud backup behind optional Puter sign-in and resumes upload once authenticated without altering local projects', async () => {
    const bridge = createMockDesktopBridge({ signInResult: { username: 'alice' } });
    window.sibcutDesktop = bridge;
    const account = createDesktopAccount({ bridge });
    const library = new Library(desktopBackend(bridge, 'library'));
    const project = createProject({ name: 'Cloud Backup Test', ratio: '16:9' });
    await library.saveProject(project);

    const res = await backupProjectToPuter(library, project.id, { account });

    expect(bridge.puterAuth.signIn).toHaveBeenCalledTimes(1);
    expect(res.ok).toBe(true);
    expect(globalThis.puter.fs.write).toHaveBeenCalledTimes(1);
    const [targetPath] = globalThis.puter.fs.write.mock.calls[0];
    expect(targetPath).toMatch(/^\/alice\/Documents\/Sibcut Backups\/Cloud Backup Test.*\.zip$/);

    const localProjects = await library.listProjects();
    expect(localProjects.map((x) => x.id)).toContain(project.id);
  });

  it('returns canceled from cloud backup if the user cancels sign-in', async () => {
    const bridge = createMockDesktopBridge({ canceled: true });
    window.sibcutDesktop = bridge;
    const account = createDesktopAccount({ bridge });
    const library = new Library(desktopBackend(bridge, 'library'));
    const project = createProject({ name: 'Local Stay', ratio: '16:9' });
    await library.saveProject(project);

    const res = await backupProjectToPuter(library, project.id, { account });
    expect(res).toEqual({ ok: false, canceled: true });
    expect(account.user).toBeNull();
    expect(account.status).toBe('signed-out');
  });

  it('gates review sharing and review comments behind optional Puter sign-in and resumes cleanly once authenticated', async () => {
    const bridge = createMockDesktopBridge({ signInResult: { username: 'alice' } });
    window.sibcutDesktop = bridge;
    const account = createDesktopAccount({ bridge });
    const library = new Library(desktopBackend(bridge, 'library'));
    const p = fixture();
    onMain(p, clip('video', 0, 4));
    const store = new EditorStore(p);
    const ctx = { store, library, account };

    const ensureWorker = vi.fn(async () => 'https://worker.puter.mock');
    const call = vi.fn(async () => ({ review: null }));
    const dlg = openShareDialog(ctx, { deps: { ensureWorker, call } });
    disposables.push(dlg);

    expect(dlg.el.textContent).toContain('Sharing for review needs a Puter account');
    const signInBtn = [...dlg.el.querySelectorAll('button')].find((b) => b.textContent.includes('Sign in to Puter'));
    expect(signInBtn).toBeTruthy();

    signInBtn.click();
    await vi.waitFor(() => expect(call).toHaveBeenCalledWith(expect.anything(), 'https://worker.puter.mock', expect.objectContaining({ op: 'review.find' })));
    const activeDialogs = [...document.querySelectorAll('.rv-share-dialog')];
    expect(activeDialogs.some((d) => d.textContent.includes('New version'))).toBe(true);

    // Also verify review panel resumes on sign-in
    await account.onSignOut();
    const reviewPanel = createReviewPanel(ctx, { deps: { ensureWorker, call } });
    disposables.push(reviewPanel);
    root.append(reviewPanel.el);
    reviewPanel.toggle(true);
    await vi.waitFor(() => expect(reviewPanel.el.textContent).toContain('Review comments need a Puter account'));

    const panelSignIn = [...reviewPanel.el.querySelectorAll('button')].find((b) => b.textContent.includes('Sign in to Puter'));
    panelSignIn.click();
    await vi.waitFor(() => expect(reviewPanel.el.textContent).toContain('This project has not been shared for review yet'));
  });

  it('allows checking Puter status and signing out from the app without affecting local .sibcut Projects', async () => {
    const bridge = createMockDesktopBridge({ signInResult: { username: 'alice' } });
    window.sibcutDesktop = bridge;
    const account = createDesktopAccount({ bridge });
    const library = new Library(desktopBackend(bridge, 'library'));
    const project = await library.createProject({ name: 'Keep Me Local', ratio: '16:9' });

    const home = new Home(root, {
      library,
      account,
      onOpen: vi.fn(),
      onCreate: vi.fn(),
      onImportFiles: vi.fn(),
    });
    disposables.push(home);
    await home.load();

    const acctBtn = accountButton(account);
    root.append(acctBtn);
    acctBtn.click();
    let menu = document.querySelector('.menu');
    expect(menu.textContent).toContain('Not signed in (Local mode)');
    expect(menu.textContent).toContain('Sign in to Puter');
    acctBtn.click(); // close menu

    await account.onSignIn();
    expect(root.querySelector('.side-user').textContent).toBe('alice');
    expect(acctBtn.getAttribute('aria-label')).toBe('Account: alice');

    acctBtn.click();
    menu = document.querySelector('.menu');
    expect(menu.textContent).toContain('alice');
    expect(menu.textContent).toContain('Sign out of Puter');

    const signOutItem = [...menu.querySelectorAll('[role="menuitem"]')].find((el) => el.textContent.includes('Sign out of Puter'));
    signOutItem.click();
    await vi.waitFor(() => expect(account.user).toBeNull());

    expect(bridge.puterAuth.signOut).toHaveBeenCalledTimes(1);
    expect(root.querySelector('.side-user').textContent).toBe('Local (Offline)');
    expect(acctBtn.getAttribute('aria-label')).toBe('Account');

    const projectsAfterSignOut = await library.listProjects();
    expect(projectsAfterSignOut.map((x) => x.id)).toEqual([project.id]);
    expect(projectsAfterSignOut[0].name).toBe('Keep Me Local');
  });
});
