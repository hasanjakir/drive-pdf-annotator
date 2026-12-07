// Annotation model. Every item has a unique id and an updatedAt timestamp.
// Deletion is a tombstone (deleted: true), so merging two copies is a simple
// "newest version of each id wins" and never loses another device's work.

export type Tool = 'pen' | 'highlighter' | 'eraser' | 'note' | 'hand';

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
  rects: [number, number, number, number][];
}

export type Item = Stroke | Note | Highlight;

export interface AnnotationDoc {
  format: 'drive-pdf-annotator/1';
  pdfId: string;
  items: Record<string, Item>;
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
  return { ...a, items };
}

/** True if `a` contains something `b` lacks or has an older version of. */
export function hasNewerThan(a: AnnotationDoc, b: AnnotationDoc): boolean {
  for (const [id, item] of Object.entries(a.items)) {
    const other = b.items[id];
    if (!other || item.updatedAt > other.updatedAt || (item.deleted && !other.deleted)) return true;
  }
  return false;
}

export function parseDoc(text: string, pdfId: string): AnnotationDoc {
  try {
    const d = JSON.parse(text);
    if (d && typeof d.items === 'object') return { format: 'drive-pdf-annotator/1', pdfId, items: d.items };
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
