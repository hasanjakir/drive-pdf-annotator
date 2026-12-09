// Snap highlighter strokes to the PDF's text, so highlights cover whole
// characters on each line instead of a freehand band.
import type { PDFPageProxy } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { Util } from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { Pt } from './annotations';

/** One run of text on a line. All values are fractions of page width/height. */
export interface TextRun {
  top: number;
  bottom: number;
  /** Character boundaries: xs[i] is the left edge of char i, xs[n] the right edge of the run. */
  xs: number[];
  /** The run's text (one entry in xs per character, plus the end). */
  str: string;
}

let measureCtx: CanvasRenderingContext2D | null = null;

export async function loadTextRuns(page: PDFPageProxy): Promise<TextRun[]> {
  const vp = page.getViewport({ scale: 1 });
  const content = await page.getTextContent();
  measureCtx ??= document.createElement('canvas').getContext('2d');
  const runs: TextRun[] = [];
  for (const item of content.items) {
    if (!('str' in item) || !item.str.trim() || !item.width) continue;
    const tx = Util.transform(vp.transform, item.transform);
    // Only horizontal text for now.
    if (Math.abs(tx[1]) > 0.01 * Math.abs(tx[0]) || Math.abs(tx[2]) > 0.01 * Math.abs(tx[3])) continue;
    const fontH = Math.hypot(tx[2], tx[3]);
    const style = content.styles[item.fontName];
    const ascent = style?.ascent && style.ascent > 0.3 && style.ascent < 1.2 ? style.ascent : 0.8;
    const descent = style?.descent ? Math.min(Math.abs(style.descent), 0.4) : 0.2;
    const left = tx[4];
    const width = item.width * vp.scale;
    const top = tx[5] - fontH * ascent;
    const bottom = tx[5] + fontH * descent;
    // Proportional character positions, measured in a similar font and scaled to the real width.
    const str = item.str;
    const pre: number[] = [0];
    if (measureCtx) {
      measureCtx.font = `100px ${style?.fontFamily ?? 'sans-serif'}`;
      for (let i = 1; i <= str.length; i++) pre.push(measureCtx.measureText(str.slice(0, i)).width);
    } else {
      for (let i = 1; i <= str.length; i++) pre.push(i);
    }
    const total = pre[pre.length - 1] || 1;
    runs.push({
      top: top / vp.height,
      bottom: bottom / vp.height,
      xs: pre.map((p) => (left + (p / total) * width) / vp.width),
      str,
    });
  }
  return runs;
}

interface Line {
  runs: TextRun[];
  top: number;
  bottom: number;
  left: number;
  right: number;
}
interface Pos {
  line: number;
  run: number;
  ch: number;
}

// Group runs into visual lines (reading order), cached per runs array.
const lineCache = new WeakMap<TextRun[], Line[]>();
function linesOf(runs: TextRun[]): Line[] {
  const hit = lineCache.get(runs);
  if (hit) return hit;
  const sorted = [...runs].sort((a, b) => a.top - b.top || a.xs[0] - b.xs[0]);
  const lines: Line[] = [];
  for (const r of sorted) {
    const h = r.bottom - r.top;
    const mid = (r.top + r.bottom) / 2;
    const left = r.xs[0];
    const right = r.xs[r.xs.length - 1];
    // Same line: vertical centre inside the line and not far away horizontally (keeps columns apart).
    const line = lines.find(
      (l) => mid > l.top && mid < l.bottom && Math.abs((l.top + l.bottom) / 2 - mid) < h * 0.5 && left < l.right + h * 3 && right > l.left - h * 3,
    );
    if (line) {
      line.runs.push(r);
      line.top = Math.min(line.top, r.top);
      line.bottom = Math.max(line.bottom, r.bottom);
      line.left = Math.min(line.left, left);
      line.right = Math.max(line.right, right);
    } else lines.push({ runs: [r], top: r.top, bottom: r.bottom, left, right });
  }
  for (const l of lines) l.runs.sort((a, b) => a.xs[0] - b.xs[0]);
  lines.sort((a, b) => a.top - b.top || a.left - b.left);
  lineCache.set(runs, lines);
  return lines;
}

/** The character nearest to a point, if the point is on or close to some text. */
function charAt(lines: Line[], x: number, y: number): Pos | null {
  let best: Pos | null = null;
  let bestD = Infinity;
  lines.forEach((l, li) => {
    const h = l.bottom - l.top;
    const dy = y < l.top ? l.top - y : y > l.bottom ? y - l.bottom : 0;
    if (dy > h * 0.6) return;
    if (x < l.left - h * 1.5 || x > l.right + h * 1.5) return;
    l.runs.forEach((r, ri) => {
      for (let i = 0; i < r.xs.length - 1; i++) {
        const dx = x < r.xs[i] ? r.xs[i] - x : x > r.xs[i + 1] ? x - r.xs[i + 1] : 0;
        const d = dx + dy * 2;
        if (d < bestD) {
          bestD = d;
          best = { line: li, run: ri, ch: i };
        }
      }
    });
  });
  return best;
}

