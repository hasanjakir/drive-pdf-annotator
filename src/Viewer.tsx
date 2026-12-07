import { useEffect, useRef, useState } from 'react';
// Legacy build: works on older Safari / iPadOS versions too.
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';
import type { AnnotationDoc, Highlight, Item, Note, Pt, Stroke, Tool } from './annotations';
import { deviceId, drawHighlight, drawStroke, hitTest, itemsForPage, newId } from './annotations';
import type { TextRun } from './textSnap';
import { loadTextRuns, snapToText } from './textSnap';

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

export interface PenSettings {
  tool: Tool;
  color: string;
  width: number; // fraction of page width
  penOnly: boolean; // fingers scroll, only Apple Pencil / stylus draws
  snapText?: boolean; // highlighter snaps to text (default on)
}

interface Props {
  bytes: ArrayBuffer;
  doc: AnnotationDoc;
  apply: (items: Item[]) => void;
  settings: PenSettings;
  zoom: number;
  onUndoStack: (push: Item[]) => void;
  /** Open the tool palette at a screen position (Pencil hold or right-click). */
  onPalette: (x: number, y: number) => void;
}

interface PageSize {
  w: number;
  h: number;
}

export default function Viewer({ bytes, doc, apply, settings, zoom, onUndoStack, onPalette }: Props) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [pdf, setPdf] = useState<pdfjs.PDFDocumentProxy | null>(null);
  const [sizes, setSizes] = useState<PageSize[]>([]);
  const [width, setWidth] = useState(800);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    let loaded: pdfjs.PDFDocumentProxy | null = null;
    // pdf.js takes ownership of the buffer it is given, so pass a copy.
    const task = pdfjs.getDocument({ data: new Uint8Array(bytes.slice(0)) });
    const timeout = window.setTimeout(() => !cancelled && !loaded && setError('Timed out opening the PDF (the PDF engine did not start).'), 30000);
    task.promise
      .then(async (p) => {
        loaded = p;
        const s: PageSize[] = [];
        for (let i = 1; i <= p.numPages; i++) {
          const vp = (await p.getPage(i)).getViewport({ scale: 1 });
          s.push({ w: vp.width, h: vp.height });
        }
        if (!cancelled) {
          setSizes(s);
          setPdf(p);
        }
      })
      .catch((e) => !cancelled && setError(String(e)));
    return () => {
      cancelled = true;
      window.clearTimeout(timeout);
      void task.destroy();
      void loaded?.cleanup();
    };
  }, [bytes]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(Math.min(el.clientWidth - 24, 1400)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  if (error) return <div className="center">Could not open PDF: {error}</div>;

  return (
    <div className="scroller" ref={scrollRef}>
      {!pdf && <div className="center">Opening…</div>}
      {pdf &&
        sizes.map((s, i) => (
          <Page
            key={i}
            pdf={pdf}
            pageNum={i + 1}
            cssWidth={width * zoom}
            aspect={s.h / s.w}
            items={itemsForPage(doc, i + 1)}
            doc={doc}
            apply={apply}
            settings={settings}
            scroller={scrollRef}
            onUndoStack={onUndoStack}
            onPalette={onPalette}
          />
        ))}
    </div>
  );
}

interface PageProps {
  pdf: pdfjs.PDFDocumentProxy;
  pageNum: number;
  cssWidth: number;
  aspect: number;
  items: Item[];
  doc: AnnotationDoc;
  apply: (items: Item[]) => void;
  settings: PenSettings;
  scroller: React.RefObject<HTMLDivElement | null>;
  onUndoStack: (push: Item[]) => void;
  onPalette: (x: number, y: number) => void;
}

const HOLD_MS = 500;

