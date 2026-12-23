import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { getDesktopBridge, isDesktop } from '../src/desktop/bridge.js';
import { mountDesktopTitlebar } from '../src/ui/desktop-titlebar.js';

function createMockDesktopBridge({ maximized = false } = {}) {
  const listeners = new Set();
  let isMax = maximized;
  return {
    isDesktop: true,
    platform: 'win32',
    arch: 'x64',
    versions: { electron: '45.0.0', chrome: '146.0.0', node: '24.0.0' },
    window: {
      minimize: vi.fn(async () => {}),
      toggleMaximize: vi.fn(async () => {
        isMax = !isMax;
        for (const fn of listeners) fn(isMax);
        return isMax;
      }),
      close: vi.fn(async () => {}),
      isMaximized: vi.fn(async () => isMax),
      onMaximizedChange: vi.fn((cb) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      }),
    },
    app: {
      getInfo: vi.fn(async () => ({ name: 'Sibcut', version: '1.0.0', platform: 'win32', arch: 'x64' })),
    },
    _emitMaximized(next) {
      isMax = next;
      for (const fn of listeners) fn(isMax);
    },
    _listenerCount() {
      return listeners.size;
    },
  };
}

describe('desktop bridge', () => {
  afterEach(() => {
    delete window.sibcutDesktop;
    delete document.documentElement.dataset.desktop;
  });

  it('reports non-desktop when window.sibcutDesktop is absent', () => {
    delete window.sibcutDesktop;
    expect(getDesktopBridge()).toBeNull();
    expect(isDesktop()).toBe(false);
  });

  it('detects window.sibcutDesktop when exposed by preload', () => {
    const bridge = createMockDesktopBridge();
    window.sibcutDesktop = bridge;
    expect(getDesktopBridge()).toBe(bridge);
    expect(isDesktop()).toBe(true);
  });
});

describe('desktop titlebar', () => {
  beforeEach(() => {
    document.body.innerHTML = '<div id="app" class="app"></div>';
  });

  afterEach(() => {
    delete window.sibcutDesktop;
    delete document.documentElement.dataset.desktop;
    document.body.innerHTML = '';
  });

  it('does not mount when not running in Electron Desktop Shell', () => {
    const handle = mountDesktopTitlebar();
    expect(handle).toBeNull();
    expect(document.querySelector('.desktop-titlebar')).toBeNull();
    expect(document.documentElement.dataset.desktop).toBeUndefined();
  });

  it('renders Sibcut title, icon, and wired Windows controls when sibcutDesktop is present', async () => {
    const bridge = createMockDesktopBridge({ maximized: false });
    window.sibcutDesktop = bridge;

    const handle = mountDesktopTitlebar();
    expect(handle).not.toBeNull();
    expect(document.documentElement.dataset.desktop).toBe('true');

    const bar = document.querySelector('.desktop-titlebar');
    expect(bar).not.toBeNull();
    expect(bar.textContent).toContain('Sibcut');

    const minBtn = bar.querySelector('[data-window-action="minimize"]');
    const maxBtn = bar.querySelector('[data-window-action="maximize"]');
    const closeBtn = bar.querySelector('[data-window-action="close"]');
    expect(minBtn).not.toBeNull();
    expect(maxBtn).not.toBeNull();
    expect(closeBtn).not.toBeNull();
    expect(maxBtn.getAttribute('aria-label')).toBe('Maximize');

    minBtn.click();
    expect(bridge.window.minimize).toHaveBeenCalledTimes(1);

    maxBtn.click();
    await Promise.resolve();
    expect(bridge.window.toggleMaximize).toHaveBeenCalledTimes(1);
    expect(maxBtn.getAttribute('aria-label')).toBe('Restore');
    expect(bar.dataset.maximized).toBe('true');

    bridge._emitMaximized(false);
    expect(maxBtn.getAttribute('aria-label')).toBe('Maximize');
    expect(bar.dataset.maximized).toBe('false');

    closeBtn.click();
    expect(bridge.window.close).toHaveBeenCalledTimes(1);

    expect(bridge._listenerCount()).toBe(1);
    handle.dispose();
    expect(bridge._listenerCount()).toBe(0);
    expect(document.querySelector('.desktop-titlebar')).toBeNull();
  });

  it('syncs the desktop titlebar text with document.title and setTitle, reverting on empty title', async () => {
    window.sibcutDesktop = createMockDesktopBridge();
    document.title = 'Sibcut';

    const handle = mountDesktopTitlebar('Sibcut');
    const titleEl = document.querySelector('.desktop-titlebar-title');
    expect(titleEl.textContent).toBe('Sibcut');

    document.title = 'Holiday - Sibcut';
    await Promise.resolve();
    expect(titleEl.textContent).toBe('Holiday - Sibcut');

    document.title = 'Sibcut';
    await Promise.resolve();
    expect(titleEl.textContent).toBe('Sibcut');

    document.title = '';
    await Promise.resolve();
    expect(titleEl.textContent).toBe('Sibcut');

    handle.setTitle('Custom Title');
    expect(titleEl.textContent).toBe('Custom Title');
    handle.setTitle('   ');
    expect(titleEl.textContent).toBe('Sibcut');

    handle.dispose();
    document.title = 'After Dispose - Sibcut';
    await Promise.resolve();
    expect(titleEl.textContent).toBe('Sibcut');
  });
});
