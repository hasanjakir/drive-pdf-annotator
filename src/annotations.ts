// Annotation model. Every item has a unique id and an updatedAt timestamp.
// Deletion is a tombstone (deleted: true), so merging two copies is a simple
// "newest version of each id wins" and never loses another device's work.

export type Tool = 'pen' | 'highlighter' | 'underline' | 'eraser' | 'note' | 'hand' | 'lasso' | 'shape' | 'sign';
export type ShapeKind = 'line' | 'arrow' | 'rect' | 'ellipse';

/** x, y are fractions (0..1) of the page width/height; p is pen pressure. */
export type Pt = [x: number, y: number, p: number];

interface Base {
  id: string;
  page: number; // 1-based
  updatedAt: number;
  deleted?: boolean;
  device?: string;
  /** Name of the device that created it, e.g. "iPad" or "Laptop". */
  by?: string;
  /** Google account name of the person who created it. */
  author?: string;
  /** When it was first made (ms). Older items only have updatedAt. */
  createdAt?: number;
}

export interface Stroke extends Base {
  kind: 'stroke';
  tool: 'pen' | 'highlighter';
  color: string;
  /** Line width as a fraction of page width. */
  width: number;
  points: Pt[];
}

export interface Note extends Base {
  kind: 'note';
  x: number;
  y: number;
  text: string;
}

/** Text highlight snapped to the PDF's text. Rects are [x, y, w, h] as page fractions. */
export interface Highlight extends Base {
  kind: 'highlight';
  color: string;
  /** 'underline' draws a line under the text instead of a translucent band. */
  style?: 'underline';
  rects: [number, number, number, number][];
  /** The text that was highlighted, for the comments pane. */
  text?: string;
}

/** A comment on a highlight/underline (target = its id). Separate items, so two devices can comment at once. */
export interface Comment extends Base {
  kind: 'comment';
  target: string;
  text: string;
}

/** Straight line, arrow, rectangle or ellipse between two corner points (page fractions). */
export interface Shape extends Base {
  kind: 'shape';
  shape: ShapeKind;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  color: string;
  width: number;
}

/** User bookmark on a page. */
export interface Bookmark extends Base {
  kind: 'bookmark';
  title: string;
}

/** Signature image placed on a page. x, y, w, h are page fractions; src is a PNG data URL. */
export interface Signature extends Base {
  kind: 'signature';
  x: number;
  y: number;
  w: number;
  h: number;
  src: string;
}

export type Item = Stroke | Note | Highlight | Shape | Bookmark | Signature | Comment;

/** Last reading position, shared between devices (newest wins). */
export interface Position {
  page: number;
  updatedAt: number;
  by?: string;
}

export interface AnnotationDoc {
  format: 'drive-pdf-annotator/1';
  pdfId: string;
  items: Record<string, Item>;
  position?: Position;
}

export function emptyDoc(pdfId: string): AnnotationDoc {
  return { format: 'drive-pdf-annotator/1', pdfId, items: {} };
}

export function newId(): string {
  return crypto.randomUUID();
}

export function deviceId(): string {
  let id = localStorage.getItem('deviceId');
  if (!id) {
    id = newId().slice(0, 8);
    localStorage.setItem('deviceId', id);
  }
  return id;
}

export function deviceName(): string {
  const saved = localStorage.getItem('deviceName');
  if (saved) return saved;
  const ua = navigator.userAgent;
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return 'iPad';
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/Android/.test(ua)) return 'Android';
  if (/Windows/.test(ua)) return 'Laptop';
  if (/Macintosh/.test(ua)) return 'Mac';
  return 'Computer';
}

export function setDeviceName(name: string): void {
  localStorage.setItem('deviceName', name.trim().slice(0, 24));
}

/** Stable color for a device name. */
export function deviceColor(name: string): string {
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) % 360;
  return `hsl(${(h * 7) % 360} 65% 45%)`;
}

function newer(a: Item, b: Item): Item {
  if (a.updatedAt !== b.updatedAt) return a.updatedAt > b.updatedAt ? a : b;
  if (!!a.deleted !== !!b.deleted) return a.deleted ? a : b;
  return a;
}

export function merge(a: AnnotationDoc, b: AnnotationDoc): AnnotationDoc {
  const items: Record<string, Item> = { ...a.items };
  for (const [id, item] of Object.entries(b.items)) {
    items[id] = items[id] ? newer(items[id], item) : item;
  }
  const pa = a.position;
  const pb = b.position;
  const position = !pa ? pb : !pb ? pa : pb.updatedAt > pa.updatedAt ? pb : pa;
  return { ...a, items, position };
}