const cmp = (a: Pos, b: Pos) => a.line - b.line || a.run - b.run || a.ch - b.ch;
const isSpace = (c: string) => /\s/.test(c);

/**
 * Returns rects covering all text between where the stroke starts and where it ends, like a
 * text selection: whole lines in between are included, and both ends extend to whole words,
 * so a missed letter or word is still covered. Null if the stroke never touched text.
 */
export function snapToText(runs: TextRun[], pts: Pt[]): [number, number, number, number][] | null {
  const lines = linesOf(runs);
  if (!lines.length || !pts.length) return null;
  let a: Pos | null = null;
  let ai = 0;
  for (; ai < pts.length && !a; ai++) a = charAt(lines, pts[ai][0], pts[ai][1]);
  if (!a) return null;
  let b: Pos | null = null;
  for (let i = pts.length - 1; i >= ai - 1 && !b; i--) b = charAt(lines, pts[i][0], pts[i][1]);
  b ??= a;
  if (cmp(a, b) > 0) [a, b] = [b, a];
  // Extend to word boundaries (within the run).
  const ra = lines[a.line].runs[a.run];
  while (a.ch > 0 && !isSpace(ra.str[a.ch - 1]) && !isSpace(ra.str[a.ch])) a = { ...a, ch: a.ch - 1 };
  const rb = lines[b.line].runs[b.run];
  while (b.ch < rb.str.length - 1 && !isSpace(rb.str[b.ch + 1]) && !isSpace(rb.str[b.ch])) b = { ...b, ch: b.ch + 1 };
  // Middle lines must overlap the stroke horizontally (so a neighbouring column is not grabbed).
  let minX = Infinity;
  let maxX = -Infinity;
  for (const [x] of pts) {
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
  }
  const rects: [number, number, number, number][] = [];
  for (let li = a.line; li <= b.line; li++) {
    const l = lines[li];
    if (li !== a.line && li !== b.line) {
      const h = l.bottom - l.top;
      if (l.right < minX - h * 2 || l.left > maxX + h * 2) continue;
    }
    const sRun = li === a.line ? a.run : 0;
    const sCh = li === a.line ? a.ch : 0;
    const eRun = li === b.line ? b.run : l.runs.length - 1;
    const eCh = li === b.line ? b.ch : l.runs[eRun].xs.length - 2;
    let x0 = l.runs[sRun].xs[sCh];
    let x1 = l.runs[eRun].xs[eCh + 1];
    // Trim trailing/leading spaces.
    const sStr = l.runs[sRun].str;
    let s = sCh;
    while (s < sStr.length - 1 && isSpace(sStr[s]) && (sRun !== eRun || s < eCh)) s++;
    x0 = l.runs[sRun].xs[s];
    const eStr = l.runs[eRun].str;
    let e = eCh;
    while (e > 0 && isSpace(eStr[e]) && (sRun !== eRun || e > s)) e--;
    x1 = l.runs[eRun].xs[e + 1];
    if (x1 - x0 <= 0) continue;
    rects.push([x0, l.top, x1 - x0, l.bottom - l.top]);
  }
  return rects.length ? rects.map(([x, y, w, h]) => [round(x), round(y), round(w), round(h)]) : null;
}

/** The text covered by highlight rects (characters whose centre is inside a rect), in reading order. */
export function textInRects(runs: TextRun[], rects: [number, number, number, number][]): string {
  const lines: string[] = [];
  for (const l of linesOf(runs)) {
    let line = '';
    for (const r of l.runs) {
      let part = '';
      for (let i = 0; i < r.str.length; i++) {
        const cx = (r.xs[i] + r.xs[i + 1]) / 2;
        const cy = (r.top + r.bottom) / 2;
        if (rects.some(([x, y, w, h]) => cx >= x && cx <= x + w && cy >= y && cy <= y + h)) part += r.str[i];
      }
      if (part) line += (line && !line.endsWith(' ') && !part.startsWith(' ') ? ' ' : '') + part;
    }
    if (line.trim()) lines.push(line.trim());
  }
  return lines.join(' ').replace(/\s+/g, ' ').slice(0, 2000);
}

function round(v: number) {
  return Math.round(v * 1e5) / 1e5;
}

/** All occurrences of `query` on a page, as [x, y, w, h] rects. */
export interface TextMatch {
  rect: [number, number, number, number];
  snippet: string;
}

export function findInRuns(runs: TextRun[], query: string): TextMatch[] {
  const q = query.toLowerCase();
  const out: TextMatch[] = [];
  if (!q) return out;
  for (const r of runs) {
    const s = r.str.toLowerCase();
    let i = s.indexOf(q);
    while (i >= 0) {
      const from = Math.max(0, i - 30);
      const snippet = (from > 0 ? '…' : '') + r.str.slice(from, i + q.length + 40) + (i + q.length + 40 < r.str.length ? '…' : '');
      out.push({ rect: [r.xs[i], r.top, r.xs[i + q.length] - r.xs[i], r.bottom - r.top], snippet });
      i = s.indexOf(q, i + q.length);
    }
  }
  return out;
}
