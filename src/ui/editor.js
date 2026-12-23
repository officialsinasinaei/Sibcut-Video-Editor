/**
 * The editing workspace: title bar, assets panel, player, details panel and
 * timeline, with resizable splits, global shortcuts and autosave.
 */
import { h, announce, clamp } from '../lib/dom.js';
import { appTitle, isDesktop, getDesktopBridge, getDesktopProjectFiles } from '../desktop/bridge.js';
import { openSibcutProjectFile, saveSibcutProjectFileAs, fileBaseName } from '../storage/desktop-project.js';
import { appIcon } from '../lib/icons.js';
import { shortcutLabel } from '../lib/shortcuts.js';
import { timecode } from '../lib/time.js';
import { EditorStore } from '../model/store.js';
import { AutoSaver } from '../storage/auto-saver.js';
import { Player } from '../engine/player.js';
import { MediaService } from '../media/media-service.js';
import { ProxyManager } from '../media/proxy-manager.js';
import { proxyMode } from '../model/proxy.js';
import { syncProjectFonts } from '../media/fonts.js';
import { createActions } from './actions.js';
import { createTimelineActions } from './timeline-actions.js';
import { createCommands } from './commands.js';
import { createTopbar, LAYOUTS } from './topbar.js';
import { createAssetsPanel } from './panels/index.js';
import { createInspector } from './inspector/index.js';
import { createPlayerView } from './player-view.js';
import { createTimeline } from './timeline/timeline.js';
import { createMobileChrome } from './mobile.js';
import { openExportDialog } from './export-dialog.js';
import { openVoiceoverDialog } from './voiceover-dialog.js';
import { openProjectSettings } from './project-settings.js';
import { openDialog, toast, installTooltips, setTooltipShortcuts } from './dialog.js';
import { confirmLeave, finishUploads } from './leave.js';
import { openShortcutsDialog } from './shortcuts-dialog.js';
import { createHistoryPanel } from './history-panel.js';
import { renderStill } from '../engine/exporter.js';
import { openPreferences, pref, onPrefsChange } from './preferences-dialog.js';
import { prefs, setPref, onThemeChange } from './prefs.js';

// Side panel width limits, and the narrowest player kept between them (the grid's minmax in editor.css).
const PANEL_LIMITS = { left: [240, 720], right: [260, 640] };
const MIN_PLAYER = 280;
const RESIZERS = 8;
/** Run the command for a keydown (where: see commands.handleKey), keeping the key from the browser. */
function runKey(commands, e, where) {
  if (!commands.handleKey(e, { where })) return;
  e.preventDefault();
  e.stopPropagation();
}

/** Elements where typed keys are text, not editor shortcuts. */
const TYPING_FIELDS = 'input:not([type=range]):not([type=checkbox]):not([type=radio]):not([type=color]), textarea, select, [contenteditable="true"]';

/** The gallery cover is saved this long after the last edit (then when the browser is idle). */
const COVER_DELAY = 8000;

/** Run fn when the browser is idle (soon after, at the latest). Returns { cancel }. */
function whenIdle(fn) {
  if (typeof requestIdleCallback === 'function') {
    const id = requestIdleCallback(fn, { timeout: 4000 });
    return { cancel: () => cancelIdleCallback(id) };
  }
  const id = setTimeout(fn, 0);
  return { cancel: () => clearTimeout(id) };
}

/**
 * Side panel widths that fit in `room` px together. Wider panels give up their
 * extra width in proportion; neither goes below its minimum.
 */
export function fitPanelWidths(left, right, room) {
  const over = left + right - room;
  if (!(over > 0)) return [left, right];
  const spareL = Math.max(0, left - PANEL_LIMITS.left[0]);
  const spareR = Math.max(0, right - PANEL_LIMITS.right[0]);
  const k = spareL + spareR ? Math.min(1, over / (spareL + spareR)) : 0;
  return [Math.round(left - spareL * k), Math.round(right - spareR * k)];
}

