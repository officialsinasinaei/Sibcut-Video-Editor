// Layout rules that jsdom can't lay out, checked in the stylesheets themselves.
// Each was seen broken in a real browser; see the commit that added the check.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const css = (name) => readFileSync(resolve(import.meta.dirname, '../src/styles', name), 'utf8');

/** The declarations of the first rule whose selector is exactly sel. */
function rule(source, sel) {
  const esc = sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Preceded by the end of another rule (or comments after it), so a selector list's last line doesn't count.
  const m = new RegExp(`(?:^|\\})\\s*(?:/\\*[\\s\\S]*?\\*/\\s*)*${esc}\\s*\\{([^}]*)\\}`).exec(source);
  return m ? m[1] : '';
}

/** Evaluate a grid track minimum like "min(200px, 50%)" for a container height. */
function trackMin(expr, height) {
  const px = (s) => {
    s = s.trim();
    if (s.endsWith('px')) return parseFloat(s);
    if (s.endsWith('%')) return (parseFloat(s) / 100) * height;
    const calc = /^calc\((.+)\s-\s(.+)\)$/.exec(s);
    if (calc) return px(calc[1]) - px(calc[2]);
    const min = /^min\((.+)\)$/.exec(s);
    if (min) return Math.min(...splitArgs(min[1]).map(px));
    throw new Error(`can't evaluate ${s}`);
  };
  return px(expr);
}

function splitArgs(s) {
  const out = [];
  let depth = 0;
  let cur = '';
  for (const ch of s) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ',' && depth === 0) {
      out.push(cur);
      cur = '';
    } else cur += ch;
  }
  out.push(cur);
  return out.map((x) => x.trim());
}

describe('phone layout', () => {
  it('fits the player, the gap and the timeline in a phone held sideways', () => {
    const decl = rule(css('responsive.css'), ".editor[data-layout='phone'] .workspace");
    const rows = /grid-template-rows:\s*([^;]+);/.exec(decl)[1];
    // minmax(a, b) gap minmax(c, d)
    const tracks = [];
    let depth = 0;
    let cur = '';
    for (const ch of rows) {
      if (ch === '(') depth++;
      if (ch === ')') depth--;
      if (ch === ' ' && depth === 0) {
        if (cur) tracks.push(cur);
        cur = '';
      } else cur += ch;
    }
    tracks.push(cur);
    expect(tracks).toHaveLength(3);
    const minOf = (t) => (t.startsWith('minmax(') ? splitArgs(t.slice(7, -1))[0] : t);
    // An iPhone SE sideways leaves 256px between the title bar and the dock; a tall phone 693px.
    for (const height of [256, 271, 400, 693]) {
      const sum = tracks.reduce((s, t) => s + trackMin(minOf(t), height), 0);
      expect(sum).toBeLessThanOrEqual(height);
    }
    // Tall phones keep the comfortable minimums.
    expect(trackMin(minOf(tracks[0]), 693)).toBe(200);
    expect(trackMin(minOf(tracks[2]), 693)).toBe(150);
  });
});