/** True if `a` contains something `b` lacks or has an older version of. */
export function hasNewerThan(a: AnnotationDoc, b: AnnotationDoc): boolean {
  for (const [id, item] of Object.entries(a.items)) {
    const other = b.items[id];
    if (!other || item.updatedAt > other.updatedAt || (item.deleted && !other.deleted)) return true;
  }
  return !!a.position && (!b.position || a.position.updatedAt > b.position.updatedAt);
}

export function parseDoc(text: string, pdfId: string): AnnotationDoc {
  try {
    const d = JSON.parse(text);
    if (d && typeof d.items === 'object') return { format: 'drive-pdf-annotator/1', pdfId, items: d.items, position: d.position };
  } catch {
    /* fall through */
  }
  return emptyDoc(pdfId);
}

export function itemsForPage(doc: AnnotationDoc, page: number): Item[] {
  return Object.values(doc.items).filter((i) => i.page === page && !i.deleted);
}

export function drawStroke(ctx: CanvasRenderingContext2D, s: Stroke, w: number, h: number): void {
  if (s.points.length === 0) return;
  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = s.color;
  if (s.tool === 'highlighter') {
    ctx.globalAlpha = 0.35;
    ctx.globalCompositeOperation = 'multiply';
    ctx.lineCap = 'butt';
    ctx.beginPath();
    ctx.lineWidth = s.width * w;
    s.points.forEach(([x, y], i) => (i ? ctx.lineTo(x * w, y * h) : ctx.moveTo(x * w, y * h)));
    if (s.points.length === 1) ctx.lineTo(s.points[0][0] * w + 0.5, s.points[0][1] * h);
    ctx.stroke();
  } else {
    // Pressure-sensitive pen: draw segment by segment with varying width.
    const pts = s.points;
    if (pts.length === 1) {
      ctx.beginPath();
      ctx.fillStyle = s.color;
      ctx.arc(pts[0][0] * w, pts[0][1] * h, (s.width * w * (0.5 + pts[0][2])) / 2, 0, Math.PI * 2);
      ctx.fill();
    }
    for (let i = 1; i < pts.length; i++) {
      const [x0, y0, p0] = pts[i - 1];
      const [x1, y1, p1] = pts[i];
      ctx.beginPath();
      ctx.lineWidth = s.width * w * (0.5 + (p0 + p1) / 2);
      ctx.moveTo(x0 * w, y0 * h);
      ctx.lineTo(x1 * w, y1 * h);
      ctx.stroke();
    }
  }
  ctx.restore();
}

export function drawHighlight(ctx: CanvasRenderingContext2D, h: Highlight, w: number, ht: number): void {
  ctx.save();
  ctx.globalAlpha = 0.38;
  ctx.globalCompositeOperation = 'multiply';
  ctx.fillStyle = h.color;
  for (const [x, y, rw, rh] of h.rects) ctx.fillRect(x * w, y * ht, rw * w, rh * ht);
  ctx.restore();
}