export class Editor {
  constructor(root, { library, project, claim, account, onExit, onNewProject, onOpenProject }) {
    this.root = root;
    this.library = library;
    // This tab's claim on the project (see Library.claimProject), let go on dispose.
    this._claim = claim;
    const store = new EditorStore(project, { toggles: prefs().toggles });
    this.store = store;
    store.on('toggles', () => setPref('toggles', { ...store.toggles }));
    this.saver = new AutoSaver(library, store);
    this.media = new MediaService(library);
    // Proxy media for heavy footage: a device cache, remembered lists in the preferences.
    this.proxies = new ProxyManager({ library, memory: { get: () => prefs().proxyMemory, set: (v) => setPref('proxyMemory', v) } });
    this.media.proxies = this.proxies;
    // Uploaded fonts are registered with the browser before text draws with them.
    syncProjectFonts(library, project);

    const ctx = {
      editor: this,
      store,
      library,
      media: this.media,
      proxies: this.proxies,
      saver: this.saver,
      account,
      exitToHome: () => this.exit(),
      newProject: () => this.exit({ create: true }),
      openProject: onOpenProject ? (id) => this.exit({ open: id }) : null,
      openExport: () => {
        // Exports cover the whole project, so leave any compound clip being edited.
        while (store.nest?.length) store.closeCompound();
        return openExportDialog(ctx);
      },
      openVoiceover: () => openVoiceoverDialog(ctx),
      openRecord: (mode) => import('./record-dialog.js').then((m) => m.openRecordDialog(ctx, mode ? { mode } : {})),
      openShortcuts: () => this.openShortcuts(),
      openProjectSettings: () => openProjectSettings(ctx),
      openAbout: () => this.openAbout(),
      openImport: () => ctx.assets?.openImport(),
      applyLayout: (id) => this.applyLayout(id),
      openPreferences: () => openPreferences(ctx),
      toggleLoop: () => {
        setPref('loopPlayback', !pref('loopPlayback'));
        ctx.player.loop = pref('loopPlayback');
        announce(ctx.player.loop ? 'Loop playback on' : 'Loop playback off');
      },
      openCrop: (id) => import('./crop-dialog.js').then((m) => m.openCropDialog(ctx, id)),
      openTracking: (id) => import('./tracking-dialog.js').then((m) => m.openTrackingDialog(ctx, id)),
      exportStill: () => this.exportStill(),
      snapshotToMedia: () => this.exportStill({ toMedia: true }),
      saveNow: async () => {
        await this.saver.save();
        if (this.saver.status === 'error') toast("Couldn't save. Retrying...", { kind: 'error' });
        else announce('Saved');
      },
      openProjectFile: getDesktopProjectFiles()?.openDialog ? async () => {
        try {
          const opened = await openSibcutProjectFile(library);
          if (opened) this.exit({ open: opened.project.id });
        } catch (err) {
          toast(err?.message || "Couldn't open the .sibcut project file.", { kind: 'error' });
        }
      } : null,
      saveProjectAs: getDesktopProjectFiles()?.saveDialog ? async () => {
        try {
          const filePath = await saveSibcutProjectFileAs(library, store.project);
          if (filePath) toast(`Saved to ${fileBaseName(filePath)}`, { kind: 'success' });
        } catch (err) {
          toast(err?.message || "Couldn't save the .sibcut project file.", { kind: 'error' });
        }
      } : null,
    };
    this.ctx = ctx;
    this.onExit = onExit;
    this.onNewProject = onNewProject;
    this.onOpenProject = onOpenProject;
    ctx.actions = createActions(ctx);
    ctx.timelines = createTimelineActions(ctx);
    ctx.commands = createCommands(ctx);

    // Player canvas is created up front so the engine exists before views mount.
    const canvas = h('canvas.player-canvas', { 'aria-hidden': 'true' });
    ctx.player = new Player({ store, library, canvas, proxies: this.proxies });
    ctx.player.canvas = canvas;
    ctx.player.loop = pref('loopPlayback');
    this._offPrefs = onPrefsChange(() => (ctx.player.loop = pref('loopPlayback')));
    if (!ctx.player.supported) toast('Your browser does not support WebGL2, so the preview is unavailable. Export still needs WebGL2 too.', { kind: 'error', duration: 10000 });

    const topbar = createTopbar(ctx);
    this._topbar = topbar;
    ctx.assets = createAssetsPanel(ctx);
    ctx.playerView = createPlayerView(ctx);
    ctx.inspector = createInspector(ctx);
    ctx.timeline = createTimeline(ctx);

    const p = prefs();
    const heading = h('h1.sr-only', `${project.name} - Video Studio editor`);
    // The workspace and, beside it, the AI sidebar (added once the mobile chrome knows the layout).
    const body = h('div.editor-body',
      h('main#main.workspace', { tabindex: '-1' },
        heading,
        h('div.upper',
          ctx.assets.el,
          this._resizer('v', 'left'),
          ctx.playerView.el,
          this._resizer('v', 'right'),
          ctx.inspector.el,
        ),
        this._resizer('h', 'upper'),
        ctx.timeline.el,
      ),
    );
    this.el = h('div.editor', { style: { '--left-w': `${p.leftW}px`, '--right-w': `${p.rightW}px`, '--upper': String(p.upperH) } },
      topbar.el,
      body,
    );
    ctx.history = createHistoryPanel(ctx);
    this.el.append(ctx.history.el);
    ctx.mobile = createMobileChrome(ctx, this.el);
    root.replaceChildren(this.el);
    root.removeAttribute('aria-busy');
    // The saved panel widths are kept; the ones shown are fitted to the space there is.
    this._panelW = { left: p.leftW, right: p.rightW };
    this._workspace = body.querySelector('.workspace');
    this._fitObserver = new ResizeObserver(() => this.fitPanels());
    this._fitObserver.observe(this._workspace);
    this.fitPanels();
    // Rulers are drawn on canvases in theme colors, so redraw them when the theme changes.
    this._offTheme = onThemeChange(() => {
      ctx.timeline.render?.(true);
      ctx.playerView.relayout?.();
    });
    installTooltips();
    this._offTipKeys = setTooltipShortcuts((id) => {
      const key = ctx.commands.keyFor(id);
      return key ? shortcutLabel(key) : '';
    });

    this._onKey = (e) => this.onKey(e);
    document.addEventListener('keydown', this._onKey);
    // Fields that keep their keys to themselves (stopPropagation) still let Save and the like through.
    this._onFieldKey = (e) => this.onFieldKey(e);
    document.addEventListener('keydown', this._onFieldKey, true);
    this._onUnload = (e) => {
      // pageLeaving: the user already chose to leave (signing out, closing the window).
      if (!this.pageLeaving && (store.dirty || library.unsavedMedia || ctx.imports?.size)) {
        this.saver.save();
        e.preventDefault();
        e.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', this._onUnload);
    const desktopWin = getDesktopBridge()?.window;
    if (desktopWin?.onCloseCheck && desktopWin?.onSaveBeforeClose) {
      this._desktopWin = desktopWin;
      this._offCloseCheck = desktopWin.onCloseCheck(() => ({
        dirty: Boolean(store.dirty),
        unsavedMedia: Number(library.unsavedMedia) || 0,
        importing: Boolean(ctx.imports?.size),
        activeWork: this._detectActiveWork(),
      }));
      this._offSaveBeforeClose = desktopWin.onSaveBeforeClose(async () => {
        try {
          this.ctx.player?.pause();
          while (this.ctx.imports?.size) await Promise.allSettled([...this.ctx.imports]);
          await this.saver.flush();
          const mediaLeft = await finishUploads(this.library);
          if (this.store.dirty || this.ctx.imports?.size) {
            return { ok: false, error: 'Some changes are still unsaved.' };
          }
          if (mediaLeft > 0) {
            return { ok: false, error: `${mediaLeft} media file${mediaLeft === 1 ? '' : 's'} couldn't be saved.` };
          }
          this.pageLeaving = true;
          return { ok: true };
        } catch (err) {
          return { ok: false, error: err?.message || "Couldn't save your changes." };
        }
      });
      desktopWin.setCloseGuard?.(true);
    }
    ctx.playerView.mounted?.();
    ctx.timeline.mounted?.();
    const appName = appTitle();
    document.title = `${project.name} - ${appName}`;
    store.on('change', () => {
      document.title = `${store.project.name} - ${appName}`;
      const title = `${store.project.name} - Video Studio editor`;
      if (heading.textContent !== title) heading.textContent = title;
    });
    // The store refuses edits that would lose work when saved, and says which.
    store.on('limit', ({ kind, max }) => {
      if (kind === 'compound-depth') toast(`Compound clips can sit inside each other ${max} deep at most.`, { kind: 'info' });
    });
    this._coverTimer = null;
    this._coverIdle = null;
    store.on('change', () => this._scheduleCover());
    // Leaving the tab (or closing it): save a cover still waiting now.
    this._onHidden = () => {
      if (document.visibilityState === 'hidden' && this._coverDue) this.saveCover();
    };
    document.addEventListener('visibilitychange', this._onHidden);
    this._watchProxies();
    // Media whose file is gone would just show black: say so and offer to relink.
    ctx.actions.checkMissingMedia?.({ notify: true });
  }

  _resizer(dir, which) {
    const label = which === 'upper' ? 'Resize timeline' : which === 'left' ? 'Resize media panel' : 'Resize details panel';
    // A focusable separator needs a value: panel width in pixels, or the timeline's share of the height in percent.
    const p = prefs();
    const [min, max, now] = which === 'left' ? [...PANEL_LIMITS.left, p.leftW] : which === 'right' ? [...PANEL_LIMITS.right, p.rightW] : [20, 75, Math.round((1 - p.upperH) * 100)];
    const el = h(`div.resizer.${dir}`, { role: 'separator', tabindex: '0', 'aria-label': label, 'aria-orientation': dir === 'v' ? 'vertical' : 'horizontal', 'aria-valuemin': min, 'aria-valuemax': max, 'aria-valuenow': now });
    if (which !== 'upper') (this._panelResizers ||= {})[which] = el;
    const apply = (delta) => {
      if (which === 'left' || which === 'right') {
        // Resize from what is shown, never past the room left by the other panel and the player.
        const room = this._panelRoom();
        const [left, right] = this.shownPanelWidths(room);
        const [w, other] = which === 'left' ? [left + delta, right] : [right - delta, left];
        const [lo, hi] = PANEL_LIMITS[which];
        const next = clamp(w, lo, Math.max(lo, Math.min(hi, room - other)));
        this._panelW = which === 'left' ? { left: next, right } : { left, right: next };
        setPref('leftW', this._panelW.left);
        setPref('rightW', this._panelW.right);
        this.fitPanels();
        return;
      }
      const s = this.el.style;
      const ws = this.el.querySelector('.workspace').getBoundingClientRect();
      const cur = parseFloat(s.getPropertyValue('--upper')) || 0.56;
      const v = clamp(cur + delta / ws.height, 0.25, 0.8);
      s.setProperty('--upper', String(v));
      setPref('upperH', v);
      el.setAttribute('aria-valuenow', String(Math.round((1 - v) * 100)));
      this.ctx.playerView.relayout?.();
    };
    el.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      el.setPointerCapture(e.pointerId);
      el.classList.add('dragging');
      let last = dir === 'v' ? e.clientX : e.clientY;
      const move = (ev) => {
        const cur = dir === 'v' ? ev.clientX : ev.clientY;
        apply(cur - last);
        last = cur;
      };
      const up = () => {
        el.classList.remove('dragging');
        el.removeEventListener('pointermove', move);
        el.removeEventListener('pointerup', up);
        el.removeEventListener('pointercancel', up);
      };
      el.addEventListener('pointermove', move);
      el.addEventListener('pointerup', up);
      el.addEventListener('pointercancel', up);
    });
    el.addEventListener('keydown', (e) => {
      const k = e.key;
      const stepPx = e.shiftKey ? 48 : 12;
      if ((dir === 'v' && k === 'ArrowLeft') || (dir === 'h' && k === 'ArrowUp')) apply(-stepPx);
      else if ((dir === 'v' && k === 'ArrowRight') || (dir === 'h' && k === 'ArrowDown')) apply(stepPx);
      else return;
      e.preventDefault();
      e.stopPropagation();
    });
    return el;
  }

