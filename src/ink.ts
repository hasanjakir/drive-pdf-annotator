// SVG geometry for annotations. Ink is drawn as vector paths, so it stays
// sharp at every zoom level and costs almost no memory.
import type { Pt, Stroke } from './annotations';

/** SVG coordinate units across the page width. */
export const UNITS = 1000;

const r = (v: number) => Math.round(v * 10) / 10;

/** Filled outline of a pressure-sensitive pen stroke, in page units. */
export function penOutline(s: Stroke, aspect: number): string {
  const pts = s.points.map(([x, y, p]) => [x * UNITS, y * UNITS * aspect, p] as Pt);
  const base = s.width * UNITS;
  const hw = (p: number) => (base * (0.5 + p)) / 2;
  if (pts.length === 1) {
    const [x, y, p] = pts[0];
    const h = hw(p);
    return `M${r(x - h)},${r(y)}a${r(h)},${r(h)} 0 1,0 ${r(2 * h)},0a${r(h)},${r(h)} 0 1,0 ${r(-2 * h)},0Z`;
  }
  const left: string[] = [];
  const right: string[] = [];
  for (let i = 0; i < pts.length; i++) {
    const a = pts[Math.max(0, i - 1)];
    const b = pts[Math.min(pts.length - 1, i + 1)];
    let dx = b[0] - a[0];
    let dy = b[1] - a[1];
    const len = Math.hypot(dx, dy) || 1;
    dx /= len;
    dy /= len;
    const h = hw(pts[i][2]);
    left.push(`${r(pts[i][0] - dy * h)},${r(pts[i][1] + dx * h)}`);
    right.push(`${r(pts[i][0] + dy * h)},${r(pts[i][1] - dx * h)}`);
  }
  const hEnd = r(hw(pts[pts.length - 1][2]));
  const hStart = r(hw(pts[0][2]));
  return `M${left.join('L')}A${hEnd},${hEnd} 0 0,0 ${right[right.length - 1]}L${right.reverse().join('L')}A${hStart},${hStart} 0 0,0 ${left[0]}Z`;
}

/** Centre line of a stroke (used for highlighter strokes). */
export function polyline(s: Stroke, aspect: number): string {
  const pts = s.points.length === 1 ? [s.points[0], [s.points[0][0] + 0.0005, s.points[0][1], 0]] : s.points;
  return pts.map(([x, y]) => `${r(x * UNITS)},${r(y * UNITS * aspect)}`).join(' ');
}
