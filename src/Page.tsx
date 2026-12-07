import { memo, useEffect, useRef, useState } from 'react';
import type { PDFDocumentProxy, RenderTask } from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { AnnotationDoc, Highlight, Item, Note, Pt, Stroke } from './annotations';
import { deviceColor, deviceId, deviceName, hitTest, newId } from './annotations';
import { UNITS, penOutline, polyline } from './ink';
import type { TextRun } from './textSnap';
import { loadTextRuns, snapToText } from './textSnap';
import type { PenSettings } from './Viewer';

/** Max pixels for the whole-page bitmap (~16 MB). Detail above that is rendered for the visible area only. */
const BASE_MAX_PX = 4_000_000;
/** Max pixels for the visible-area detail bitmap. */
const DETAIL_MAX_PX = 9_000_000;
const HOLD_MS = 500;

export interface PageProps {
  pdf: PDFDocumentProxy;
  pageNum: number;
  cssWidth: number;
  aspect: number;
  items: Item[];
  getDoc: () => AnnotationDoc;
  apply: (items: Item[]) => void;
  settings: PenSettings;
  interactive: boolean;
  scroller: React.RefObject<HTMLDivElement | null>;
  onUndoStack: (push: Item[]) => void;
  onPalette: (x: number, y: number) => void;
  onSelect?: (page: number) => void;
}