  /**
   * Keys typed in a text field (seen before the field, which may keep them to itself): Save,
   * Export, Preferences and Keyboard shortcuts still work instead of the browser's own.
   */
  onFieldKey(e) {
    if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
    const t = e.target;
    if (t.closest?.('.menu') || !t.matches?.(TYPING_FIELDS)) return;
    const where = document.querySelector('dialog[open]') ? 'dialog' : 'field';
    runKey(this.ctx.commands, e, where);
  }

  onKey(e) {
    if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
    const t = e.target;
    // With a dialog open only Save works (instead of the browser's Save page).
    if (document.querySelector('dialog[open]')) return void runKey(this.ctx.commands, e, 'dialog');
    if (t.closest?.('.menu')) return;
    if (t.matches?.(TYPING_FIELDS)) {
      // Undo inside text fields belongs to the field, but Escape leaves it.
      if (e.key === 'Escape') t.blur();
      return;
    }
    // Enter activates focused buttons and check boxes; Space plays/pauses everywhere outside text fields and selects.
    if (e.key === 'Enter' && t.matches?.('button, [role=button], [role=tab], [role=radio], [role=switch], [role=checkbox], input[type=checkbox], input[type=color], a') && !t.closest('[data-space-plays]')) return;
    // Arrow keys belong to sliders, tab lists and the timeline's own navigation.
    if (e.key.startsWith('Arrow') && (t.matches?.('input[type=range], [role=tab], [role=radio], [role=separator], [role=slider]') || t.closest?.('[data-own-arrows]'))) return;
    runKey(this.ctx.commands, e);
  }

