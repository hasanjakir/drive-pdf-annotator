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

/** Returns highlight rects for the text the stroke passed over, or null if it missed all text. */
export function snapToText(runs: TextRun[], pts: Pt[]): [number, number, number, number][] | null {
  // Assign each point to the run whose line it is inside (nearest line center if several).
  const hit = new Map<TextRun, { min: number; max: number }>();
  for (const [x, y] of pts) {
    let best: TextRun | null = null;
    let bestD = Infinity;
    for (const r of runs) {
      if (y < r.top || y > r.bottom) continue;
      const pad = (r.bottom - r.top) * 0.5;
      if (x < r.xs[0] - pad || x > r.xs[r.xs.length - 1] + pad) continue;
      const d = Math.abs(y - (r.top + r.bottom) / 2);
      if (d < bestD) {
        bestD = d;
        best = r;
      }
    }
    if (!best) continue;
    const h = hit.get(best);
    if (h) {
      h.min = Math.min(h.min, x);
      h.max = Math.max(h.max, x);
    } else hit.set(best, { min: x, max: x });
  }
  // Treat runs on the same line as one: extend the x-range across runs between the stroke's ends.
  const rects: [number, number, number, number][] = [];
  for (const [r, { min, max }] of hit) {
    let first = -1;
    let last = -1;
    for (let i = 0; i < r.xs.length - 1; i++) {
      const c = (r.xs[i] + r.xs[i + 1]) / 2;
      if (c >= min && c <= max) {
        if (first < 0) first = i;
        last = i;
      }
    }
    // A short tap on one character still selects it.
    if (first < 0) {
      for (let i = 0; i < r.xs.length - 1; i++) if (r.xs[i] <= max && r.xs[i + 1] >= min) first = last = i;
    }
    if (first < 0) continue;
    rects.push([r.xs[first], r.top, r.xs[last + 1] - r.xs[first], r.bottom - r.top]);
  }
  return rects.length ? rects.map(([x, y, w, h]) => [round(x), round(y), round(w), round(h)]) : null;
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
