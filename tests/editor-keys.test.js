// Editor shortcuts while typing in a field or with a dialog open.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Library } from '../src/storage/library.js';
import { memoryBackend } from '../src/storage/backends.js';
import { Editor } from '../src/ui/editor.js';
import { isMac } from '../src/lib/shortcuts.js';
import { fixture, clip, onMain } from './helpers.js';

const settle = () => new Promise((r) => setTimeout(r, 20));

describe('shortcuts while typing', () => {
  let editor;
  let root;
  beforeEach(async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    document.body.replaceChildren();
    root = document.createElement('div');
    document.body.append(root, Object.assign(document.createElement('div'), { id: 'live-region' }));
    const p = fixture();
    onMain(p, clip('video', 0, 10));
    const lib = new Library(memoryBackend());
    await lib.saveProject(p);
    editor = new Editor(root, { library: lib, project: p, account: {}, onExit() {}, onNewProject() {} });
    await settle();
  });
  afterEach(() => {
    editor?.dispose();
    editor = null;
    document.querySelectorAll('dialog').forEach((d) => d.remove());
    vi.restoreAllMocks();
  });
  const press = (target, init) => {
    const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
    target.dispatchEvent(e);
    return e;
  };
  const mod = (key, code = `Key${key.toUpperCase()}`) => ({ key, code, metaKey: isMac, ctrlKey: !isMac });

  it.each([{ isComposing: true }, { keyCode: 229 }])('leaves composition keys with the text field (%j)', (composition) => {
    const input = document.createElement('input');
    root.append(input);
    input.focus();
    const save = vi.spyOn(editor.ctx.commands.get('save'), 'run');
    expect(press(input, { ...mod('s'), ...composition }).defaultPrevented).toBe(false);
    expect(save).not.toHaveBeenCalled();
    press(input, { key: 'Escape', ...composition });
    expect(document.activeElement).toBe(input);
    press(input, { key: 'Escape' });
    expect(document.activeElement).not.toBe(input);
  });

  it('plays with Space on focused controls (color swatch, button, checkbox) and leaves select/text fields alone', () => {
    const toggle = vi.spyOn(editor.ctx.player, 'toggle').mockImplementation(() => {});
    const host = root.querySelector('.inspector, .workspace');
    const swatch = Object.assign(document.createElement('input'), { type: 'color' });
    const btn = document.createElement('button');
    const sel = document.createElement('select');
    host.append(swatch, btn, sel);

    swatch.focus();
    expect(press(swatch, { key: ' ', code: 'Space' }).defaultPrevented).toBe(true);
    btn.focus();
    expect(press(btn, { key: ' ', code: 'Space' }).defaultPrevented).toBe(true);
    expect(toggle).toHaveBeenCalledTimes(2);

    // Enter on a button and Space on a <select> stay with the control.
    expect(press(btn, { key: 'Enter', code: 'Enter' }).defaultPrevented).toBe(false);
    sel.focus();
    expect(press(sel, { key: ' ', code: 'Space' }).defaultPrevented).toBe(false);
    expect(toggle).toHaveBeenCalledTimes(2);
  });

  it('saves with Mod+S in a text field instead of letting the browser save the page', () => {
    const save = vi.spyOn(editor.ctx.commands.get('save'), 'run');
    const input = Object.assign(document.createElement('input'), { type: 'text' });
    root.querySelector('.inspector, .workspace').append(input);
    input.focus();
    const e = press(input, mod('s'));
    expect(save).toHaveBeenCalledTimes(1);
    expect(e.defaultPrevented).toBe(true);
    // Editing keys stay with the field.
    const undo = vi.spyOn(editor.ctx.commands.get('undo'), 'run');
    const split = vi.spyOn(editor.ctx.commands.get('split'), 'run');
    expect(press(input, mod('z')).defaultPrevented).toBe(false);
    expect(press(input, mod('b')).defaultPrevented).toBe(false);
    expect(press(input, { key: 's', code: 'KeyS' }).defaultPrevented).toBe(false);
    expect(undo).not.toHaveBeenCalled();
    expect(split).not.toHaveBeenCalled();
    input.remove();
  });

  it('saves from a field that keeps its keys to itself, such as the project name', () => {
    const save = vi.spyOn(editor.ctx.commands.get('save'), 'run');
    const input = Object.assign(document.createElement('input'), { type: 'text' });
    input.addEventListener('keydown', (e) => e.stopPropagation());
    root.append(input);
    input.focus();
    expect(press(input, mod('s')).defaultPrevented).toBe(true);
    expect(save).toHaveBeenCalledTimes(1);
    input.remove();
  });

  it('a rebinding without the command key never takes typed letters', () => {
    editor.ctx.commands.setKeys('save', ['S']);
    const save = vi.spyOn(editor.ctx.commands.get('save'), 'run');
    const input = Object.assign(document.createElement('input'), { type: 'text' });
    root.append(input);
    input.focus();
    expect(press(input, { key: 's', code: 'KeyS' }).defaultPrevented).toBe(false);
    expect(save).not.toHaveBeenCalled();
    editor.ctx.commands.setKeys('save', null);
    input.remove();
  });

  it('saves with Mod+S while a dialog is open, and runs nothing else', () => {
    const save = vi.spyOn(editor.ctx.commands.get('save'), 'run');
    const prefs = vi.spyOn(editor.ctx.commands.get('preferences'), 'run');
    const dialog = document.createElement('dialog');
    const btn = document.createElement('button');
    dialog.append(btn);
    document.body.append(dialog);
    dialog.setAttribute('open', '');
    btn.focus();
    expect(press(btn, mod('s')).defaultPrevented).toBe(true);
    expect(save).toHaveBeenCalledTimes(1);
    expect(press(btn, mod(',', 'Comma')).defaultPrevented).toBe(false);
    expect(press(btn, { key: ' ', code: 'Space' }).defaultPrevented).toBe(false);
    expect(prefs).not.toHaveBeenCalled();
  });

  it('saves with Mod+S from a text field inside an open dialog and exposes openRecord', () => {
    const save = vi.spyOn(editor.ctx.commands.get('save'), 'run');
    const prefs = vi.spyOn(editor.ctx.commands.get('preferences'), 'run');
    const dialog = document.createElement('dialog');
    const input = Object.assign(document.createElement('input'), { type: 'text' });
    input.addEventListener('keydown', (e) => e.stopPropagation());
    dialog.append(input);
    document.body.append(dialog);
    dialog.setAttribute('open', '');
    input.focus();
    expect(press(input, mod('s')).defaultPrevented).toBe(true);
    expect(save).toHaveBeenCalledTimes(1);
    expect(press(input, mod(',', 'Comma')).defaultPrevented).toBe(false);
    expect(prefs).not.toHaveBeenCalled();
    expect(typeof editor.ctx.openRecord).toBe('function');
  });

  it('uses appTitle() in editor heading, menus, and About dialog on desktop', async () => {
    window.sibcutDesktop = { isDesktop: true };
    try {
      const p = fixture();
      p.name = 'Launch Cut';
      onMain(p, clip('video', 0, 5));
      const lib = new Library(memoryBackend());
      await lib.saveProject(p);
      const desktopRoot = document.createElement('div');
      document.body.append(desktopRoot);
      const desktopEditor = new Editor(desktopRoot, { library: lib, project: p, account: {}, onExit() {}, onNewProject() {} });
      await settle();

      expect(desktopRoot.querySelector('h1.sr-only').textContent).toBe('Launch Cut - Sibcut editor');
      desktopEditor.store.update('Rename', (proj) => { proj.name = 'Final Cut'; });
      expect(desktopRoot.querySelector('h1.sr-only').textContent).toBe('Final Cut - Sibcut editor');

      desktopRoot.querySelector('.app-menu-btn').click();
      const menuLabels = [...document.querySelectorAll('.menu [role="menuitem"]')].map((el) => el.textContent);
      expect(menuLabels.some((t) => t.includes('About Sibcut'))).toBe(true);
      expect(menuLabels.some((t) => t.includes('Video Studio'))).toBe(false);
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));

      desktopEditor.openAbout();
      expect(document.querySelector('dialog .dialog-title').textContent).toBe('About Sibcut');

      desktopEditor.dispose();
      desktopRoot.remove();
    } finally {
      delete window.sibcutDesktop;
    }
  });
});
