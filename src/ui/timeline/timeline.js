/**
 * Timeline panel: toolbar, track headers, ruler, tracks with clips,
 * playhead, snapping, drag to move between tracks, trim handles, marquee
 * selection, transitions and drops from the assets panel.
 *
 * Clips are DOM elements (so they are focusable and labeled for assistive
 * technology), virtualized to the visible range. Filmstrips and waveforms
 * are drawn on small canvases covering only the visible part of each clip.
 */
import { h, clamp } from '../../lib/dom.js';
import { icon } from '../../lib/icons.js';
import { US, timecode, snapToFrame } from '../../lib/time.js';
import { drawRuler } from './ruler.js';
import { prefs, setPref } from '../prefs.js';
import '../../styles/organize.css';
import { createKeyframePanel } from './keyframe-panel.js';
import { pref, onPrefsChange } from '../preferences-dialog.js';
import { createTimelineCanvases } from './timeline-canvases.js';
import { createTimelineToolbar } from './timeline-toolbar.js';
import { computeRows, createHeadersRenderer } from './timeline-headers.js';
import { createClipsRenderer } from './timeline-clips.js';
import { createTimelineDrag } from './timeline-drag.js';
import { bindTimelineInput } from './timeline-ruler-input.js';
import { onCutoutProgress } from '../../engine/cutout.js';

const BASE_PAD = 16; // px before time 0 (half the view on phones, see setCentered)
const MIN_PPS = 0.5;
const MAX_PPS = 1200;

