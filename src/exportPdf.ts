import { BlendMode, LineCapStyle, PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import type { AnnotationDoc } from './annotations';
import { UNITS, penGeometry } from './ink';

function hexToRgb(hex: string) {
  const n = parseInt(hex.replace('#', ''), 16);
  return rgb(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255);
}

/** Bakes annotations into a copy of the PDF so any reader can show them. */
export async function exportAnnotated(bytes: ArrayBuffer, doc: AnnotationDoc): Promise<Uint8Array> {
  const pdf = await PDFDocument.load(bytes, { ignoreEncryption: true });
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const pages = pdf.getPages();
  for (const item of Object.values(doc.items)) {
    if (item.deleted) continue;
    const page = pages[item.page - 1];
    if (!page) continue;
    const box = page.getCropBox();
    const X = (x: number) => box.x + x * box.width;
    const Y = (y: number) => box.y + box.height - y * box.height;
    if (item.kind === 'stroke' && item.tool === 'pen') {
      // Same smooth geometry as on screen, in page units (UNITS across the width).
      const g = penGeometry(item, box.height / box.width);
      const k = box.width / UNITS;
      const color = hexToRgb(item.color);
      if (g.mode === 'stroke') {
        page.drawSvgPath(g.d, { x: box.x, y: box.y + box.height, scale: k, borderColor: color, borderWidth: g.width * k, borderLineCap: LineCapStyle.Round });
      } else {
        page.drawSvgPath(g.d, { x: box.x, y: box.y + box.height, scale: k, color });
      }
    } else if (item.kind === 'stroke') {
      const color = hexToRgb(item.color);
      const hl = item.tool === 'highlighter';
      const pts = item.points.length === 1 ? [item.points[0], item.points[0]] : item.points;
      for (let i = 1; i < pts.length; i++) {
        const p = hl ? 0.5 : (pts[i - 1][2] + pts[i][2]) / 2;
        page.drawLine({
          start: { x: X(pts[i - 1][0]), y: Y(pts[i - 1][1]) },
          end: { x: X(pts[i][0]) + (pts.length === 2 && i === 1 ? 0.3 : 0), y: Y(pts[i][1]) },
          thickness: item.width * box.width * (hl ? 1 : 0.5 + p),
          color,
          opacity: hl ? 0.35 : 1,
          lineCap: hl ? LineCapStyle.Butt : LineCapStyle.Round,
        });
      }
    } else if (item.kind === 'highlight' && item.style === 'underline') {
      for (const [x, y, w, h] of item.rects) {
        const t = Math.max(0.6, h * box.height * 0.07);
        page.drawRectangle({ x: X(x), y: Y(y + h) - t * 0.4, width: w * box.width, height: t, color: hexToRgb(item.color) });
      }
    } else if (item.kind === 'highlight') {
      for (const [x, y, w, h] of item.rects) {
        page.drawRectangle({
          x: X(x),
          y: Y(y + h),
          width: w * box.width,
          height: h * box.height,
          color: hexToRgb(item.color),
          opacity: 0.38,
          blendMode: BlendMode.Multiply,
        });
      }
    } else if (item.kind === 'signature') {
      const png = await pdf.embedPng(item.src);
      page.drawImage(png, { x: X(item.x), y: Y(item.y + item.h), width: item.w * box.width, height: item.h * box.height });
    } else if (item.kind === 'shape') {
      const color = hexToRgb(item.color);
      const thickness = item.width * box.width;
      const [x1, y1, x2, y2] = [X(item.x1), Y(item.y1), X(item.x2), Y(item.y2)];
      if (item.shape === 'line' || item.shape === 'arrow') {
        page.drawLine({ start: { x: x1, y: y1 }, end: { x: x2, y: y2 }, thickness, color, lineCap: LineCapStyle.Round });
        if (item.shape === 'arrow') {
          for (const [hx, hy] of arrowHead(x1, y1, x2, y2, Math.max(8, thickness * 4))) {
            page.drawLine({ start: { x: x2, y: y2 }, end: { x: hx, y: hy }, thickness, color, lineCap: LineCapStyle.Round });
          }
        }
      } else if (item.shape === 'rect') {
        page.drawRectangle({
          x: Math.min(x1, x2),
          y: Math.min(y1, y2),
          width: Math.abs(x2 - x1),
          height: Math.abs(y2 - y1),
          borderColor: color,
          borderWidth: thickness,
        });
      } else {
        page.drawEllipse({
          x: (x1 + x2) / 2,
          y: (y1 + y2) / 2,
          xScale: Math.abs(x2 - x1) / 2,
          yScale: Math.abs(y2 - y1) / 2,
          borderColor: color,
          borderWidth: thickness,
        });
      }
    } else if (item.kind === 'note') {
      const size = 9;
      // Standard fonts only cover Latin-1; replace anything else.
      const text = item.text.replace(/[^\x20-\x7E\xA0-\xFF\n]/g, '?');
      const lines = text.split('\n');
      const w = Math.max(...lines.map((l) => font.widthOfTextAtSize(l, size)), 10) + 8;
      const h = lines.length * (size + 2) + 6;
      page.drawRectangle({ x: X(item.x), y: Y(item.y) - h, width: w, height: h, color: rgb(1, 0.95, 0.6), opacity: 0.95 });
      lines.forEach((l, i) =>
        page.drawText(l, { x: X(item.x) + 4, y: Y(item.y) - 4 - (i + 1) * (size + 2) + 3, size, font, color: rgb(0.1, 0.1, 0.1) }),
      );
    }
  }
  return pdf.save();
}

/** Two end points of an arrow head at (x2, y2), in any coordinate system. */
export function arrowHead(x1: number, y1: number, x2: number, y2: number, len: number): [number, number][] {
  const a = Math.atan2(y2 - y1, x2 - x1);
  return [a + Math.PI * 0.85, a - Math.PI * 0.85].map((t) => [x2 + Math.cos(t) * len, y2 + Math.sin(t) * len] as [number, number]);
}