function Page({ pdf, pageNum, cssWidth, aspect, items, doc, apply, settings, scroller, onUndoStack, onPalette }: PageProps) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const pdfCanvas = useRef<HTMLCanvasElement>(null);
  const inkCanvas = useRef<HTMLCanvasElement>(null);
  const [visible, setVisible] = useState(false);
  const cssHeight = cssWidth * aspect;
  const dpr = window.devicePixelRatio || 1;
  const inkScale = Math.min(dpr, Math.sqrt(12_000_000 / (cssWidth * cssWidth * aspect)));

  // Only render pages near the viewport.
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const io = new IntersectionObserver(([e]) => setVisible(e.isIntersecting), {
      root: scroller.current,
      rootMargin: '1200px 0px',
    });
    io.observe(el);
    return () => io.disconnect();
  }, [scroller]);

  useEffect(() => {
    if (!visible) {
      // Release canvas memory for pages far off screen; iPad Safari has a low total canvas limit.
      if (pdfCanvas.current) pdfCanvas.current.width = pdfCanvas.current.height = 0;
      return;
    }
    let task: pdfjs.RenderTask | null = null;
    let cancelled = false;
    pdf.getPage(pageNum).then((page) => {
      if (cancelled || !pdfCanvas.current) return;
      const base = page.getViewport({ scale: 1 });
      let scale = (cssWidth / base.width) * dpr;
      // iOS Safari refuses canvases above ~16.7M pixels; stay well under.
      const maxPixels = 12_000_000;
      if (base.width * base.height * scale * scale > maxPixels) scale = Math.sqrt(maxPixels / (base.width * base.height));
      const vp = page.getViewport({ scale });
      const c = pdfCanvas.current;
      c.width = Math.floor(vp.width);
      c.height = Math.floor(vp.height);
      task = page.render({ canvas: c, viewport: vp });
      task.promise.catch(() => {});
    });
    return () => {
      cancelled = true;
      task?.cancel();
    };
  }, [visible, pdf, pageNum, cssWidth, dpr]);

  // Text positions for snapping highlights, loaded once per page.
  const textRuns = useRef<TextRun[] | null>(null);
  useEffect(() => {
    if (!visible || textRuns.current) return;
    let cancelled = false;
    pdf
      .getPage(pageNum)
      .then(loadTextRuns)
      .then((r) => {
        if (!cancelled) textRuns.current = r;
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [visible, pdf, pageNum]);

  // Redraw ink whenever items or size change.
  const redraw = (extra?: Stroke) => {
    const c = inkCanvas.current;
    if (!c) return;
    const ctx = c.getContext('2d')!;
    ctx.setTransform(inkScale, 0, 0, inkScale, 0, 0);
    ctx.clearRect(0, 0, cssWidth, cssHeight);
    for (const it of items) {
      if (it.kind === 'stroke') drawStroke(ctx, it, cssWidth, cssHeight);
      else if (it.kind === 'highlight') drawHighlight(ctx, it, cssWidth, cssHeight);
    }
    if (extra) drawStroke(ctx, extra, cssWidth, cssHeight);
  };
  useEffect(() => {
    const c = inkCanvas.current;
    if (!c) return;
    if (!visible) {
      c.width = c.height = 0;
      return;
    }
    c.width = Math.floor(cssWidth * inkScale);
    c.height = Math.floor(cssHeight * inkScale);
    redraw();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, cssWidth, cssHeight, visible]);

  // --- Input handling ---
  const live = useRef<Stroke | null>(null);
  const touchPan = useRef<{ id: number; x: number; y: number } | null>(null);
  const hold = useRef<{ timer: number; x: number; y: number } | null>(null);

  const cancelHold = () => {
    if (hold.current) window.clearTimeout(hold.current.timer);
    hold.current = null;
  };

  // Pencil held still for HOLD_MS opens the tool palette instead of drawing.
  const startHold = (e: React.PointerEvent) => {
    cancelHold();
    if (e.pointerType !== 'pen') return;
    const { clientX, clientY } = e;
    hold.current = {
      x: clientX,
      y: clientY,
      timer: window.setTimeout(() => {
        hold.current = null;
        live.current = null;
        redraw();
        onPalette(clientX, clientY);
      }, HOLD_MS),
    };
  };

  const toPt = (e: PointerEvent | React.PointerEvent): Pt => {
    const r = inkCanvas.current!.getBoundingClientRect();
    const p = e.pointerType === 'pen' ? e.pressure || 0.5 : 0.5;
    return [(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height, Math.round(p * 100) / 100];
  };

  const eraseAt = (pt: Pt) => {
    const ids = hitTest(doc, pageNum, pt[0], pt[1], 0.012, aspect);
    if (!ids.length) return;
    const now = Date.now();
    onUndoStack(ids.map((id) => doc.items[id]));
    apply(ids.map((id) => ({ ...doc.items[id], deleted: true, updatedAt: now, device: deviceId() }) as Item));
  };

  const drawing = settings.tool !== 'hand';

  const onDown = (e: React.PointerEvent) => {
    startHold(e);
    if (!drawing) return;
    if (e.pointerType === 'touch' && settings.penOnly) {
      touchPan.current = { id: e.pointerId, x: e.clientX, y: e.clientY };
      return;
    }
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    e.preventDefault();
    try {
      (e.target as HTMLElement).setPointerCapture(e.pointerId);
    } catch {
      /* synthetic or already-released pointer */
    }
    const pt = toPt(e);
    if (settings.tool === 'eraser') {
      eraseAt(pt);
      live.current = { kind: 'stroke', id: '', page: pageNum, tool: 'pen', color: '', width: 0, points: [], updatedAt: 0 };
      return;
    }
    if (settings.tool === 'note') return;
    live.current = {
      kind: 'stroke',
      id: newId(),
      page: pageNum,
      tool: settings.tool === 'highlighter' ? 'highlighter' : 'pen',
      color: settings.color,
      width: settings.tool === 'highlighter' ? settings.width * 4 : settings.width,
      points: [pt],
      updatedAt: Date.now(),
      device: deviceId(),
    };
  };

  const onMove = (e: React.PointerEvent) => {
    if (hold.current && Math.hypot(e.clientX - hold.current.x, e.clientY - hold.current.y) > 6) cancelHold();
    const pan = touchPan.current;
    if (pan && pan.id === e.pointerId) {
      scroller.current?.scrollBy(pan.x - e.clientX, pan.y - e.clientY);
      touchPan.current = { id: e.pointerId, x: e.clientX, y: e.clientY };
      return;
    }
    const s = live.current;
    if (!s) return;
    const events = e.nativeEvent.getCoalescedEvents?.() ?? [e.nativeEvent];
    if (settings.tool === 'eraser') {
      for (const ev of events) eraseAt(toPt(ev));
      return;
    }
    for (const ev of events.length ? events : [e.nativeEvent]) {
      const pt = toPt(ev);
      const last = s.points[s.points.length - 1];
      if (Math.hypot(pt[0] - last[0], pt[1] - last[1]) > 0.0008) s.points.push(pt);
    }
    redraw(s);
  };

  const onUp = (e: React.PointerEvent) => {
    const wasHolding = !!hold.current;
    cancelHold();
    if (!wasHolding && e.pointerType === 'pen' && !live.current && settings.tool !== 'note' && settings.tool !== 'eraser' && drawing) {
      // Hold fired: palette is open, nothing to commit.
      return;
    }
    if (touchPan.current?.id === e.pointerId) {
      touchPan.current = null;
      return;
    }
    if (settings.tool === 'note' && drawing && !(e.pointerType === 'touch' && settings.penOnly)) {
      const pt = toPt(e);
      const text = window.prompt('Note text');
      if (text && text.trim()) {
        const note: Note = { kind: 'note', id: newId(), page: pageNum, x: pt[0], y: pt[1], text, updatedAt: Date.now(), device: deviceId() };
        onUndoStack([{ ...note, deleted: true }]);
        apply([note]);
      }
      return;
    }
    const s = live.current;
    live.current = null;
    if (!s || !s.id) return;
    s.points = s.points.map(([x, y, p]) => [Math.round(x * 1e4) / 1e4, Math.round(y * 1e4) / 1e4, p]);
    if (s.tool === 'highlighter' && settings.snapText !== false && textRuns.current) {
      const rects = snapToText(textRuns.current, s.points);
      if (rects) {
        const h: Highlight = { kind: 'highlight', id: s.id, page: pageNum, color: s.color, rects, updatedAt: Date.now(), device: deviceId() };
        onUndoStack([{ ...h, deleted: true }]);
        apply([h]);
        redraw();
        return;
      }
    }
    onUndoStack([{ ...s, deleted: true }]);
    apply([{ ...s, updatedAt: Date.now() }]);
  };

  const editNote = (n: Note) => {
    const text = window.prompt('Edit note (clear the text to delete it)', n.text);
    if (text === null) return;
    onUndoStack([n]);
    apply([{ ...n, text, deleted: !text.trim(), updatedAt: Date.now(), device: deviceId() }]);
  };

  return (
    <div className="page" ref={wrapRef} style={{ width: cssWidth, height: cssHeight }}>
      <canvas ref={pdfCanvas} className="pdf-layer" style={{ width: cssWidth, height: cssHeight }} />
      <canvas
        ref={inkCanvas}
        className="ink-layer"
        style={{ width: cssWidth, height: cssHeight, touchAction: drawing ? 'none' : 'auto', cursor: drawing ? 'crosshair' : 'default' }}
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onPointerCancel={(e) => {
          cancelHold();
          onUp(e);
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          onPalette(e.clientX, e.clientY);
        }}
      />
      {items
        .filter((i): i is Note => i.kind === 'note')
        .map((n) => (
          <button
            key={n.id}
            className="note"
            style={{ left: n.x * cssWidth, top: n.y * cssHeight }}
            onClick={() => editNote(n)}
            title={n.text}
          >
            {n.text}
          </button>
        ))}
      <div className="page-num">{pageNum}</div>
    </div>
  );
}
