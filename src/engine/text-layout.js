/**
 * Text layout math shared by the renderer: word wrapping to a box width,
 * per-glyph positions within a line, and bending lines around a circle
 * (curved text). Pure functions over a measure callback so they can be
 * tested without a canvas.
 */

let segmenter;
/**
 * The letters of a string as a reader counts them: an emoji with its skin
 * tone, a flag, a family joined by zero-width joiners or a letter with its
 * accent is one, though each is several code points. Drawn or measured code
 * point by code point they fall apart (a flag becomes two boxed letters).
 */
export function graphemes(str) {
  const s = String(str);
  // Plain text (the usual case) has nothing to join.
  if (!/[^\u0000-\u024F]/.test(s)) return [...s];
  if (segmenter === undefined) segmenter = typeof Intl !== 'undefined' && Intl.Segmenter ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;
  return segmenter ? Array.from(segmenter.segment(s), (x) => x.segment) : [...s];
}

/**
 * Split text into lines. Explicit newlines always break; when maxW > 0,
 * words wrap to fit and a word wider than the box breaks between letters.
 * measure(str) returns the drawn width of str. The lines that go on with a
 * word broken off the line before are listed in the result's joins (a Set of
 * line numbers): they start no new word.
 */
export function wrapLines(text, maxW, measure) {
  const paragraphs = String(text).split('\n');
  if (!(maxW > 0)) return paragraphs;
  const out = [];
  const joins = new Set();
  // Pieces of a word wider than the box: all but the last become lines.
  const breakWord = (word) => {
    let piece = '';
    for (const ch of graphemes(word)) {
      if (piece && measure(piece + ch) > maxW) {
        out.push(piece);
        joins.add(out.length);
        piece = '';
      }
      piece += ch;
    }
    return piece;
  };
  for (const para of paragraphs) {
    let line = '';
    for (const word of para.split(/(\s+)/)) {
      if (!word) continue;
      if (/^\s+$/.test(word)) {
        if (line) line += word;
        continue;
      }
      if (line && measure(line + word) > maxW) {
        out.push(line.replace(/\s+$/, ''));
        line = '';
      }
      line = line ? line + word : measure(word) > maxW ? breakWord(word) : word;
    }
    out.push(line.replace(/\s+$/, ''));
  }
  // Kept off the list of the array's own items, so the lines still compare as plain lines.
  if (joins.size) Object.defineProperty(out, 'joins', { value: joins });
  return out;
}

/**
 * Where each line starts in the text it was wrapped from, counted in letters
 * with line breaks left out: the spaces a wrap swallows are not in the lines,
 * so counting through the lines alone runs ahead of the text.
 */
export function lineOffsets(text, lines) {
  const raw = graphemes(String(text).replace(/\n/g, ''));
  const out = [];
  let pos = 0;
  for (const line of lines) {
    const first = graphemes(line)[0];
    if (first !== undefined) while (pos < raw.length && raw[pos] !== first && /\s/.test(raw[pos])) pos++;
    out.push(pos);
    pos += graphemes(line).length;
  }
  return out;
}

/**
 * Glyphs of one line: { ch, x, adv, w } where x is the left edge relative to
 * the line start, adv the advance to the next glyph (letter spacing
 * included) and w the ink width of the glyph alone.
 *  measureSpaced(str)  width with letter spacing (prefix widths, keeps kerning)
 *  measurePlain(ch)    width of a single glyph without spacing
 */
export function lineGlyphs(line, measureSpaced, measurePlain) {
  const chars = Array.isArray(line) ? line : graphemes(line);
  const out = [];
  let prev = 0;
  let prefix = '';
  for (let i = 0; i < chars.length; i++) {
    const token = typeof chars[i] === 'string' ? chars[i] : chars[i].ch;
    const orig = typeof chars[i] === 'string' ? chars[i] : chars[i].orig;
    prefix += token;
    const end = measureSpaced(prefix);
    out.push({ ch: token, orig, x: prev, adv: end - prev, w: measurePlain(token) });
    prev = end;
  }
  return out;
}