/** Hex color tokens of a theme block in tokens.css. */
function tokens(theme) {
  const src = css('tokens.css');
  const sel = theme === 'dark' ? ":root[data-theme-resolved='dark']" : ":root[data-theme-resolved='light']";
  const block = new RegExp(`${sel.replace(/[[\]]/g, '\\$&')}\\s*\\{([^}]*)\\}`).exec(src)[1];
  return Object.fromEntries([...block.matchAll(/(--[\w-]+):\s*(#[0-9a-f]{6});/gi)].map((m) => [m[1], m[2]]));
}

function contrast(a, b) {
  const lum = (hex) => {
    const [r, g, bl] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}

/** The color token a rule sets, e.g. "--text-2". */
const colorVar = (file, sel) => /(?:^|\s)color:\s*var\((--[\w-]+)\)/.exec(rule(css(file), sel))[1];

describe('text contrast', () => {
  it('keeps undone steps and step numbers in the history panel readable in both themes', () => {
    for (const theme of ['dark', 'light']) {
      const t = tokens(theme);
      for (const sel of ['.history-step.undone', '.history-num']) {
        expect(contrast(t[colorVar('organize.css', sel)], t['--bg-elev'])).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
});

describe('buttons', () => {
  it('let a full-width button wrap a label that does not fit, at the usual height otherwise', () => {
    const base = css('base.css');
    const block = rule(base, '.btn.block');
    expect(block).toMatch(/white-space:\s*normal/);
    expect(block).toMatch(/height:\s*auto/);
    expect(block).toMatch(/min-height:\s*32px/);
    expect(rule(base, '.btn.small.block')).toMatch(/min-height:\s*28px/);
  });
});

describe('focus rings', () => {
  it('mark a focused media tile or template card differently from a hovered one', () => {
    const ring = /outline:\s*2px solid var\(--focus\)/;
    // Hover only changes the border color; focus adds the ring.
    expect(rule(css('editor.css'), '.tile:focus-visible .tile-preview')).toMatch(ring);
    expect(rule(css('home.css'), '.tpl-card:focus-visible .tpl-thumb')).toMatch(ring);
    // The template strip scrolls sideways: it leaves room so the ring isn't clipped.
    expect(rule(css('home.css'), '.tpl-strip')).toMatch(/padding:\s*3px/);
  });
});

describe('menus', () => {
  it('fit the visible height on phones, with a fallback for older browsers', () => {
    const decl = rule(css('editor.css'), '.menu');
    const heights = [...decl.matchAll(/max-height:\s*([^;]+);/g)].map((m) => m[1]);
    // The later declaration wins where dvh is understood.
    expect(heights).toEqual(['calc(100vh - 16px)', 'calc(100dvh - 16px)']);
  });

  it('hide keyboard shortcuts on touch screens without a keyboard', () => {
    expect(css('editor.css')).toMatch(/@media \(hover: none\) and \(pointer: coarse\) \{\s*\.menu-key \{\s*display: none;/);
  });
});

describe('phone title bar', () => {
  it('gives the project name room on the narrowest phones', () => {
    const src = css('responsive.css');
    const block = /@media \(max-width: 359\.98px\) \{([\s\S]*?)\n\}/.exec(src)[1];
    expect(block).toMatch(/\.topbar-right > \.share-btn \{\s*display: none;/);
    expect(block).toMatch(/\.export-btn > span \{[^}]*clip: rect\(0 0 0 0\)/);
  });
});

describe('editor shell and orphaned layout CSS', () => {
  it('defines .editor-body and .editor-body > .workspace flex shell rules', () => {
    const src = css('editor.css');
    const body = rule(src, '.editor-body');
    const workspace = rule(src, '.editor-body > .workspace');

    expect(body).toMatch(/\bflex:\s*1\b/);
    expect(body).toMatch(/\bmin-height:\s*0\b/);
    expect(body).toMatch(/\bdisplay:\s*flex\b/);

    expect(workspace).toMatch(/\bflex:\s*1\b/);
    expect(workspace).toMatch(/\bmin-width:\s*0\b/);
  });

  it('restores stylize choice grid and history header spacer rules', () => {
    const inspector = css('inspector.css');
    expect(rule(inspector, '.choice-grid.style-grid')).toMatch(/grid-template-columns/);
    expect(rule(inspector, '.style-grid .choice-preview')).toMatch(/aspect-ratio:\s*16\s*\/\s*9/);
    expect(rule(inspector, '.style-grid .tile-canvas')).toMatch(/object-fit:\s*cover/);
    expect(rule(inspector, '.style-none')).toMatch(/font-size:\s*11px/);

    const organize = css('organize.css');
    expect(rule(organize, '.history-head .spacer')).toMatch(/\bflex:\s*1\b/);
  });

  it('allows horizontal scroll on inspector sub-tabs without clipping', () => {
    const inspector = css('inspector.css');
    expect(rule(inspector, '.insp-tabs.subtabs')).toMatch(/overflow-x:\s*auto/);
  });
});

function themeTokens(theme) {
  const src = css('tokens.css');
  const parse = (sel) => {
    const block = new RegExp(`${sel.replace(/[[\]]/g, '\\$&')}\\s*\\{([^}]*)\\}`).exec(src)[1];
    return Object.fromEntries([...block.matchAll(/(--[\w-]+):\s*(#[0-9a-f]{6});/gi)].map((m) => [m[1], m[2]]));
  };
  return { ...parse(':root'), ...parse(`:root[data-theme-resolved='${theme}']`) };
}

describe('Wave 3 WCAG contrast, focus rings, timeline CSS, and dead selector cleanup', () => {
  it('clears 4.5:1 AA contrast for icon chips and nudged dark/light tokens', () => {
    const dark = themeTokens('dark');
    const light = themeTokens('light');

    expect(rule(css('export.css'), '.export-done-icon')).toMatch(/color:\s*var\(--on-accent\)/);
    expect(rule(css('text.css'), ".mark-chip[aria-pressed='true']")).toMatch(/color:\s*var\(--on-accent\)/);
    expect(rule(css('text.css'), '.fav-remove:hover')).toMatch(/color:\s*var\(--on-accent\)/);

    for (const t of [dark, light]) {
      expect(contrast(t['--on-accent'], t['--success'])).toBeGreaterThanOrEqual(4.5);
      expect(contrast(t['--on-accent'], t['--accent'])).toBeGreaterThanOrEqual(4.5);
    }
    for (const bg of ['--bg-panel-2', '--bg-elev', '--bg-track-main']) {
      expect(contrast(dark['--text-3'], dark[bg])).toBeGreaterThanOrEqual(4.5);
    }
    expect(contrast(dark['--danger'], dark['--bg-elev'])).toBeGreaterThanOrEqual(4.5);
    expect(contrast(light['--text-3'], light['--bg-player'])).toBeGreaterThanOrEqual(4.5);
    for (const bg of ['--bg-panel', '--bg-panel-2', '--bg-elev', '--bg-input', '--bg-track-main', '--bg-app']) {
      expect(contrast(light['--star'], light[bg])).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('restores visible 2px focus rings on project cards and text/number inputs', () => {
    const ring = /outline:\s*2px solid var\(--focus\)/;
    expect(rule(css('home.css'), '.project-open:focus-visible')).toMatch(ring);
    const base = css('base.css');
    expect(rule(base, '.num-input:focus-visible')).toMatch(ring);
    expect(base).toMatch(/\.input:focus-visible,\s*\.select:focus-visible,\s*\.textarea:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--focus\)/);
  });

  it('scopes timeline will-change, narrows transition chip hover, and styles drop-target lanes', () => {
    const tl = css('timeline.css');
    expect(rule(tl, '.tl-clip')).not.toMatch(/will-change:\s*transform/);
    expect(tl).toMatch(/\.tl-clip\.dragging,\s*\.tl-clip\.trimming\s*\{[^}]*will-change:\s*transform/);
    expect(tl).not.toContain('.tl-content:hover .tl-transition');
    expect(tl).not.toContain('.tl-lane:hover ~ .tl-transition');
    expect(rule(tl, '.tl-lane.drop-target')).toMatch(/outline:\s*2px dashed var\(--accent\)/);
  });

  it('removes dead home selectors from responsive.css', () => {
    const resp = css('responsive.css');
    for (const dead of ['.home-top', '.ratio-row', '.ratio-chip', '.projects-tools']) {
      expect(resp).not.toContain(dead);
    }
  });
});

describe('inline waveform tokens and overlay styles', () => {
  const REQUIRED_WAVE_TOKENS = [
    '--wave-peak',
    '--wave-rms',
    '--wave-warn',
    '--wave-clip',
    '--wave-bg',
    '--wave-divider',
    '--wave-line',
    '--wave-shimmer',
  ];

  it('defines all waveform tokens in both dark and light themes', () => {
    const src = css('tokens.css');
    for (const sel of [":root[data-theme-resolved='dark']", ":root[data-theme-resolved='light']"]) {
      const block = new RegExp(`${sel.replace(/[[\]]/g, '\\$&')}\\s*\\{([^}]*)\\}`).exec(src)[1];
      for (const tok of REQUIRED_WAVE_TOKENS) {
        expect(block, `${sel} missing ${tok}`).toContain(`${tok}:`);
      }
    }
  });

  it('styles Track C interactive waveform overlay classes and respects prefers-reduced-motion', () => {
    const tl = css('timeline.css');
    expect(rule(tl, '.clip-wave-ui')).toMatch(/pointer-events:\s*none/);
    expect(rule(tl, '.clip-wave-ui')).toMatch(/bottom:\s*0/);
    expect(rule(tl, '.clip-wave-vol')).toMatch(/cursor:\s*ns-resize/);
    expect(rule(tl, '.clip-wave-vol')).toMatch(/pointer-events:\s*auto/);
    expect(tl).toMatch(/\.clip-wave-fade-in,\s*\.clip-wave-fade-out\s*\{[^}]*cursor:\s*ew-resize/);
    expect(rule(tl, '.clip-wave-tip')).toMatch(/pointer-events:\s*none/);
    expect(rule(tl, '.tl-clip.locked .clip-wave-ui')).toMatch(/display:\s*none/);
    expect(tl).toMatch(/@media \(prefers-reduced-motion: reduce\)[\s\S]*\.clip-wave-shimmer\s*\{[^}]*animation:\s*none/);
  });
});
