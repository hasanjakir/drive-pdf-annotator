// SVG geometry for annotations. Ink is drawn as vector paths, so it stays
// sharp at every zoom level and costs almost no memory.
import type { Stroke } from './annotations';

/** SVG coordinate units across the page width. */
export const UNITS = 1000;

const r = (v: number) => Math.round(v * 10) / 10;

type XY = [number, number];

/** Light smoothing of hand-drawn points (two passes of a [1 2 1] filter), endpoints kept. */
function relax(pts: XY[]): XY[] {
  let cur = pts;
  for (let pass = 0; pass < 2 && cur.length > 2; pass++) {
    const next: XY[] = [cur[0]];
    for (let i = 1; i < cur.length - 1; i++) {
      next.push([(cur[i - 1][0] + 2 * cur[i][0] + cur[i + 1][0]) / 4, (cur[i - 1][1] + 2 * cur[i][1] + cur[i + 1][1]) / 4]);
    }
    next.push(cur[cur.length - 1]);
    cur = next;
  }
  return cur;
}

/** Smooth curve through points: quadratic Béziers between segment midpoints. */
function curve(pts: XY[], move = true): string {
  if (pts.length === 1) return `${move ? 'M' : 'L'}${r(pts[0][0])},${r(pts[0][1])}`;
  let d = `${move ? 'M' : 'L'}${r(pts[0][0])},${r(pts[0][1])}`;
  if (pts.length === 2) return d + `L${r(pts[1][0])},${r(pts[1][1])}`;
  for (let i = 1; i < pts.length - 1; i++) {
    const mx = (pts[i][0] + pts[i + 1][0]) / 2;
    const my = (pts[i][1] + pts[i + 1][1]) / 2;
    d += `Q${r(pts[i][0])},${r(pts[i][1])} ${r(mx)},${r(my)}`;
  }
  const last = pts[pts.length - 1];
  return d + `L${r(last[0])},${r(last[1])}`;
}

export interface PenGeometry {
  d: string;
  /** 'stroke': draw `d` as a line of `width`; 'fill': `d` is a closed outline. */
  mode: 'stroke' | 'fill';
  width: number;
}

/** Geometry for a pen stroke in page units: a smooth centre line when the width is constant,
 *  or a smooth filled outline when pressure varies. */
export function penGeometry(s: Stroke, aspect: number): PenGeometry {
  const base = s.width * UNITS;
  const raw = s.points.map(([x, y]) => [x * UNITS, y * UNITS * aspect] as XY);
  const pressures = s.points.map((p) => p[2]);
  const constant = pressures.every((p) => Math.abs(p - pressures[0]) < 0.02);
  if (constant || raw.length < 3) {
    const width = base * (0.5 + pressures[0]);
    const pts = raw.length === 1 ? [raw[0], [raw[0][0] + 0.01, raw[0][1]] as XY] : relax(raw);
    return { d: curve(pts), mode: 'stroke', width };
  }
  const pts = relax(raw);
  // Smooth the pressure too, so width changes gently.
  const pr = pressures.map((_, i) => {
    const a = pressures[Math.max(0, i - 2)];
    const b = pressures[Math.min(pressures.length - 1, i + 2)];
    return (a + 2 * pressures[i] + b) / 4;
  });
  const left: XY[] = [];
  const right: XY[] = [];
  for (let i = 0; i < pts.length; i++) {
    const a = pts[Math.max(0, i - 1)];
    const b = pts[Math.min(pts.length - 1, i + 1)];
    let dx = b[0] - a[0];
    let dy = b[1] - a[1];
    const len = Math.hypot(dx, dy) || 1;
    dx /= len;
    dy /= len;
    const h = (base * (0.5 + pr[i])) / 2;
    left.push([pts[i][0] - dy * h, pts[i][1] + dx * h]);
    right.push([pts[i][0] + dy * h, pts[i][1] - dx * h]);
  }
  const hEnd = r((base * (0.5 + pr[pr.length - 1])) / 2);
  const hStart = r((base * (0.5 + pr[0])) / 2);
  const rl = right[right.length - 1];
  const d =
    curve(left) +
    `A${hEnd},${hEnd} 0 0,0 ${r(rl[0])},${r(rl[1])}` +
    curve(right.reverse(), false) +
    `A${hStart},${hStart} 0 0,0 ${r(left[0][0])},${r(left[0][1])}Z`;
  return { d, mode: 'fill', width: 0 };
}

/** Kept for compatibility: filled/stroked path string only. */
export function penOutline(s: Stroke, aspect: number): string {
  return penGeometry(s, aspect).d;
}

/** Centre line of a stroke (used for highlighter strokes). */
export function polyline(s: Stroke, aspect: number): string {
  const pts = s.points.length === 1 ? [s.points[0], [s.points[0][0] + 0.0005, s.points[0][1], 0]] : s.points;
  return pts.map(([x, y]) => `${r(x * UNITS)},${r(y * UNITS * aspect)}`).join(' ');
}