// Letters of right-to-left scripts (Hebrew, Arabic/Persian, Syriac, Thaana, NKo, ...) and of left-to-right ones.
const ARABIC_SCRIPT = /[\u0600-\u06FF\u0750-\u077F\u0870-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;
const RTL_CHAR = /[\u0590-\u05FF\u0600-\u065F\u066A-\u06EF\u06FA-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/;
const LTR_CHAR = /[0-9\u0660-\u0669\u06F0-\u06F9A-Za-z\u00C0-\u024F\u0370-\u052F\u1E00-\u1FFF]/;

/** Whether text contains any right-to-left script characters. */
export function isRtlText(text) {
  return RTL_CHAR.test(String(text || ''));
}

/** Set an element's dir attribute ('rtl' or 'ltr') from its text content. */
export function applyTextDir(el, text) {
  if (el) el.dir = isRtlText(text) ? 'rtl' : 'ltr';
}

/** Whether text contains Persian/Arabic script characters. */
export function hasArabicScript(text) {
  return ARABIC_SCRIPT.test(String(text || ''));
}

// [isolated, final, initial, medial] Unicode Presentation Forms for Persian & Arabic.
const ARABIC_FORMS = {
  '\u0621': ['\uFE80', null, null, null], // ء
  '\u0622': ['\uFE81', '\uFE82', null, null], // آ
  '\u0623': ['\uFE83', '\uFE84', null, null], // أ
  '\u0624': ['\uFE85', '\uFE86', null, null], // ؤ
  '\u0625': ['\uFE87', '\uFE88', null, null], // إ
  '\u0626': ['\uFE89', '\uFE8A', '\uFE8B', '\uFE8C'], // ئ
  '\u0627': ['\uFE8D', '\uFE8E', null, null], // ا
  '\u0628': ['\uFE8F', '\uFE90', '\uFE91', '\uFE92'], // ب
  '\u0629': ['\uFE93', '\uFE94', null, null], // ة
  '\u062A': ['\uFE95', '\uFE96', '\uFE97', '\uFE98'], // ت
  '\u062B': ['\uFE99', '\uFE9A', '\uFE9B', '\uFE9C'], // ث
  '\u062C': ['\uFE9D', '\uFE9E', '\uFE9F', '\uFEA0'], // ج
  '\u062D': ['\uFEA1', '\uFEA2', '\uFEA3', '\uFEA4'], // ح
  '\u062E': ['\uFEA5', '\uFEA6', '\uFEA7', '\uFEA8'], // خ
  '\u062F': ['\uFEA9', '\uFEAA', null, null], // د
  '\u0630': ['\uFEAB', '\uFEAC', null, null], // ذ
  '\u0631': ['\uFEAD', '\uFEAE', null, null], // ر
  '\u0632': ['\uFEAF', '\uFEB0', null, null], // ز
  '\u0633': ['\uFEB1', '\uFEB2', '\uFEB3', '\uFEB4'], // س
  '\u0634': ['\uFEB5', '\uFEB6', '\uFEB7', '\uFEB8'], // ش
  '\u0635': ['\uFEB9', '\uFEBA', '\uFEBB', '\uFEBC'], // ص
  '\u0636': ['\uFEBD', '\uFEBE', '\uFEBF', '\uFEC0'], // ض
  '\u0637': ['\uFEC1', '\uFEC2', '\uFEC3', '\uFEC4'], // ط
  '\u0638': ['\uFEC5', '\uFEC6', '\uFEC7', '\uFEC8'], // ظ
  '\u0639': ['\uFEC9', '\uFECA', '\uFECB', '\uFECC'], // ع
  '\u063A': ['\uFECD', '\uFECE', '\uFECF', '\uFED0'], // غ
  '\u0640': ['\u0640', '\u0640', '\u0640', '\u0640'], // ـ (tatweel)
  '\u0641': ['\uFED1', '\uFED2', '\uFED3', '\uFED4'], // ف
  '\u0642': ['\uFED5', '\uFED6', '\uFED7', '\uFED8'], // ق
  '\u0643': ['\uFED9', '\uFEDA', '\uFEDB', '\uFEDC'], // ك
  '\u0644': ['\uFEDD', '\uFEDE', '\uFEDF', '\uFEE0'], // ل
  '\u0645': ['\uFEE1', '\uFEE2', '\uFEE3', '\uFEE4'], // م
  '\u0646': ['\uFEE5', '\uFEE6', '\uFEE7', '\uFEE8'], // ن
  '\u0647': ['\uFEE9', '\uFEEA', '\uFEEB', '\uFEEC'], // ه
  '\u0648': ['\uFEED', '\uFEEE', null, null], // و
  '\u0649': ['\uFEEF', '\uFEF0', null, null], // ى
  '\u064A': ['\uFEF1', '\uFEF2', '\uFEF3', '\uFEF4'], // ي
  '\u0671': ['\uFB50', '\uFB51', null, null], // ٱ
  '\u067E': ['\uFB56', '\uFB57', '\uFB58', '\uFB59'], // پ
  '\u0686': ['\uFB7A', '\uFB7B', '\uFB7C', '\uFB7D'], // چ
  '\u0698': ['\uFB8A', '\uFB8B', null, null], // ژ
  '\u06A9': ['\uFB8E', '\uFB8F', '\uFB90', '\uFB91'], // ک
  '\u06AF': ['\uFB92', '\uFB93', '\uFB94', '\uFB95'], // گ
  '\u06C0': ['\uFBA4', '\uFBA5', null, null], // ۀ
  '\u06CC': ['\uFBFC', '\uFBFD', '\uFBFE', '\uFBFF'], // ی
};

const LAM_ALEF = {
  '\u0622': ['\uFEF5', '\uFEF6'], // لآ
  '\u0623': ['\uFEF7', '\uFEF8'], // لأ
  '\u0625': ['\uFEF9', '\uFEFA'], // لإ
  '\u0627': ['\uFEFB', '\uFEFC'], // لا
};

const ARABIC_MARK = /^[\u064B-\u065F\u0670\u06D6-\u06ED]+$/;

const canJoinLeft = (ch) => ch === '\u200D' || Boolean(ch && ARABIC_FORMS[ch]?.[2]);
const canJoinRight = (ch) => ch === '\u200D' || Boolean(ch && ARABIC_FORMS[ch]?.[1]);

function shapeArabicTokens(chars, contextual) {
  const n = chars.length;
  const bases = chars.map((g) => g[0] || '');
  const isTransparent = (i) => ARABIC_MARK.test(chars[i]);

  const prevJoining = (idx) => {
    for (let i = idx - 1; i >= 0; i--) {
      if (isTransparent(i)) continue;
      if (chars[i].includes('\u200C')) return false;
      if (chars[i].includes('\u200D')) return true;
      return canJoinLeft(bases[i]);
    }
    return false;
  };
  const nextJoining = (idx) => {
    if (chars[idx].includes('\u200C')) return false;
    if (chars[idx].includes('\u200D')) return true;
    for (let i = idx + 1; i < n; i++) {
      if (isTransparent(i)) continue;
      if (bases[i] === '\u200C') return false;
      return canJoinRight(bases[i]);
    }
    return false;
  };

  const out = [];
  let pendingZwnj = false;
  for (let i = 0; i < n; i++) {
    const g = chars[i];
    const base = bases[i];
    if (base === '\u200C' || base === '\u200D') {
      if (base === '\u200C') pendingZwnj = true;
      continue;
    }
    const zwnjPrefix = pendingZwnj ? '\u200C' : '';
    pendingZwnj = false;
    const stripJoiners = (s) => s.replace(/[\u200C\u200D]/g, '');
    const forms = ARABIC_FORMS[base];
    if (!forms) {
      out.push(contextual ? { ch: g, orig: zwnjPrefix + g } : g);
      continue;
    }
    // Check Lam + Alef ligature.
    if (base === '\u0644' && !g.includes('\u200C')) {
      let j = i + 1;
      while (j < n && isTransparent(j)) j++;
      const lig = j < n ? LAM_ALEF[bases[j]] : null;
      if (lig) {
        const joinR = prevJoining(i);
        const marks = stripJoiners(g.slice(1) + chars[j].slice(1));
        if (contextual) {
          const orig = zwnjPrefix + g + chars.slice(i + 1, j + 1).join('');
          out.push({ ch: (joinR ? '\u200D' : '') + base + chars[j][0] + marks, orig });
        } else {
          out.push((joinR ? lig[1] : lig[0]) + marks);
        }
        i = j;
        continue;
      }
    }
    const joinR = prevJoining(i);
    const joinL = nextJoining(i);
    if (contextual) {
      const marks = stripJoiners(g.slice(1));
      const ch = (joinR && forms[1] ? '\u200D' : '') + base + marks + (joinL && forms[2] ? '\u200D' : '');
      out.push({ ch, orig: zwnjPrefix + g });
    } else {
      let idx = 0;
      if (joinR && joinL && forms[3]) idx = 3; // medial
      else if (joinL && forms[2]) idx = 2; // initial
      else if (joinR && forms[1]) idx = 1; // final
      out.push((forms[idx] || forms[0]) + stripJoiners(g.slice(1)));
    }
  }
  return out;
}

/**
 * Shape Persian/Arabic graphemes into their contextual Unicode Presentation
 * Forms (initial, medial, final, isolated + Lam-Alef ligatures) so each
 * glyph keeps its connected cursive shape even when animated individually.
 * Handles ZWNJ (U+200C), ZWJ (U+200D), and transparent combining marks.
 */
export function shapeArabicGraphemes(chars) {
  return shapeArabicTokens(chars, false);
}

/**
 * Shape Persian/Arabic graphemes using standard Unicode + ZWJ (U+200D)
 * contextual joining so modern OpenType fonts without Presentation Forms-B
 * keep their exact typeface, weight, and connected letterforms during animation.
 */
export function shapeArabicContextual(chars) {
  return shapeArabicTokens(chars, true);
}

const RTL_MIRROR = { '(': ')', ')': '(', '[': ']', ']': '[', '{': '}', '}': '{', '<': '>', '>': '<', '«': '»', '»': '«', '‹': '›', '›': '‹' };

/** Mirror paired brackets/guillemets when drawn individually in an RTL run. */
export const mirrorRtlChar = (ch) => RTL_MIRROR[ch] || ch;

/**
 * Left edges, in drawing order, of a line's glyphs (from lineGlyphs, in the
 * order they are typed) when the line holds right-to-left letters: a line
 * that starts with one is laid out from the right, with its Hebrew or Arabic
 * runs right to left and Latin words and numbers inside it left to right;
 * right-to-left words inside a left-to-right line read right to left too
 * (a simple form of the Unicode bidi rules). Returns null for a line without
 * right-to-left letters, whose glyph x positions stand as they are.
 */
export function bidiPositions(glyphs) {
  const n = glyphs.length;
  if (!glyphs.some((g) => RTL_CHAR.test(g.ch))) return null;
  const type = glyphs.map((g) => (RTL_CHAR.test(g.ch) ? 'R' : LTR_CHAR.test(g.ch) ? 'L' : 'N'));
  const base = type.find((t) => t !== 'N');
  // Spaces and punctuation between two runs of one direction join them, else follow the line.
  const prev = new Array(n);
  let last = null;
  for (let i = 0; i < n; i++) {
    prev[i] = last;
    if (type[i] !== 'N') last = type[i];
  }
  let next = null;
  for (let i = n - 1; i >= 0; i--) {
    if (type[i] === 'N') type[i] = prev[i] && prev[i] === next ? next : base;
    else next = type[i];
  }
  const xs = new Array(n);
  let total = 0;
  for (const g of glyphs) total += g.adv;
  let cursor = base === 'R' ? total : 0;
  for (let i = 0; i < n;) {
    let j = i;
    let w = 0;
    while (j < n && type[j] === type[i]) w += glyphs[j++].adv;
    const left = base === 'R' ? cursor - w : cursor;
    let pos = type[i] === 'R' ? left + w : left;
    for (let k = i; k < j; k++) {
      if (type[i] === 'R') {
        pos -= glyphs[k].adv;
        xs[k] = pos;
      } else {
        xs[k] = pos;
        pos += glyphs[k].adv;
      }
    }
    cursor = base === 'R' ? left : left + w;
    i = j;
  }
  Object.defineProperty(xs, 'dirs', { value: type });
  return xs;
}

/** Word and letter indices for glyphs across lines (spaces get no index). */
export function indexGlyphs(lines) {
  let ci = 0;
  let wi = -1;
  let inWord = false;
  const wordLens = [];
  for (const line of lines) {
    // A line that goes on with a word broken by wrapping is still in that word.
    if (!line.joins) inWord = false;
    for (const g of line.glyphs) {
      if (/\s/.test(g.ch)) {
        g.ci = -1;
        g.wi = -1;
        inWord = false;
        continue;
      }
      if (!inWord) {
        wi++;
        wordLens.push(0);
        inWord = true;
      }
      g.ci = ci++;
      g.wi = wi;
      wordLens[wi]++;
    }
  }
  return { chars: ci, words: wi + 1, wordLens };
}

/** Widest line spans this many radians at arc = 100 (a half circle). */
export const MAX_ARC = Math.PI;

/**
 * Bend lines around a circle. Positions are relative to the text block
 * center (x) and the block center (y).
 *  lines: [{ y, glyphs: [{ cx, w }] }]   cx relative to the block center
 *  arc:   -100..100; positive bows the middle up (ends fall away), negative bows it down
 *  maxW:  width of the widest line
 * Returns per line an array of { x, y, rot } (rot in radians) and the
 * radius used for the first line.
 */
export function arcLayout(lines, arc, maxW, lineH) {
  const a = Math.max(-100, Math.min(100, Number(arc) || 0));
  if (!a || !(maxW > 0) || !lines.length) {
    return { radius: Infinity, lines: lines.map((l) => l.glyphs.map((g) => ({ x: g.cx, y: l.y, rot: 0 }))) };
  }
  const theta = (Math.abs(a) / 100) * MAX_ARC;
  const R = maxW / theta;
  const y0 = lines[0].y;
  const out = lines.map((l) => {
    const dy = l.y - y0;
    return l.glyphs.map((g) => {
      if (a > 0) {
        // Circle center below the first line; lower lines sit on smaller circles.
        const r = Math.max(lineH * 0.5, R - dy);
        const phi = g.cx / r;
        return { x: r * Math.sin(phi), y: y0 + R - r * Math.cos(phi), rot: phi };
      }
      // Circle center above the first line; lower lines sit on larger circles.
      const r = R + dy;
      const phi = g.cx / r;
      return { x: r * Math.sin(phi), y: y0 - R + r * Math.cos(phi), rot: -phi };
    });
  });
  return { radius: R, lines: out };
}

/** Bounds of rotated glyph boxes (half width hw, half height hh) at placed points. */
export function placedBounds(points) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of points) {
    const c = Math.abs(Math.cos(p.rot || 0));
    const s = Math.abs(Math.sin(p.rot || 0));
    const ex = p.hw * c + p.hh * s;
    const ey = p.hw * s + p.hh * c;
    minX = Math.min(minX, p.x - ex);
    maxX = Math.max(maxX, p.x + ex);
    minY = Math.min(minY, p.y - ey);
    maxY = Math.max(maxY, p.y + ey);
  }
  if (minX === Infinity) return { minX: 0, minY: 0, maxX: 0, maxY: 0 };
  return { minX, minY, maxX, maxY };
}