  /**
   * Render the frame at the playhead at full project resolution as a PNG:
   * downloaded, or added to the project's media (toMedia).
   */
  async exportStill({ toMedia = false } = {}) {
    const { store } = this.ctx;
    if (store.duration <= 0) {
      toast('Add something to the timeline first.', { kind: 'info' });
      return;
    }
    try {
      const t = Math.min(store.time, Math.max(0, store.duration - 1));
      const bmp = await renderStill(store.project, this.library, t, { maxWidth: store.project.settings.width });
      const c = document.createElement('canvas');
      c.width = bmp.width;
      c.height = bmp.height;
      c.getContext('2d').drawImage(bmp, 0, 0);
      bmp.close?.();
      const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
      if (!blob) throw new Error('Could not encode the image.');
      const stamp = timecode(t, store.fps).replace(/:/g, '-');
      const name = `${store.project.name} ${stamp}.png`.replace(/[\\/:*?"<>|]+/g, ' ');
      if (toMedia) {
        await this.ctx.actions.importFiles([new File([blob], name, { type: 'image/png' })]);
        toast('Frame saved to media.', { kind: 'success' });
        return;
      }
      const a = h('a', { href: URL.createObjectURL(blob), download: name });
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 4000);
      announce('Frame exported');
    } catch (err) {
      console.error(err);
      toast(err?.message || 'Could not export this frame.', { kind: 'error' });
    }
  }

  /** Resize the panels to a named arrangement (see LAYOUTS). */
  applyLayout(id) {
    const l = LAYOUTS.find((x) => x.id === id) || LAYOUTS[0];
    const st = this.el.style;
    this._panelW = { left: l.leftW, right: l.rightW };
    st.setProperty('--upper', String(l.upperH));
    setPref('leftW', l.leftW);
    setPref('rightW', l.rightW);
    setPref('upperH', l.upperH);
    setPref('layout', l.id);
    this.el.querySelector('.resizer.h')?.setAttribute('aria-valuenow', String(Math.round((1 - l.upperH) * 100)));
    this.fitPanels({ relayout: false });
    this.ctx.playerView.relayout?.();
    this.ctx.assets.relayout?.();
    this.ctx.timeline.render?.(true);
    announce(`${l.label} layout`);
  }

  openShortcuts() {
    openShortcutsDialog(this.ctx.commands);
  }

  openAbout() {
    const desktop = isDesktop();
    openDialog({
      title: `About ${desktop ? 'Sibcut' : 'Video Studio'}`,
      className: 'small',
      body: h('div.about',
        h('div.about-logo', appIcon(64)),
        h('p', 'A multi-track video editor built on WebCodecs hardware decoding/encoding, WebGL2 compositing, and WebAssembly/native codecs.'),
        desktop
          ? h('p', 'Projects and Media Assets are stored locally on your PC.')
          : h('p', 'Projects and media are saved locally in your browser.'),
      ),
    });
  }

  /**
   * Save the cover once editing pauses. It renders the frame on its own (a
   * few milliseconds with a graphics card, much more without), so it waits
   * for a quiet moment and then for the browser to be idle.
   */
  _scheduleCover() {
    if (this._disposed) return;
    this._cancelCover();
    this._coverDue = true;
    this._coverTimer = setTimeout(() => {
      this._coverTimer = null;
      this._coverIdle = whenIdle(() => {
        this._coverIdle = null;
        this.saveCover();
      });
    }, COVER_DELAY);
  }

  _cancelCover() {
    this._coverController?.abort();
    this._coverController = null;
    clearTimeout(this._coverTimer);
    this._coverTimer = null;
    this._coverIdle?.cancel();
    this._coverIdle = null;
  }

  /**
   * Save the gallery cover: the cover frame (1 s in unless one is chosen),
   * rendered on its own like a still export so the live preview is never
   * moved. While playing it waits for the next pause.
   */
  async saveCover() {
    const { store, player } = this.ctx;
    if (this._disposed || !player?.supported || store.duration <= 0) return;
    if (player.playing) {
      this._scheduleCover();
      return;
    }
    this._cancelCover();
    this._coverDue = false;
    const controller = new AbortController();
    this._coverController = controller;
    const project = store.project;
    try {
      const t = project.cover?.time ?? Math.min(store.duration - 1, 1_000_000);
      if (controller.signal.aborted) return;
      const bmp = await renderStill(project, this.library, t, { maxWidth: 480, signal: controller.signal });
      const c = document.createElement('canvas');
      try {
        if (controller.signal.aborted) return;
        c.width = bmp.width;
        c.height = bmp.height;
        c.getContext('2d').drawImage(bmp, 0, 0);
      } finally {
        bmp.close?.();
      }
      const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.82));
      if (blob && !controller.signal.aborted) await this.library.saveCover(project.id, blob);
    } catch {
      /* covers are cosmetic */
    } finally {
      if (this._coverController === controller) this._coverController = null;
    }
  }

  /** Keep proxies in step with the project: make wanted ones, stop work for removed media. */
  _watchProxies() {
    const { store } = this;
    const proxies = this.proxies;
    let sig = '';
    const sync = (force = false) => {
      const p = store.project;
      const next = `${proxyMode(p)}|${Object.values(p.assets).map((a) => a.hash).join(',')}`;
      if (!force && next === sig) return;
      sig = next;
      proxies.sync(p);
    };
    proxies.init().then(() => sync(true), () => {});
    this._offProxySync = [
      store.on('change', () => sync()),
      proxies.on('change', (e) => {
        if (e?.slow) sync(true);
      }),
    ];
  }

  /**
   * Save before the editor closes. When the edits can't be saved, ask whether
   * to leave anyway; resolves false to stay (autosave keeps retrying).
   * waitForUploads: also wait for media uploads (the page is going away).
   */
  prepareToLeave({ waitForUploads = false } = {}) {
    // Leaving for Home keeps uploads alive, but closing the page does not. A page-close
    // request arriving during an editor-only save must still check the media afterwards.
    // Share that follow-up too, so repeated close requests ask only once.
    if (this._leavingPage) return this._leavingPage;
    if (waitForUploads && this._leaving && !this._leavingWaitForUploads) {
      this._leavingPage = this._leaving.then(async (ok) => {
        if (!ok) return false;
        return this._saveBeforeLeaving(true);
      }).finally(() => (this._leavingPage = null));
      return this._leavingPage;
    }
    if (!this._leaving) this._leavingWaitForUploads = waitForUploads;
    // Asked twice (a double click, the window closing while asking): one question.
    this._leaving ||= (async () => {
      this.ctx.player?.pause();
      return this._saveBeforeLeaving(waitForUploads);
    })().finally(() => (this._leaving = null));
    return this._leaving;
  }

  /** Reads and edits can begin during any await; leave only after their latest state is saved. */
  async _saveBeforeLeaving(waitForUploads) {
    let saved, media;
    do {
      // Drain new reads too, rather than only the set present when leaving began.
      while (this.ctx.imports?.size) await Promise.allSettled([...this.ctx.imports]);
      saved = true;
      try {
        await this.saver.flush();
      } catch {
        saved = false;
      }
      // Media still uploading keeps going after the editor closes, but not after the page does.
      media = waitForUploads ? await finishUploads(this.library) : 0;
    } while (this.ctx.imports?.size || (saved && this.store.dirty));
    if (saved && !media) return true;
    return confirmLeave(this.library, { edits: !saved, media });
  }

  /** Leave for the home screen (or another project). Resolves false when the user chose to stay. */
  async exit(opts = {}) {
    // One exit at a time: a second click while leaving does nothing.
    if (this._disposed || this._exiting) return false;
    this._exiting = true;
    try {
      if (!(await this.prepareToLeave()) || this._disposed) return false;
      await this.saveCover();
      // Saving the cover takes a moment on a slow connection, and the editor still works
      // meanwhile: an edit made then is saved as well (or asked about) before leaving.
      if ((this.store.dirty || this.ctx.imports?.size) && (!(await this.prepareToLeave()) || this._disposed)) return false;
      this.dispose();
    } finally {
      this._exiting = false;
    }
    if (opts.open) this.onOpenProject?.(opts.open);
    else if (opts.create) this.onNewProject?.();
    else this.onExit?.();
    return true;
  }

  /** The workspace's inner width (0 when unknown). */
  _workspaceWidth() {
    const ws = this._workspace;
    if (!ws) return 0;
    const cs = getComputedStyle(ws);
    return Math.max(0, ws.clientWidth - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0));
  }

  /** Width the side panels can share: the workspace less the resizers and the narrowest player (Infinity off desktop or unknown). */
  _panelRoom(width = this._workspaceWidth()) {
    if (this.el.dataset.layout && this.el.dataset.layout !== 'desktop') return Infinity;
    return width > 0 ? width - RESIZERS - MIN_PLAYER : Infinity;
  }

  /** The side panel widths on screen: the saved ones, narrowed to fit the window. */
  shownPanelWidths(room = this._panelRoom()) {
    const [left, right] = fitPanelWidths(this._panelW.left, this._panelW.right, room);
    // The tablet layout has only the media panel beside the player.
    const width = this.el.dataset.layout === 'tablet' ? this._workspaceWidth() : 0;
    if (width > 0) return [Math.round(Math.max(PANEL_LIMITS.left[0], Math.min(left, width - RESIZERS / 2 - MIN_PLAYER))), right];
    return [left, right];
  }

  /** Show the side panels at widths that fit (after a resize, a layout preset or a drag). */
  fitPanels({ relayout = true } = {}) {
    if (!this._panelW) return;
    const width = this._workspaceWidth();
    // Too narrow for both side panels and the player (a small window with the AI sidebar open):
    // the tablet layout takes over, with Details in a sheet.
    if (width > 0) this.ctx.mobile?.setNarrowWorkspace?.(width < PANEL_LIMITS.left[0] + PANEL_LIMITS.right[0] + MIN_PLAYER + RESIZERS);
    const room = this._panelRoom(width);
    const [left, right] = this.shownPanelWidths(room);
    const st = this.el.style;
    const changed = st.getPropertyValue('--left-w') !== `${left}px` || st.getPropertyValue('--right-w') !== `${right}px`;
    st.setProperty('--left-w', `${left}px`);
    st.setProperty('--right-w', `${right}px`);
    for (const [which, w, other] of [['left', left, right], ['right', right, left]]) {
      const [lo, hi] = PANEL_LIMITS[which];
      this._panelResizers[which].setAttribute('aria-valuenow', String(Math.round(w)));
      this._panelResizers[which].setAttribute('aria-valuemax', String(Math.round(Math.max(lo, Math.min(hi, room - other)))));
    }
    if (changed && relayout) {
      this.ctx.playerView.relayout?.();
      this.ctx.assets.relayout?.();
    }
  }

  registerCloseBlocker(label, fn) {
    if (typeof fn !== 'function') return () => {};
    const entry = { label: String(label || 'work'), fn };
    (this._closeBlockers ||= new Set()).add(entry);
    return () => this._closeBlockers?.delete(entry);
  }

  _detectActiveWork() {
    if (this._closeBlockers) {
      for (const entry of this._closeBlockers) {
        try {
          if (entry.fn()) return entry.label;
        } catch {
          // Ignore faulty blocker checks so closing never hangs.
        }
      }
    }
    if (this.ctx.recording) return 'recording';
    if (document.querySelector('dialog[open] .export-running')) return 'export';
    if (document.querySelector('dialog[open] .vo-record[aria-pressed="true"]')) return 'recording';
    return null;
  }

  dispose() {
    // Leaving disposes the editor, and the next screen disposes the view it replaces: once is enough.
    if (this._disposed) return;
    this._disposed = true;
    this._offCloseCheck?.();
    this._offSaveBeforeClose?.();
    this._desktopWin?.setCloseGuard?.(false);
    this._closeBlockers?.clear();
    this._frameDialogLifetime?.abort();
    this._fitObserver?.disconnect();
    this._offTheme?.();
    this._offTipKeys?.();
    this._offPrefs?.();
    this.ctx.history?.dispose?.();
    this._cancelCover();
    document.removeEventListener('visibilitychange', this._onHidden);
    document.removeEventListener('keydown', this._onKey);
    document.removeEventListener('keydown', this._onFieldKey, true);
    window.removeEventListener('beforeunload', this._onUnload);
    this.saver.dispose();
    this._topbar?.dispose?.();
    this.ctx.mobile?.dispose?.();
    this.ctx.timeline?.dispose?.();
    this.ctx.playerView?.dispose?.();
    this.ctx.inspector?.dispose?.();
    this.ctx.assets?.dispose?.();
    this.ctx.player?.dispose();
    this._offProxySync?.forEach((off) => off());
    this.proxies.dispose();
    this.media.dispose();
    this.library.releaseMedia();
    this._claim?.release();
  }
}