/** Distance from point to segment, in normalized units scaled by aspect. */
function segDist(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const len = dx * dx + dy * dy;
  let t = len ? ((px - ax) * dx + (py - ay) * dy) / len : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

/** Returns ids of strokes on `page` that pass within `radius` (fraction of width) of (x, y). */
export function hitTest(doc: AnnotationDoc, page: number, x: number, y: number, radius: number, aspect: number): string[] {
  const hits: string[] = [];
  for (const item of itemsForPage(doc, page)) {
    if (item.kind === 'stroke') {
      const pts = item.points;
      const r = radius + item.width / 2;
      for (let i = 0; i < pts.length; i++) {
        const a = pts[Math.max(0, i - 1)];
        const b = pts[i];
        if (segDist(x, y * aspect, a[0], a[1] * aspect, b[0], b[1] * aspect) <= r) {
          hits.push(item.id);
          break;
        }
      }
    } else if (item.kind === 'shape') {
      if (shapeDistance(item, x, y, aspect) <= radius + item.width / 2) hits.push(item.id);
    } else if (item.kind === 'bookmark' || item.kind === 'comment') {
      continue;
    } else if (item.kind === 'signature') {
      if (x >= item.x && x <= item.x + item.w && y >= item.y && y <= item.y + item.h) hits.push(item.id);
    } else if (item.kind === 'highlight') {
      const r = radius;
      if (item.rects.some(([rx, ry, rw, rh]) => x >= rx - r && x <= rx + rw + r && y * aspect >= (ry - r) * aspect && y <= ry + rh + r / aspect))
        hits.push(item.id);
    } else if (Math.hypot(item.x - x, (item.y - y) * aspect) <= radius + 0.015) {
      hits.push(item.id);
    }
  }
  return hits;
}

/** Approximate distance from (x, y) to a shape's outline, in page-width units. */
export function shapeDistance(s: Shape, x: number, y: number, aspect: number): number {
  const Y = (v: number) => v * aspect;
  if (s.shape === 'line' || s.shape === 'arrow') return segDist(x, Y(y), s.x1, Y(s.y1), s.x2, Y(s.y2));
  const [l, r] = [Math.min(s.x1, s.x2), Math.max(s.x1, s.x2)];
  const [t, b] = [Math.min(s.y1, s.y2), Math.max(s.y1, s.y2)];
  if (s.shape === 'rect') {
    return Math.min(
      segDist(x, Y(y), l, Y(t), r, Y(t)),
      segDist(x, Y(y), r, Y(t), r, Y(b)),
      segDist(x, Y(y), r, Y(b), l, Y(b)),
      segDist(x, Y(y), l, Y(b), l, Y(t)),
    );
  }
  const cx = (l + r) / 2;
  const cy = Y((t + b) / 2);
  const rx = (r - l) / 2 || 1e-6;
  const ry = Y((b - t) / 2) || 1e-6;
  const k = Math.hypot((x - cx) / rx, (Y(y) - cy) / ry);
  return Math.abs(k - 1) * Math.min(rx, ry);
}

/** Representative points of an item, for lasso selection. */
export function itemPoints(it: Item): [number, number][] {
  switch (it.kind) {
    case 'stroke':
      return it.points.map(([x, y]) => [x, y]);
    case 'highlight':
      return it.rects.flatMap(([x, y, w, h]) => [
        [x, y],
        [x + w, y + h],
        [x + w / 2, y + h / 2],
      ]);
    case 'shape':
      return [
        [it.x1, it.y1],
        [it.x2, it.y2],
        [(it.x1 + it.x2) / 2, (it.y1 + it.y2) / 2],
      ];
    case 'note':
      return [[it.x, it.y]];
    case 'signature':
      return [
        [it.x, it.y],
        [it.x + it.w, it.y + it.h],
        [it.x + it.w / 2, it.y + it.h / 2],
      ];
    default:
      return [];
  }
}

/** Returns a copy of the item moved by (dx, dy) page fractions. */
export function moveItem(it: Item, dx: number, dy: number): Item {
  switch (it.kind) {
    case 'stroke':
      return { ...it, points: it.points.map(([x, y, p]) => [x + dx, y + dy, p]) };
    case 'highlight':
      return { ...it, rects: it.rects.map(([x, y, w, h]) => [x + dx, y + dy, w, h]) };
    case 'shape':
      return { ...it, x1: it.x1 + dx, y1: it.y1 + dy, x2: it.x2 + dx, y2: it.y2 + dy };
    case 'note':
    case 'signature':
      return { ...it, x: it.x + dx, y: it.y + dy };
    default:
      return it;
  }
}

export function pointInPolygon(x: number, y: number, poly: [number, number][]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i];
    const [xj, yj] = poly[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/**
 * Cuts the parts of a stroke that lie under the eraser (circles of radius `r` at `centers`).
 * Returns null if the stroke is untouched, otherwise the remaining pieces (possibly none).
 */
export function eraseStrokePart(s: Stroke, centers: [number, number][], r: number, aspect: number): Stroke[] | null {
  const rr = r + s.width / 2;
  const near = (x: number, y: number, pad: number) => centers.some(([cx, cy]) => Math.hypot(cx - x, (cy - y) * aspect) <= rr + pad);
  // Add points where the stroke passes near the eraser, so the cut is close to the eraser's edge.
  const pts: Pt[] = [];
  const src = s.points;
  for (let i = 0; i < src.length; i++) {
    const b = src[i];
    if (i > 0) {
      const a = src[i - 1];
      const len = Math.hypot(b[0] - a[0], (b[1] - a[1]) * aspect);
      const close = centers.some(([cx, cy]) => segDist(cx, cy * aspect, a[0], a[1] * aspect, b[0], b[1] * aspect) <= rr * 1.5);
      if (close && len > rr / 3) {
        const n = Math.min(60, Math.ceil(len / (rr / 3)));
        for (let k = 1; k < n; k++) {
          const t = k / n;
          pts.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, (a[2] ?? 0.5) + ((b[2] ?? 0.5) - (a[2] ?? 0.5)) * t]);
        }
      }
    }
    pts.push(b);
  }
  const keep = pts.map(([x, y]) => !near(x, y, 0));
  if (keep.every(Boolean)) return null;
  const pieces: Stroke[] = [];
  let cur: Pt[] = [];
  const flush = () => {
    if (cur.length >= 2)
      pieces.push({ ...s, id: newId(), points: cur.map(([x, y, p]) => [Math.round(x * 1e4) / 1e4, Math.round(y * 1e4) / 1e4, p]) });
    cur = [];
  };
  pts.forEach((p, i) => (keep[i] ? cur.push(p) : flush()));
  flush();
  return pieces;
}