export function createTimeline(ctx) {
  const { store, player, media } = ctx;
  let PAD = BASE_PAD;
  let centered = false; // phone layout: the playhead stays in the middle and scrolling seeks
  let pps = prefs().zoom || 40;
  let rows = [];
  let renderQueued = false;
  let contentH = 0; // laid-out height of the tracks area, kept so the playhead never forces a layout
  let activeId = null; // roving focus clip
  // The clip the last mouse press landed on: the press captures the pointer to
  // the lanes, so the click and dblclick that follow are aimed at them, not the clip.
  let pressedId = null;
  // A click on empty space focuses too, but must not scroll the view to that clip.
  let pointerFocus = false;
  const clipEls = new Map();
  const trChips = new Map();

  // ---- Body ----------------------------------------------------------------
  const rulerCanvas = h('canvas.tl-ruler-canvas', { 'aria-hidden': 'true' });
  const ruler = h('div.tl-ruler', { role: 'slider', tabindex: '0', 'aria-label': 'Playhead position', 'aria-valuemin': '0', 'data-own-arrows': '' }, rulerCanvas);
  const headers = h('div.tl-headers');
  const tracksEl = h('div.tl-tracks', { 'data-space-plays': '', 'data-own-arrows': '' });
  const playhead = h('div.tl-playhead', { 'aria-hidden': 'true' }, h('div.tl-playhead-cap'));
  const previewLine = h('div.tl-preview-line', { 'aria-hidden': 'true', hidden: true });
  const snapLine = h('div.tl-snap-line', { 'aria-hidden': 'true', hidden: true });
  const insertLine = h('div.tl-insert-line', { 'aria-hidden': 'true', hidden: true });
  const marquee = h('div.tl-marquee', { 'aria-hidden': 'true', hidden: true });
  const rangeEl = h('div.tl-range', { 'aria-hidden': 'true', hidden: true });
  const content = h('div.tl-content', tracksEl, rangeEl, playhead, previewLine, snapLine, insertLine, marquee);
  const corner = h('div.tl-corner');
  const scroller = h('div.tl-scroll', h('div.tl-grid', corner, ruler, headers, content));
  const emptyHint = h('div.tl-empty', { hidden: true }, icon('film', 18), h('span', 'Drag and drop media here to start creating'));
  const toolbar = createTimelineToolbar(ctx, {
    minPps: MIN_PPS,
    maxPps: MAX_PPS,
    getPps: () => pps,
    setPps,
    previewLine,
    onToolChange(t) {
      el.classList.toggle('tool-split', t === 'split');
      el.classList.toggle('tool-forward', t === 'forwardTrack' || t === 'forwardAll');
    },
  });
  const el = h('section.panel.timeline-panel', { 'aria-label': 'Timeline' }, toolbar.el, scroller, emptyHint);

  const timeToX = (t) => PAD + (t / US) * pps;
  const viewListeners = new Set();
  const notifyView = () => viewListeners.forEach((fn) => fn());
  const xToTime = (x) => Math.max(0, ((x - PAD) / pps) * US);
  const xToTimeWith = (p, x) => Math.max(0, ((x - PAD) / p) * US);
  const headerWidth = () => headers.offsetWidth || 98;
  const contentPoint = (e) => {
    const r = content.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };

  function setPps(next, anchor = 'playhead') {
    const old = pps;
    pps = clamp(next, MIN_PPS, MAX_PPS);
    if (pps === old) return;
    const vw = scroller.clientWidth - headerWidth();
    let anchorT;
    let anchorPx;
    if (typeof anchor === 'object') {
      anchorT = anchor.time;
      anchorPx = anchor.px;
    } else if (anchor === 'center') {
      anchorPx = vw / 2;
      anchorT = xToTimeWith(old, scroller.scrollLeft + anchorPx);
    } else {
      anchorT = store.time;
      anchorPx = PAD + (store.time / US) * old - scroller.scrollLeft;
      if (anchorPx < 0 || anchorPx > vw) anchorPx = vw / 2;
    }
    setPref('zoom', pps);
    // Not a rebuild: every clip, cut and keyframe is placed again by an ordinary render. Zooming
    // by wheel or pinch comes many times a second, and replacing every lane each time made it drag.
    render();
    scroller.scrollLeft = Math.max(0, PAD + (anchorT / US) * pps - anchorPx);
    toolbar.syncZoomSlider();
  }

  function zoomToFit() {
    const vw = Math.max(200, scroller.clientWidth - headerWidth() - PAD * 2 - 40);
    const d = Math.max(store.duration, 10 * US);
    if (centered) {
      // Scrolling seeks here, so the view stays on the playhead.
      setPps(vw / (d / US));
      centerOn(store.time);
      return;
    }
    setPps(vw / (d / US), { time: 0, px: PAD });
    scroller.scrollLeft = 0;
  }

  function visibleRange() {
    const left = scroller.scrollLeft - 400;
    const right = scroller.scrollLeft + scroller.clientWidth + 400;
    return [xToTime(left), xToTime(right)];
  }

  const headersView = createHeadersRenderer(ctx, headers);
  const canvases = createTimelineCanvases({
    el,
    scroller,
    store,
    media,
    getRows: () => rows,
    getClipEls: () => clipEls,
    getPps: () => pps,
    timeToX,
  });
  const dragCtrl = createTimelineDrag(ctx, {
    el, scroller, content, tracksEl, snapLine, insertLine, marquee,
    getRows: () => rows,
    getClipEls: () => clipEls,
    getPps: () => pps,
    getTool: toolbar.getTool,
    getCentered: () => centered,
    setActiveId: (id) => { activeId = id; },
    setPressedId: (id) => { pressedId = id; },
    setPointerFocus: (on) => { pointerFocus = on; },
    contentPoint, timeToX, xToTime, headerWidth, render, setPps,
  });
  const clipsView = createClipsRenderer(ctx, {
    content, tracksEl, clipEls, trChips, timeToX,
    getPps: () => pps,
    getRows: () => rows,
    getDrag: dragCtrl.getDrag,
    getActiveId: () => activeId,
    setActiveId: (id) => { activeId = id; },
    render,
    chipDown: dragCtrl.chipDown,
  });

  let lastPlayheadH = -1;
  let lastAriaNow = '';
  let lastAriaText = '';
  let lastAriaAt = -Infinity;
  const ARIA_INTERVAL_MS = 250; // ~4 Hz during playback

  function placePlayhead() {
    const t = store.time;
    playhead.style.transform = `translateX(${timeToX(t)}px)`;
    const h = contentH || 200;
    if (h !== lastPlayheadH) {
      lastPlayheadH = h;
      playhead.style.height = `${h}px`;
    }
    const now = performance.now();
    if (player.playing && now - lastAriaAt < ARIA_INTERVAL_MS) return;
    const valNow = String(Math.round(t / US));
    const valText = timecode(t, store.fps);
    if (valNow !== lastAriaNow) {
      lastAriaNow = valNow;
      ruler.setAttribute('aria-valuenow', valNow);
    }
    if (valText !== lastAriaText) {
      lastAriaText = valText;
      ruler.setAttribute('aria-valuetext', valText);
    }
    lastAriaAt = now;
  }

  // How far the playhead handle reaches right of the playhead line (measured once per resize).
  let capRight = null;
  function capReach() {
    if (capRight === null) {
      const cap = playhead.querySelector('.tl-playhead-cap');
      const w = cap.offsetWidth;
      capRight = w ? w + (parseFloat(getComputedStyle(cap).marginLeft) || 0) : 7;
    }
    return capRight;
  }

  let markerPreview = null;
  function setMarkerPreview(next) {
    markerPreview = next;
  }

  function drawRulerNow() {
    const width = scroller.clientWidth - headerWidth();
    rulerCanvas.style.transform = `translateX(${scroller.scrollLeft}px)`;
    const markers = markerPreview
      ? store.project.markers.map((m) => (m.id === markerPreview.id ? { ...m, time: markerPreview.time } : m))
      : store.project.markers;
    drawRuler(rulerCanvas, {
      scrollLeft: scroller.scrollLeft,
      width: Math.max(10, width),
      pps,
      pad: PAD,
      fps: store.fps,
      markers,
      range: store.project.range || null,
      startLabelX: capReach() + 3,
      colors: canvases.colors(),
    });
  }

  function render(force = false) {
    renderQueued = false;
    // The clip with keyboard focus, to keep focus in the timeline if its node goes.
    const focusedNode = document.activeElement?.closest?.('.tl-clip');
    const focusedId = focusedNode && tracksEl.contains(focusedNode) ? focusedNode.dataset.id : null;
    const focusedAt = focusedId ? clipEls.get(focusedId)?.at : null;
    const layout = computeRows(store.project.tracks);
    rows = layout.rows;
    const totalH = layout.totalH;
    contentH = totalH;
    const dur = store.duration;
    const vw = scroller.clientWidth;
    const width = Math.max(vw, timeToX(dur) + Math.max(vw * 0.6, 300));
    content.style.width = `${width}px`;
    content.style.height = `${totalH}px`;
    tracksEl.style.height = `${totalH}px`;
    ruler.style.width = `${width}px`;
    headersView.render(rows, totalH);
    const [t0, t1] = visibleRange();
    const liveCount = clipsView.renderClips(t0, t1, force);
    if (focusedId && document.activeElement !== clipEls.get(focusedId)?.node) clipsView.keepFocus(focusedId, focusedAt);
    clipsView.renderTransitions(t0, t1);
    const range = store.project.range;
    rangeEl.hidden = !range;
    if (range) Object.assign(rangeEl.style, { left: `${timeToX(range.in)}px`, width: `${Math.max(1, timeToX(range.out) - timeToX(range.in))}px` });
    placePlayhead();
    drawRulerNow();
    emptyHint.hidden = liveCount > 0;
    ruler.setAttribute('aria-valuemax', String(Math.round(dur / US)));
    canvases.queueCanvases();
    notifyView();
  }

  function queueRender() {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() => render());
  }

  // ---- Centered playhead (phones) ------------------------------------------
  // Time 0 and the end can both reach the middle because the lead-in padding
  // grows to half the view; scrolling by hand seeks to the middle.
  let expectScroll = -1;
  let lastLeft = 0;
  let seekingFromScroll = false;
  function updateLead() {
    const next = centered ? Math.max(BASE_PAD, Math.round((scroller.clientWidth - headerWidth()) / 2)) : BASE_PAD;
    if (next === PAD) return false;
    PAD = next;
    return true;
  }
  function centerOn(t) {
    const vw = scroller.clientWidth - headerWidth();
    const x = Math.max(0, Math.round(timeToX(t) - vw / 2));
    if (Math.abs(scroller.scrollLeft - x) < 1) return;
    expectScroll = x;
    scroller.scrollLeft = x;
  }
  function scrollSeek() {
    const x = scroller.scrollLeft;
    if (Math.abs(x - lastLeft) < 0.5) return; // vertical scroll
    lastLeft = x;
    if (expectScroll >= 0 && Math.abs(x - expectScroll) < 1.5) {
      expectScroll = -1;
      return;
    }
    expectScroll = -1;
    // Edge auto-scroll during a drag also moves the time, so the playhead stays centered.
    const t = snapToFrame(xToTime(x + (scroller.clientWidth - headerWidth()) / 2), store.fps);
    if (Math.abs(timeToX(t) - timeToX(store.time)) < 1) return;
    if (player.playing) player.pause();
    seekingFromScroll = true;
    store.seek(t);
    seekingFromScroll = false;
  }
  function setCentered(on) {
    on = Boolean(on);
    if (on === centered) return;
    centered = on;
    el.classList.toggle('centered', on);
    updateLead();
    render(true);
    if (on) centerOn(store.time);
  }

  const { dropPayload } = bindTimelineInput(ctx, {
    ruler, playhead, content, scroller, tracksEl, previewLine, insertLine, clipEls, dragCtrl,
    getRows: () => rows,
    getPps: () => pps,
    setPps,
    getCentered: () => centered,
    getPressedId: () => pressedId,
    getPointerFocus: () => pointerFocus,
    setActiveId: (id) => { activeId = id; },
    contentPoint, timeToX, xToTime, headerWidth, drawRulerNow, setMarkerPreview, render, queueRender, notifyView, scrollSeek,
    revealPlayhead: () => followPlayhead(),
  });

  // ---- Store wiring --------------------------------------------------------
  const offs = [
    store.on('change', ({ restore }) => {
      if (restore) headersView.resetSig();
      canvases.warmPeaks();
      queueRender();
      toolbar.syncButtons();
    }),
    store.on('select', () => {
      queueRender();
      toolbar.syncButtons();
    }),
    // Steps folded together (one undo for several edits) change the Undo label.
    store.on('history', toolbar.syncButtons),
    store.on('toggles', toolbar.syncToggles),
    store.on('nest', () => {
      toolbar.syncNest(el);
      headersView.resetSig();
      render(true);
    }),
    store.on('time', () => {
      placePlayhead();
      if (clipsView.hasMulticams()) clipsView.refreshAngleLabels();
      if (centered) {
        if (!seekingFromScroll) centerOn(store.time);
      } else if (player.playing) followPlayhead();
    }),
    onCutoutProgress(() => clipsView.refreshCutoutBars()),
    media.on('peaks', () => queueRender()),
  ];

  function followPlayhead() {
    const mode = pref('followPlayhead');
    if (mode === 'off') return;
    const x = timeToX(store.time);
    const vw = scroller.clientWidth - headerWidth();
    if (mode === 'smooth') scroller.scrollLeft = Math.max(0, x - vw / 2);
    else if (x > scroller.scrollLeft + vw - 24) scroller.scrollLeft = x - 40;
    else if (x < scroller.scrollLeft) scroller.scrollLeft = Math.max(0, x - 40);
  }

  const ro = new ResizeObserver(() => {
    capRight = null;
    if (centered && updateLead()) {
      render(true);
      centerOn(store.time);
    } else queueRender();
  });
  ro.observe(scroller);

  const api = {
    el,
    /** Horizontal mapping shared with the keyframe panel. */
    geometry: () => ({ pps, pad: PAD, scrollLeft: scroller.scrollLeft, headerW: headerWidth(), timeToX }),
    onView: (fn) => {
      viewListeners.add(fn);
      return () => viewListeners.delete(fn);
    },
    toggleKeyframePanel: () => {
      kfPanel.toggle();
      toolbar.kfPanelBtn.setAttribute('aria-pressed', String(kfPanel.open));
    },
    zoomBy: (f) => setPps(pps * f),
    setCentered,
    get centered() {
      return centered;
    },
    zoomToFit,
    setTool: toolbar.setTool,
    revealPlayhead: () => followPlayhead(),
    dropPayload,
    render,
    get pps() {
      return pps;
    },
    mounted() {
      toolbar.syncZoomSlider();
      toolbar.syncToggles();
      toolbar.syncButtons();
      canvases.warmPeaks();
      if (!prefs().zoom) requestAnimationFrame(zoomToFit);
      render(true);
    },
    dispose() {
      kfPanel.dispose();
      offs.forEach((f) => f());
      canvases.dispose();
      ro.disconnect();
      dragCtrl.dispose();
    },
  };
  const kfPanel = createKeyframePanel(ctx, api);
  offs.push(onPrefsChange(() => { canvases.invalidateTheme(); render(); }));
  el.insertBefore(kfPanel.el, emptyHint);
  return api;
}
