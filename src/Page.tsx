import { memo, useEffect, useRef, useState } from 'react';
import type { PDFDocumentProxy, RenderTask } from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { AnnotationDoc, Highlight, Item, Note, Pt, Shape, Stroke } from './annotations';
import { deviceColor, deviceId, deviceName, hitTest, itemPoints, moveItem, newId, pointInPolygon } from './annotations';
import { arrowHead } from './exportPdf';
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
  /** Search matches on this page, as [x, y, w, h] page fractions. */
  hits?: [number, number, number, number][];
  activeHit?: number;
}

function PageImpl(props: PageProps) {
  const { pdf, pageNum, cssWidth, aspect, items, getDoc, apply, settings, interactive, scroller, onUndoStack, onPalette, onSelect, hits, activeHit } = props;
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
  const liveShape = useRef<Shape | null>(null);
  const lasso = useRef<[number, number][] | null>(null);
  const hold = useRef<{ timer: number; x: number; y: number } | null>(null);
  const holdFired = useRef(false);
  const liveShapeEl = useRef<SVGPathElement>(null);
  const lassoEl = useRef<SVGPolygonElement>(null);
  const [selection, setSelection] = useState<string[]>([]);
  const [drag, setDrag] = useState<{ dx: number; dy: number } | null>(null);
  const dragStart = useRef<[number, number] | null>(null);

  // Drop the selection when the tool changes or the selected items disappear.
  useEffect(() => {
    if (settings.tool !== 'lasso') setSelection([]);
  }, [settings.tool]);

  const showLive = (st: Stroke | null) => {
    const path = livePath.current;
    const poly = livePoly.current;
    if (!path || !poly) return;
    path.setAttribute('d', st && st.tool === 'pen' ? penOutline(st, aspect) : '');
    poly.setAttribute('points', st && st.tool === 'highlighter' ? polyline(st, aspect) : '');
    if (st) {
      path.setAttribute('fill', st.color);
      poly.setAttribute('stroke', st.color);
      poly.setAttribute('stroke-width', String(st.width * UNITS));
    }
  };
  const showShape = (sh: Shape | null) => {
    const el = liveShapeEl.current;
    if (!el) return;
    el.setAttribute('d', sh ? shapePath(sh, aspect) : '');
    if (sh) {
      el.setAttribute('stroke', sh.color);
      el.setAttribute('stroke-width', String(sh.width * UNITS));
    }
  };
  const showLasso = (pts: [number, number][] | null) => {
    lassoEl.current?.setAttribute('points', pts ? pts.map(([x, y]) => `${x * UNITS},${y * UNITS * aspect}`).join(' ') : '');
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
        liveShape.current = null;
        lasso.current = null;
        showLive(null);
        showShape(null);
        showLasso(null);
        onPalette(clientX, clientY);
      }, HOLD_MS),
    };
  };

  const toPt = (e: PointerEvent | React.PointerEvent): Pt => {
    const rc = svgRef.current!.getBoundingClientRect();
    // Pressure only changes width when the user turned it on; otherwise every line is the chosen size.
    const p = settings.pressure && e.pointerType === 'pen' ? e.pressure || 0.5 : 0.5;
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

  // Selection bounds (page fractions).
  const selected = selection.map((id) => items.find((i) => i.id === id)).filter((i): i is Item => !!i);
  const bounds = (() => {
    if (!selected.length) return null;
    const pts = selected.flatMap(itemPoints);
    if (!pts.length) return null;
    const pad = 0.01;
    const xs = pts.map((p) => p[0]);
    const ys = pts.map((p) => p[1]);
    return { l: Math.min(...xs) - pad, t: Math.min(...ys) - pad / aspect, r: Math.max(...xs) + pad, b: Math.max(...ys) + pad / aspect };
  })();

  const deleteSelection = () => {
    if (!selected.length) return;
    onUndoStack(selected);
    const now = Date.now();
    apply(selected.map((it) => ({ ...it, deleted: true, updatedAt: now, device: deviceId() }) as Item));
    setSelection([]);
  };

  useEffect(() => {
    if (!selection.length) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.key === 'Delete' || e.key === 'Backspace') && (e.target as HTMLElement)?.tagName !== 'INPUT') {
        e.preventDefault();
        deleteSelection();
      } else if (e.key === 'Escape') setSelection([]);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const onDown = (e: React.PointerEvent) => {
    if (!interactive) return;
    startHold(e);
    if (!drawing) return;
    // Pencil-only: fingers are left to the browser's native (momentum) scrolling.
    if (e.pointerType === 'touch' && penOnly) return;
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    e.preventDefault();
    try {
      (e.currentTarget as Element).setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    const pt = toPt(e);
    const tool = settings.tool;
    if (tool === 'eraser') return eraseAt(pt);
    if (tool === 'note') return;
    if (tool === 'lasso') {
      if (bounds && pt[0] >= bounds.l && pt[0] <= bounds.r && pt[1] >= bounds.t && pt[1] <= bounds.b) {
        dragStart.current = [pt[0], pt[1]];
        setDrag({ dx: 0, dy: 0 });
        return;
      }
      setSelection([]);
      lasso.current = [[pt[0], pt[1]]];
      showLasso(lasso.current);
      return;
    }
    if (tool === 'shape') {
      liveShape.current = {
        kind: 'shape',
        id: newId(),
        page: pageNum,
        shape: settings.shape ?? 'arrow',
        x1: pt[0],
        y1: pt[1],
        x2: pt[0],
        y2: pt[1],
        color: settings.color,
        width: settings.width,
        updatedAt: Date.now(),
        device: deviceId(),
        by: deviceName(),
      };
      return;
    }
    live.current = {
      kind: 'stroke',
      id: newId(),
      page: pageNum,
      tool: tool === 'highlighter' ? 'highlighter' : 'pen',
      color: settings.color,
      width: tool === 'highlighter' ? settings.width * 4 : settings.width,
      points: [pt],
      updatedAt: Date.now(),
      device: deviceId(),
      by: deviceName(),
    };
    showLive(live.current);
  };

  const onMove = (e: React.PointerEvent) => {
    if (hold.current && Math.hypot(e.clientX - hold.current.x, e.clientY - hold.current.y) > 6) cancelHold();
    if (!drawing || e.buttons === 0 || holdFired.current) return;
    if (e.pointerType === 'touch' && penOnly) return;
    const events = e.nativeEvent.getCoalescedEvents?.() ?? [];
    const evs = events.length ? events : [e.nativeEvent];
    const tool = settings.tool;
    if (tool === 'eraser') {
      for (const ev of evs) eraseAt(toPt(ev));
      return;
    }
    const pt = toPt(e);
    if (tool === 'lasso') {
      if (dragStart.current) {
        setDrag({ dx: pt[0] - dragStart.current[0], dy: pt[1] - dragStart.current[1] });
      } else if (lasso.current) {
        lasso.current.push([pt[0], pt[1]]);
        showLasso(lasso.current);
      }
      return;
    }
    if (tool === 'shape' && liveShape.current) {
      let [x2, y2] = [pt[0], pt[1]];
      const sh = liveShape.current;
      if (e.shiftKey) {
        // Shift: straight lines snap to 45°, boxes become squares/circles.
        const dx = x2 - sh.x1;
        const dy = (y2 - sh.y1) * aspect;
        if (sh.shape === 'line' || sh.shape === 'arrow') {
          const a = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
          const len = Math.hypot(dx, dy);
          x2 = sh.x1 + Math.cos(a) * len;
          y2 = sh.y1 + (Math.sin(a) * len) / aspect;
        } else {
          const m = Math.max(Math.abs(dx), Math.abs(dy));
          x2 = sh.x1 + Math.sign(dx || 1) * m;
          y2 = sh.y1 + (Math.sign(dy || 1) * m) / aspect;
        }
      }
      sh.x2 = x2;
      sh.y2 = y2;
      showShape(sh);
      return;
    }
    const st = live.current;
    if (!st) return;
    for (const ev of evs) {
      const p = toPt(ev);
      const last = st.points[st.points.length - 1];
      if (Math.hypot(p[0] - last[0], p[1] - last[1]) > 0.0008) st.points.push(p);
    }
    showLive(st);
  };

  const onUp = (e: React.PointerEvent) => {
    cancelHold();
    if (e.pointerType === 'touch' && penOnly) return;
    if (holdFired.current) return;
    const tool = settings.tool;
    if (tool === 'note' && drawing) {
      const pt = toPt(e);
      const text = window.prompt('Note');
      if (text && text.trim()) {
        const note: Note = { kind: 'note', id: newId(), page: pageNum, x: pt[0], y: pt[1], text, updatedAt: Date.now(), device: deviceId(), by: deviceName() };
        onUndoStack([{ ...note, deleted: true }]);
        apply([note]);
      }
      return;
    }
    if (tool === 'lasso') {
      if (dragStart.current && drag) {
        dragStart.current = null;
        setDrag(null);
        if (Math.abs(drag.dx) + Math.abs(drag.dy) > 0.001) {
          onUndoStack(selected);
          const now = Date.now();
          apply(selected.map((it) => ({ ...moveItem(it, drag.dx, drag.dy), updatedAt: now, device: deviceId() })));
        }
        return;
      }
      const poly = lasso.current;
      lasso.current = null;
      showLasso(null);
      if (!poly || poly.length < 3) return;
      const ids = items
        .filter((it) => it.kind !== 'bookmark')
        .filter((it) => {
          const pts = itemPoints(it);
          const inside = pts.filter(([x, y]) => pointInPolygon(x, y, poly)).length;
          return inside > 0 && inside >= pts.length * 0.5;
        })
        .map((it) => it.id);
      setSelection(ids);
      return;
    }
    if (tool === 'shape') {
      const sh = liveShape.current;
      liveShape.current = null;
      showShape(null);
      if (!sh || Math.hypot(sh.x2 - sh.x1, (sh.y2 - sh.y1) * aspect) < 0.005) return;
      const r4 = (v: number) => Math.round(v * 1e4) / 1e4;
      const done: Shape = { ...sh, x1: r4(sh.x1), y1: r4(sh.y1), x2: r4(sh.x2), y2: r4(sh.y2), updatedAt: Date.now() };
      onUndoStack([{ ...done, deleted: true }]);
      apply([done]);
      return;
    }
    const st = live.current;
    live.current = null;
    showLive(null);
    if (!st) return;
    st.points = st.points.map(([x, y, p]) => [Math.round(x * 1e4) / 1e4, Math.round(y * 1e4) / 1e4, p]);
    if (st.tool === 'highlighter' && settings.snapText !== false && textRuns.current) {
      const rects = snapToText(textRuns.current, st.points);
      if (rects) {
        const h: Highlight = { kind: 'highlight', id: st.id, page: pageNum, color: st.color, rects, updatedAt: Date.now(), device: deviceId(), by: deviceName() };
        onUndoStack([{ ...h, deleted: true }]);
        apply([h]);
        return;
      }
    }
    onUndoStack([{ ...st, deleted: true }]);
    apply([{ ...st, updatedAt: Date.now() }]);
  };

  const editNote = (n: Note) => {
    const text = window.prompt('Edit note (clear the text to delete it)', n.text);
    if (text === null) return;
    onUndoStack([n]);
    apply([{ ...n, text, deleted: !text.trim(), updatedAt: Date.now(), device: deviceId() }]);
  };

  // While dragging a selection, draw the selected items at their new position.
  const selSet = new Set(selection);
  const view = drag ? items.map((it) => (selSet.has(it.id) ? moveItem(it, drag.dx, drag.dy) : it)) : items;

  const marks = view.filter((i) => i.kind === 'highlight' || (i.kind === 'stroke' && i.tool === 'highlighter'));
  const pens = view.filter((i): i is Stroke => i.kind === 'stroke' && i.tool === 'pen');
  const shapes = view.filter((i): i is Shape => i.kind === 'shape');
  const notes = view.filter((i): i is Note => i.kind === 'note');
  const bookmarked = items.some((i) => i.kind === 'bookmark');
  const dx = drag?.dx ?? 0;
  const dy = drag?.dy ?? 0;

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
        {marks.map((m) => (
          <Mark key={m.id} item={m} aspect={aspect} />
        ))}
        <polyline ref={livePoly} fill="none" strokeOpacity={0.35} strokeLinejoin="round" />
      </svg>
      {hits?.map(([x, y, w, h], i) => (
        <div
          key={i}
          className={'search-hit' + (i === activeHit ? ' active' : '')}
          style={{ left: x * cssWidth, top: y * cssHeight, width: w * cssWidth, height: h * cssHeight }}
        />
      ))}
      <svg
        ref={svgRef}
        className="ink-layer"
        viewBox={`0 0 ${UNITS} ${H}`}
        preserveAspectRatio="none"
        style={{
          touchAction: drawing ? (penOnly ? 'pan-x pan-y' : 'none') : 'auto',
          cursor: !drawing ? 'default' : settings.tool === 'lasso' ? (drag ? 'grabbing' : 'default') : 'crosshair',
          pointerEvents: interactive ? 'auto' : 'none',
        }}
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onPointerCancel={() => {
          cancelHold();
          live.current = null;
          liveShape.current = null;
          lasso.current = null;
          dragStart.current = null;
          setDrag(null);
          showLive(null);
          showShape(null);
          showLasso(null);
        }}
        onContextMenu={(e) => {
          if (!interactive) return;
          e.preventDefault();
          onPalette(e.clientX, e.clientY);
        }}
      >
        {pens.map((st) => (
          <Pen key={st.id} s={st} aspect={aspect} />
        ))}
        {shapes.map((sh) => (
          <ShapeEl key={sh.id} s={sh} aspect={aspect} />
        ))}
        <path ref={livePath} />
        <path ref={liveShapeEl} fill="none" strokeLinecap="round" strokeLinejoin="round" />
        <polygon ref={lassoEl} className="lasso" />
        {bounds && (
          <rect
            className="selection-box"
            x={(bounds.l + dx) * UNITS}
            y={(bounds.t + dy) * H}
            width={(bounds.r - bounds.l) * UNITS}
            height={(bounds.b - bounds.t) * H}
          />
        )}
      </svg>
      {bounds && !drag && (
        <div className="selection-bar" style={{ left: bounds.l * cssWidth, top: bounds.t * cssHeight }}>
          <span>{selected.length} selected · drag to move</span>
          <button onClick={deleteSelection}>Delete</button>
        </div>
      )}
      {interactive &&
        notes.map((n) => (
          <button key={n.id} className="note" style={{ left: n.x * cssWidth, top: n.y * cssHeight }} onClick={() => editNote(n)} title={n.by ? `${n.text}\n— ${n.by}` : n.text}>
            {n.by && <span className="note-by" style={{ background: deviceColor(n.by) }} />}
            {n.text}
          </button>
        ))}
      {!interactive && notes.length > 0 && <div className="note-badge">{notes.length}</div>}
      {bookmarked && <div className="ribbon" title="Bookmarked" />}
      {interactive &&
        settings.showSources &&
        view.map((it) => {
          if (!it.by || it.kind === 'bookmark') return null;
          const [x, y] = itemPoints(it)[0] ?? [0, 0];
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

export function shapePath(s: Shape, aspect: number): string {
  const [x1, y1, x2, y2] = [s.x1 * UNITS, s.y1 * UNITS * aspect, s.x2 * UNITS, s.y2 * UNITS * aspect];
  switch (s.shape) {
    case 'line':
      return `M${x1},${y1}L${x2},${y2}`;
    case 'arrow': {
      const len = Math.max(10, s.width * UNITS * 4);
      const [[ax, ay], [bx, by]] = arrowHead(x1, y1, x2, y2, len);
      return `M${x1},${y1}L${x2},${y2}M${ax},${ay}L${x2},${y2}L${bx},${by}`;
    }
    case 'rect':
      return `M${x1},${y1}H${x2}V${y2}H${x1}Z`;
    default: {
      const rx = Math.abs(x2 - x1) / 2;
      const ry = Math.abs(y2 - y1) / 2;
      const cx = (x1 + x2) / 2;
      const cy = (y1 + y2) / 2;
      return `M${cx - rx},${cy}a${rx},${ry} 0 1,0 ${2 * rx},0a${rx},${ry} 0 1,0 ${-2 * rx},0Z`;
    }
  }
}

const Pen = memo(function Pen({ s, aspect }: { s: Stroke; aspect: number }) {
  return (
    <path d={penOutline(s, aspect)} fill={s.color}>
      {s.by && <title>{'Pen · ' + s.by}</title>}
    </path>
  );
});

const ShapeEl = memo(function ShapeEl({ s, aspect }: { s: Shape; aspect: number }) {
  return (
    <path d={shapePath(s, aspect)} fill="none" stroke={s.color} strokeWidth={s.width * UNITS} strokeLinecap="round" strokeLinejoin="round">
      {s.by && <title>{'Shape · ' + s.by}</title>}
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
    return <polyline points={polyline(item, aspect)} fill="none" stroke={item.color} strokeOpacity={0.35} strokeWidth={item.width * UNITS} strokeLinejoin="round" />;
  }
  return null;
});

const Page = memo(PageImpl);
export default Page;