function PageImpl(props: PageProps) {
  const { pdf, pageNum, cssWidth, aspect, items, getDoc, apply, settings, interactive, scroller, onUndoStack, onPalette, onSelect } = props;
  const wrapRef = useRef<HTMLDivElement>(null);
  const baseHolder = useRef<HTMLDivElement>(null);
  const detailHolder = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const livePath = useRef<SVGPathElement>(null);
  const livePoly = useRef<SVGPolylineElement>(null);
  const [visible, setVisible] = useState(false);
  const cssHeight = cssWidth * aspect;
  const dpr = window.devicePixelRatio || 1;
  const H = UNITS * aspect;

  // Only pages near the viewport get bitmaps.
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const io = new IntersectionObserver(([e]) => setVisible(e.isIntersecting), { root: scroller.current, rootMargin: '400px' });
    io.observe(el);
    return () => io.disconnect();
  }, [scroller]);

  // Whole-page bitmap. Rendered off-screen, then swapped in, so zooming never flashes blank.
  // While zooming, the old bitmap is simply stretched by CSS until the new one is ready.
  const baseScaleRef = useRef(0);
  useEffect(() => {
    const holder = baseHolder.current;
    if (!holder) return;
    if (!visible) {
      for (const c of holder.querySelectorAll('canvas')) c.width = c.height = 0;
      holder.replaceChildren();
      baseScaleRef.current = 0;
      pdf.getPage(pageNum).then((p) => p.cleanup(), () => {});
      return;
    }
    let task: RenderTask | null = null;
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      const page = await pdf.getPage(pageNum);
      if (cancelled) return;
      const vp1 = page.getViewport({ scale: 1 });
      let scale = (cssWidth / vp1.width) * dpr;
      scale = Math.min(scale, Math.sqrt(BASE_MAX_PX / (vp1.width * vp1.height)));
      if (Math.abs(scale - baseScaleRef.current) / scale < 0.02) return;
      const vp = page.getViewport({ scale });
      const c = document.createElement('canvas');
      c.width = Math.floor(vp.width);
      c.height = Math.floor(vp.height);
      task = page.render({ canvas: c, viewport: vp });
      try {
        await task.promise;
      } catch {
        c.width = c.height = 0;
        return;
      }
      if (cancelled) {
        c.width = c.height = 0;
        return;
      }
      for (const old of holder.querySelectorAll('canvas')) old.width = old.height = 0;
      holder.replaceChildren(c);
      baseScaleRef.current = scale;
    }, baseScaleRef.current ? 160 : 0);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      task?.cancel();
    };
  }, [visible, pdf, pageNum, cssWidth, dpr]);

  // Sharp detail for the visible part of the page when zoomed past the whole-page bitmap's resolution.
  useEffect(() => {
    const holder = detailHolder.current;
    const sc = scroller.current;
    const clear = () => {
      if (!holder) return;
      for (const c of holder.querySelectorAll('canvas')) c.width = c.height = 0;
      holder.replaceChildren();
    };
    clear();
    if (!visible || !holder || !sc) return;
    let task: RenderTask | null = null;
    let timer = 0;
    let gen = 0;
    const renderDetail = async () => {
      const my = ++gen;
      task?.cancel();
      const page = await pdf.getPage(pageNum);
      const vp1 = page.getViewport({ scale: 1 });
      const want = (cssWidth / vp1.width) * dpr;
      const baseMax = Math.sqrt(BASE_MAX_PX / (vp1.width * vp1.height));
      if (want <= baseMax * 1.02) return clear();
      const pr = wrapRef.current!.getBoundingClientRect();
      const sr = sc.getBoundingClientRect();
      const pad = 150;
      const x0 = Math.max(0, sr.left - pr.left - pad);
      const y0 = Math.max(0, sr.top - pr.top - pad);
      const x1 = Math.min(cssWidth, sr.right - pr.left + pad);
      const y1 = Math.min(cssHeight, sr.bottom - pr.top + pad);
      if (x1 <= x0 || y1 <= y0) return clear();
      let s = dpr;
      if ((x1 - x0) * (y1 - y0) * s * s > DETAIL_MAX_PX) s = Math.sqrt(DETAIL_MAX_PX / ((x1 - x0) * (y1 - y0)));
      const scale = (cssWidth / vp1.width) * s;
      const vp = page.getViewport({ scale });
      const c = document.createElement('canvas');
      c.width = Math.ceil((x1 - x0) * s);
      c.height = Math.ceil((y1 - y0) * s);
      Object.assign(c.style, { left: `${x0}px`, top: `${y0}px`, width: `${x1 - x0}px`, height: `${y1 - y0}px` });
      task = page.render({ canvas: c, viewport: vp, transform: [1, 0, 0, 1, -x0 * s, -y0 * s] });
      try {
        await task.promise;
      } catch {
        c.width = c.height = 0;
        return;
      }
      if (my !== gen) {
        c.width = c.height = 0;
        return;
      }
      clear();
      holder.appendChild(c);
    };
    const schedule = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => void renderDetail(), 180);
    };
    schedule();
    sc.addEventListener('scroll', schedule, { passive: true });
    return () => {
      gen++;
      window.clearTimeout(timer);
      task?.cancel();
      sc.removeEventListener('scroll', schedule);
    };
  }, [visible, pdf, pageNum, cssWidth, cssHeight, dpr, scroller]);

  // Text positions for snapping highlights.
  const textRuns = useRef<TextRun[] | null>(null);
  useEffect(() => {
    if (!visible || textRuns.current || !interactive) return;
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
  }, [visible, pdf, pageNum, interactive]);

  // --- Input ---
  const live = useRef<Stroke | null>(null);
  const hold = useRef<{ timer: number; x: number; y: number } | null>(null);
  const holdFired = useRef(false);

  const showLive = (s: Stroke | null) => {
    const path = livePath.current;
    const poly = livePoly.current;
    if (!path || !poly) return;
    path.setAttribute('d', s && s.tool === 'pen' ? penOutline(s, aspect) : '');
    poly.setAttribute('points', s && s.tool === 'highlighter' ? polyline(s, aspect) : '');
    if (s) {
      path.setAttribute('fill', s.color);
      poly.setAttribute('stroke', s.color);
      poly.setAttribute('stroke-width', String(s.width * UNITS));
    }
  };

  const cancelHold = () => {
    if (hold.current) window.clearTimeout(hold.current.timer);
    hold.current = null;
  };

  const startHold = (e: React.PointerEvent) => {
    cancelHold();
    holdFired.current = false;
    if (e.pointerType !== 'pen') return;
    const { clientX, clientY } = e;
    hold.current = {
      x: clientX,
      y: clientY,
      timer: window.setTimeout(() => {
        hold.current = null;
        holdFired.current = true;
        live.current = null;
        showLive(null);
        onPalette(clientX, clientY);
      }, HOLD_MS),
    };
  };

  const toPt = (e: PointerEvent | React.PointerEvent): Pt => {
    const rc = svgRef.current!.getBoundingClientRect();
    const p = e.pointerType === 'pen' ? e.pressure || 0.5 : 0.5;
    return [(e.clientX - rc.left) / rc.width, (e.clientY - rc.top) / rc.height, Math.round(p * 100) / 100];
  };

  const eraseAt = (pt: Pt) => {
    const doc = getDoc();
    const ids = hitTest(doc, pageNum, pt[0], pt[1], 0.012, aspect);
    if (!ids.length) return;
    const now = Date.now();
    onUndoStack(ids.map((id) => doc.items[id]));
    apply(ids.map((id) => ({ ...doc.items[id], deleted: true, updatedAt: now, device: deviceId() }) as Item));
  };

  const drawing = interactive && settings.tool !== 'hand';
  const penOnly = !!settings.penOnly;

  useEffect(() => {
    const el = svgRef.current;
    if (!el || !drawing || !penOnly) return;
    const stop = (e: TouchEvent) => {
      for (const t of Array.from(e.touches)) {
        if ((t as Touch & { touchType?: string }).touchType === 'stylus') {
          e.preventDefault();
          return;
        }
      }
    };
    el.addEventListener('touchstart', stop, { passive: false });
    el.addEventListener('touchmove', stop, { passive: false });
    return () => {
      el.removeEventListener('touchstart', stop);
      el.removeEventListener('touchmove', stop);
    };
  }, [drawing, penOnly]);

  const onDown = (e: React.PointerEvent) => {
    if (!interactive) return;
    startHold(e);
    if (!drawing) return;
    // Pencil-only: fingers are left to the browser's native (momentum) scrolling.
    if (e.pointerType === 'touch' && settings.penOnly) return;
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    e.preventDefault();
    try {
      (e.currentTarget as Element).setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    const pt = toPt(e);
    if (settings.tool === 'eraser') {
      eraseAt(pt);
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
      by: deviceName(),
    };
    showLive(live.current);
  };

  const onMove = (e: React.PointerEvent) => {
    if (hold.current && Math.hypot(e.clientX - hold.current.x, e.clientY - hold.current.y) > 6) cancelHold();
    if (!drawing || e.buttons === 0) return;
    const events = e.nativeEvent.getCoalescedEvents?.() ?? [];
    const evs = events.length ? events : [e.nativeEvent];
    if (settings.tool === 'eraser') {
      if (!holdFired.current) for (const ev of evs) eraseAt(toPt(ev));
      return;
    }
    const s = live.current;
    if (!s) return;
    for (const ev of evs) {
      const pt = toPt(ev);
      const last = s.points[s.points.length - 1];
      if (Math.hypot(pt[0] - last[0], pt[1] - last[1]) > 0.0008) s.points.push(pt);
    }
    showLive(s);
  };

  const onUp = (e: React.PointerEvent) => {
    cancelHold();
    if (e.pointerType === 'touch' && settings.penOnly) return;
    if (holdFired.current) return;
    if (settings.tool === 'note' && drawing && !(e.pointerType === 'touch' && settings.penOnly)) {
      const pt = toPt(e);
      const text = window.prompt('Note');
      if (text && text.trim()) {
        const note: Note = { kind: 'note', id: newId(), page: pageNum, x: pt[0], y: pt[1], text, updatedAt: Date.now(), device: deviceId(), by: deviceName() };
        onUndoStack([{ ...note, deleted: true }]);
        apply([note]);
      }
      return;
    }
    const s = live.current;
    live.current = null;
    showLive(null);
    if (!s) return;
    s.points = s.points.map(([x, y, p]) => [Math.round(x * 1e4) / 1e4, Math.round(y * 1e4) / 1e4, p]);
    if (s.tool === 'highlighter' && settings.snapText !== false && textRuns.current) {
      const rects = snapToText(textRuns.current, s.points);
      if (rects) {
        const h: Highlight = { kind: 'highlight', id: s.id, page: pageNum, color: s.color, rects, updatedAt: Date.now(), device: deviceId(), by: deviceName() };
        onUndoStack([{ ...h, deleted: true }]);
        apply([h]);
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

  const marks = items.filter((i) => i.kind === 'highlight' || (i.kind === 'stroke' && i.tool === 'highlighter'));
  const pens = items.filter((i): i is Stroke => i.kind === 'stroke' && i.tool === 'pen');
  const notes = items.filter((i): i is Note => i.kind === 'note');

  return (
    <div
      className={'page' + (onSelect ? ' selectable' : '')}
      ref={wrapRef}
      style={{ width: cssWidth, height: cssHeight }}
      onClick={onSelect ? () => onSelect(pageNum) : undefined}
      data-page={pageNum}
    >
      <div className="pdf-layer" ref={baseHolder} />
      <div className="detail-layer" ref={detailHolder} />
      <svg className="mark-layer" viewBox={`0 0 ${UNITS} ${H}`} preserveAspectRatio="none">
        {marks.map((m) => <Mark key={m.id} item={m} aspect={aspect} />)}
        <polyline ref={livePoly} fill="none" strokeOpacity={0.35} strokeLinejoin="round" />
      </svg>
      <svg
        ref={svgRef}
        className="ink-layer"
        viewBox={`0 0 ${UNITS} ${H}`}
        preserveAspectRatio="none"
        style={{ touchAction: drawing ? (penOnly ? 'pan-x pan-y' : 'none') : 'auto', cursor: drawing ? 'crosshair' : 'default', pointerEvents: interactive ? 'auto' : 'none' }}
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onPointerCancel={() => {
          cancelHold();
          live.current = null;
          showLive(null);
        }}
        onContextMenu={(e) => {
          if (!interactive) return;
          e.preventDefault();
          onPalette(e.clientX, e.clientY);
        }}
      >
        {pens.map((s) => <Pen key={s.id} s={s} aspect={aspect} />)}
        <path ref={livePath} />
      </svg>
      {interactive &&
        notes.map((n) => (
          <button key={n.id} className="note" style={{ left: n.x * cssWidth, top: n.y * cssHeight }} onClick={() => editNote(n)} title={n.by ? `${n.text}\n— ${n.by}` : n.text}>
            {n.by && <span className="note-by" style={{ background: deviceColor(n.by) }} />}
            {n.text}
          </button>
        ))}
      {!interactive && notes.length > 0 && <div className="note-badge">{notes.length}</div>}
      {interactive &&
        settings.showSources &&
        items.map((it) => {
          if (!it.by) return null;
          const [x, y] =
            it.kind === 'stroke' ? [it.points[0][0], it.points[0][1]] : it.kind === 'highlight' ? [it.rects[0][0], it.rects[0][1]] : [it.x, it.y];
          return (
            <span key={'src' + it.id} className="source-tag" style={{ left: x * cssWidth, top: y * cssHeight, background: deviceColor(it.by) }}>
              {it.by}
            </span>
          );
        })}
      <div className="page-num">{pageNum}</div>
    </div>
  );
}

const Pen = memo(function Pen({ s, aspect }: { s: Stroke; aspect: number }) {
  return (
    <path d={penOutline(s, aspect)} fill={s.color}>
      {s.by && <title>{'Pen · ' + s.by}</title>}
    </path>
  );
});

const Mark = memo(function Mark({ item, aspect }: { item: Item; aspect: number }) {
  if (item.kind === 'highlight') {
    return (
      <g fill={item.color} fillOpacity={0.4}>
        {item.by && <title>{'Highlight · ' + item.by}</title>}
        {item.rects.map(([x, y, w, h], i) => (
          <rect key={i} x={x * UNITS} y={y * UNITS * aspect} width={w * UNITS} height={h * UNITS * aspect} />
        ))}
      </g>
    );
  }
  if (item.kind === 'stroke') {
    return (
      <polyline
        points={polyline(item, aspect)}
        fill="none"
        stroke={item.color}
        strokeOpacity={0.35}
        strokeWidth={item.width * UNITS}
        strokeLinejoin="round"
      />
    );
  }
  return null;
});

const Page = memo(PageImpl);
export default Page;
