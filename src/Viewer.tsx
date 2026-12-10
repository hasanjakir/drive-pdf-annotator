import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
// Legacy build: works on older Safari / iPadOS versions too.
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';
import type { AnnotationDoc, Highlight, Item, ShapeKind, Tool } from './annotations';
import Page, { renderBase } from './Page';
import { CANCEL_INPUT, gesture } from './gesture';

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

export interface PenSettings {
  tool: Tool;
  color: string;
  width: number; // fraction of page width
  penOnly: boolean; // fingers scroll, only Apple Pencil / stylus draws
  snapText?: boolean; // highlighter snaps to text (default on)
  showSources?: boolean; // label each annotation with the device that made it
  pressure?: boolean; // Apple Pencil pressure changes line width (off = constant width)
  shape?: ShapeKind;
  colors?: Partial<Record<Tool, string>>; // last colour used with each tool
  eraserSize?: number; // eraser radius, fraction of page width
  eraserWhole?: boolean; // true: erase whole strokes; false (default): only the part rubbed over
}

export type ViewMode = 'single' | 'continuous' | 'two' | 'grid';

export const MIN_ZOOM = 0.25;
export const MAX_ZOOM = 8;
export const clampZoom = (z: number) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z));

interface Props {
  bytes: ArrayBuffer;
  doc: AnnotationDoc;
  apply: (items: Item[]) => void;
  settings: PenSettings;
  zoom: number;
  setZoom: (z: number) => void;
  mode: ViewMode;
  setMode: (m: ViewMode) => void;
  page: number;
  setPage: (p: number) => void;
  /** Bumped by the parent to scroll to `page`. */
  jump: number;
  onPageCount: (n: number) => void;
  onUndoStack: (push: Item[]) => void;
  onPalette: (x: number, y: number) => void;
  /** Page turn request from wheel/swipe in single-page mode (+1 / -1). */
  onTurn: (delta: number) => void;
  onPdf?: (pdf: pdfjs.PDFDocumentProxy | null) => void;
  hits?: Map<number, [number, number, number, number][]>;
  activeHit?: { page: number; index: number } | null;
  onNeedSignature?: () => void;
  onHighlight?: (h: Highlight, x: number, y: number) => void;
  onOpenComments?: (id: string) => void;
}

const EMPTY: Item[] = [];
const GAP = 16;

export default function Viewer(props: Props) {
  const { bytes, doc, apply, settings, zoom, setZoom, mode, setMode, page, setPage, jump, onPageCount, onUndoStack, onPalette, onTurn, onPdf, hits, activeHit, onNeedSignature, onHighlight, onOpenComments } = props;
  const scrollRef = useRef<HTMLDivElement>(null);
  const [pdf, setPdf] = useState<pdfjs.PDFDocumentProxy | null>(null);
  const [aspects, setAspects] = useState<number[]>([]);
  const [box, setBox] = useState({ w: 800, h: 600 });
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    let loaded: pdfjs.PDFDocumentProxy | null = null;
    // pdf.js takes ownership of the buffer it is given, so pass a copy.
    const task = pdfjs.getDocument({ data: new Uint8Array(bytes.slice(0)) });
    const timeout = window.setTimeout(() => !cancelled && !loaded && setError('Timed out opening the PDF.'), 30000);
    task.promise
      .then(async (p) => {
        loaded = p;
        const a: number[] = [];
        for (let i = 1; i <= p.numPages; i++) {
          const vp = (await p.getPage(i)).getViewport({ scale: 1 });
          a.push(vp.height / vp.width);
        }
        if (!cancelled) {
          setAspects(a);
          setPdf(p);
          onPageCount(p.numPages);
          onPdf?.(p);
        }
      })
      .catch((e) => !cancelled && setError(String(e)));
    return () => {
      cancelled = true;
      window.clearTimeout(timeout);
      void task.destroy();
    };
  }, [bytes, onPageCount, onPdf]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setBox({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Annotations grouped by page; arrays are reused when a page's items didn't change,
  // so only pages that were edited re-render.
  const cache = useRef(new Map<number, Item[]>());
  const byPage = useMemo(() => {
    const groups = new Map<number, Item[]>();
    for (const it of Object.values(doc.items)) {
      if (it.deleted) continue;
      const g = groups.get(it.page);
      if (g) g.push(it);
      else groups.set(it.page, [it]);
    }
    const out = new Map<number, Item[]>();
    for (const [p, items] of groups) {
      const prev = cache.current.get(p);
      out.set(p, prev && prev.length === items.length && prev.every((x, i) => x === items[i]) ? prev : items);
    }
    cache.current = out;
    return out;
  }, [doc]);

  const docRef = useRef(doc);
  docRef.current = doc;
  const getDoc = useCallback(() => docRef.current, []);

  // Width of a page at 100% zoom for the current mode.
  const pageAspect = aspects[page - 1] ?? 1.414;
  const fitWidth = useMemo(() => {
    const w = box.w - 2 * GAP;
    const h = box.h - 2 * GAP;
    switch (mode) {
      case 'single':
        return Math.max(100, Math.min(w, h / pageAspect));
      case 'two':
        return Math.max(100, Math.min((w - GAP) / 2, 1100));
      case 'grid':
        return 180;
      default:
        return Math.max(100, Math.min(w, 1100));
    }
  }, [box, mode, pageAspect]);
  const cssWidth = Math.round(fitWidth * zoom);

  // --- Zoom with anchor: keep the point under the cursor/fingers in place ---
  const anchor = useRef<{ x: number; y: number } | null>(null);
  const clearTransform = useRef(false);
  // Exact anchor for wheel/pinch zoom: a point on a page (as fractions of that page) that must
  // end up at screen point (ax, ay). Page-based, so gaps and centring between pages can't drift it.
  const pin = useRef<{ page: string; fx: number; fy: number; ax: number; ay: number } | null>(null);
  const prevWidth = useRef(cssWidth);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const old = prevWidth.current;
    prevWidth.current = cssWidth;
    if (clearTransform.current && el?.firstElementChild) {
      clearTransform.current = false;
      const c = el.firstElementChild as HTMLElement;
      c.style.transform = c.style.willChange = '';
    }
    const p = pin.current;
    pin.current = null;
    if (el && p) {
      const pg = el.querySelector<HTMLElement>(`[data-page="${p.page}"]`);
      if (pg) {
        const r = pg.getBoundingClientRect();
        el.scrollLeft += r.left + p.fx * r.width - p.ax;
        el.scrollTop += r.top + p.fy * r.height - p.ay;
        return;
      }
    }
    if (!el || old === cssWidth) return;
    const r = el.getBoundingClientRect();
    const ax = anchor.current ? anchor.current.x - r.left : el.clientWidth / 2;
    const ay = anchor.current ? anchor.current.y - r.top : el.clientHeight / 2;
    const k = cssWidth / old;
    el.scrollLeft = (el.scrollLeft + ax) * k - ax;
    el.scrollTop = (el.scrollTop + ay) * k - ay;
  }, [cssWidth]);

  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    // Zoom preview: while the wheel turns or the fingers pinch, scale the already-rendered pages
    // with a GPU transform (no re-render, so it stays smooth), then commit the real zoom once.
    let active = false;
    let start = 1;
    let target = 1;
    let sx = 0;
    let sy = 0;
    let dx = 0;
    let dy = 0;
    let praf = 0;
    let idle = 0;
    const content = () => el.firstElementChild as HTMLElement | null;
    // Displayed zoom eases toward the target, so wheel notches glide instead of jumping.
    let shown = 1;
    let easing = false;
    const paint = () => {
      praf = 0;
      shown = easing ? shown + (target - shown) * 0.35 : target;
      if (Math.abs(target - shown) < target * 0.002) shown = target;
      const c = content();
      if (c) c.style.transform = `translate3d(${dx}px, ${dy}px, 0) scale(${shown / start})`;
      if (shown !== target) praf = requestAnimationFrame(paint);
      else if (pendingCommit) commit();
    };
    let pendingCommit = false;
    const begin = (x: number, y: number, ease: boolean) => {
      active = true;
      easing = ease;
      pendingCommit = false;
      start = target = shown = zoomRef.current;
      sx = x;
      sy = y;
      dx = dy = 0;
      const c = content();
      if (c) {
        const r = c.getBoundingClientRect();
        c.style.transformOrigin = `${x - r.left}px ${y - r.top}px`;
        c.style.willChange = 'transform';
      }
    };
    const update = (z: number) => {
      target = clampZoom(z);
      if (!praf) praf = requestAnimationFrame(paint);
    };
    const commit = () => {
      if (!active) return;
      // Let the glide finish first; commit when it reaches the target.
      if (shown !== target) {
        pendingCommit = true;
        if (!praf) praf = requestAnimationFrame(paint);
        return;
      }
      pendingCommit = false;
      active = false;
      window.clearTimeout(idle);
      cancelAnimationFrame(praf);
      praf = 0;
      const c = content();
      if (Math.abs(target - start) < 0.001) {
        if (c) c.style.transform = c.style.willChange = '';
        el.scrollLeft -= dx;
        el.scrollTop -= dy;
        return;
      }
      // Remember which point of which page is under the cursor/fingers as shown right now
      // (transform included), so the re-laid-out page lands exactly there.
      const ax = sx + dx;
      const ay = sy + dy;
      let best: HTMLElement | null = null;
      let bestD = Infinity;
      for (const pg of el.querySelectorAll<HTMLElement>('[data-page]')) {
        const r = pg.getBoundingClientRect();
        const d = Math.hypot(Math.max(r.left - ax, 0, ax - r.right), Math.max(r.top - ay, 0, ay - r.bottom));
        if (d < bestD) {
          bestD = d;
          best = pg;
        }
        if (d === 0) break;
      }
      if (best) {
        const r = best.getBoundingClientRect();
        pin.current = { page: best.dataset.page!, fx: (ax - r.left) / r.width, fy: (ay - r.top) / r.height, ax, ay };
      } else {
        el.scrollLeft -= dx;
        el.scrollTop -= dy;
        anchor.current = { x: ax, y: ay };
      }
      clearTransform.current = true;
      setZoom(target);
      // If the width did not change after rounding, still drop the transform.
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          if (!clearTransform.current) return;
          clearTransform.current = false;
          const c2 = content();
          if (c2) c2.style.transform = c2.style.willChange = '';
        }),
      );
    };

    // Ctrl + wheel (and trackpad pinch, which browsers report as ctrl + wheel).
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      // Moving the mouse far mid-zoom: finish this zoom and start a new one around the new point.
      if (active && !pendingCommit && Math.hypot(e.clientX - sx, e.clientY - sy) > 40) {
        shown = target;
        commit();
      }
      if (active && pendingCommit) pendingCommit = false; // wheel turned again before the commit
      if (!active) begin(e.clientX, e.clientY, true);
      const dyw = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
      update(target * Math.exp(-Math.max(-60, Math.min(60, dyw)) * 0.004));
      window.clearTimeout(idle);
      idle = window.setTimeout(commit, 220);
    };
    // iPad pinch, from raw touches: scale from the finger distance, pan with the fingers' midpoint.
    // (Safari's gesture events are only blocked, so the browser never zooms or scrolls on its own.)
    let d0 = 0;
    const fingers = (e: TouchEvent) =>
      Array.from(e.touches).filter((t) => (t as Touch & { touchType?: string }).touchType !== 'stylus');
    const onTouchStart = (e: TouchEvent) => {
      const f = fingers(e);
      if (f.length !== 2 || gesture.pinch) return;
      if (e.cancelable) e.preventDefault();
      gesture.pinch = true;
      window.dispatchEvent(new Event(CANCEL_INPUT));
      if (active) {
        shown = target;
        commit();
      }
      d0 = Math.hypot(f[0].clientX - f[1].clientX, f[0].clientY - f[1].clientY) || 1;
      begin((f[0].clientX + f[1].clientX) / 2, (f[0].clientY + f[1].clientY) / 2, false);
    };
    const onTouchMove = (e: TouchEvent) => {
      if (!gesture.pinch) return;
      if (e.cancelable) e.preventDefault();
      const f = fingers(e);
      if (f.length < 2 || !active) return;
      const d = Math.hypot(f[0].clientX - f[1].clientX, f[0].clientY - f[1].clientY);
      dx = (f[0].clientX + f[1].clientX) / 2 - sx;
      dy = (f[0].clientY + f[1].clientY) / 2 - sy;
      update(start * (d / d0));
    };
    const onTouchEnd = (e: TouchEvent) => {
      if (!gesture.pinch) return;
      if (fingers(e).length < 2 && active) {
        shown = target;
        commit();
      }
      if (e.touches.length === 0) gesture.pinch = false;
    };
    const block = (e: Event) => e.preventDefault();
    el.addEventListener('wheel', onWheel, { passive: false });
    el.addEventListener('touchstart', onTouchStart, { passive: false });
    el.addEventListener('touchmove', onTouchMove, { passive: false });
    el.addEventListener('touchend', onTouchEnd);
    el.addEventListener('touchcancel', onTouchEnd);
    el.addEventListener('gesturestart', block);
    el.addEventListener('gesturechange', block);
    el.addEventListener('gestureend', block);
    return () => {
      window.clearTimeout(idle);
      cancelAnimationFrame(praf);
      el.removeEventListener('wheel', onWheel);
      el.removeEventListener('touchstart', onTouchStart);
      el.removeEventListener('touchmove', onTouchMove);
      el.removeEventListener('touchend', onTouchEnd);
      el.removeEventListener('touchcancel', onTouchEnd);
      el.removeEventListener('gesturestart', block);
      el.removeEventListener('gesturechange', block);
      el.removeEventListener('gestureend', block);
      gesture.pinch = false;
    };
  }, [setZoom]);

  // Single-page mode: scroll wheel / trackpad and finger swipes turn pages.

  const turnRef = useRef(onTurn);
  turnRef.current = onTurn;
  // Hand tool on a laptop: drag with the mouse to move the page (middle button works with any tool).
  // In single-page view, when the page fits, a sideways drag turns the page.
  const handTool = settings.tool === 'hand';
  const modeRef = useRef(mode);
  modeRef.current = mode;
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    let drag: { x: number; y: number; l: number; t: number; id: number } | null = null;
    const onDown = (e: PointerEvent) => {
      if (e.pointerType === 'touch') return; // fingers already scroll natively
      const middle = e.button === 1;
      if (!middle && !(handTool && e.button === 0)) return;
      if ((e.target as Element).closest('button, input, textarea, a, .note, .sig, .palette')) return;
      e.preventDefault();
      drag = { x: e.clientX, y: e.clientY, l: el.scrollLeft, t: el.scrollTop, id: e.pointerId };
      el.classList.add('grabbing');
    };
    const onMove = (e: PointerEvent) => {
      if (!drag || e.pointerId !== drag.id) return;
      el.scrollLeft = drag.l - (e.clientX - drag.x);
      el.scrollTop = drag.t - (e.clientY - drag.y);
    };
    const onUp = (e: PointerEvent) => {
      if (!drag || e.pointerId !== drag.id) return;
      const dx = e.clientX - drag.x;
      const dy = e.clientY - drag.y;
      drag = null;
      el.classList.remove('grabbing');
      if (modeRef.current === 'single' && el.scrollWidth <= el.clientWidth + 2 && Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5)
        turnRef.current(dx < 0 ? 1 : -1);
    };
    el.addEventListener('pointerdown', onDown);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    return () => {
      el.classList.remove('grabbing');
      el.removeEventListener('pointerdown', onDown);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
  }, [handTool]);

  const fingersFree = settings.tool === 'hand' || !!settings.penOnly;
  const fingersFreeRef = useRef(fingersFree);
  fingersFreeRef.current = fingersFree;
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || mode !== 'single') return;
    let acc = 0;
    let lastTurn = 0;
    const turn = (d: number) => {
      const now = Date.now();
      if (now - lastTurn < 220) return;
      lastTurn = now;
      acc = 0;
      turnRef.current(d);
    };
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) return;
      const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
      const dx = e.deltaMode === 1 ? e.deltaX * 16 : e.deltaX;
      const canScrollY = el.scrollHeight > el.clientHeight + 2;
      const canScrollX = el.scrollWidth > el.clientWidth + 2;
      if (Math.abs(dx) > Math.abs(dy)) {
        if (canScrollX) return;
        e.preventDefault();
        acc += dx;
      } else {
        // When zoomed in, scroll the page first and turn only at its top/bottom edge.
        const atTop = el.scrollTop <= 0;
        const atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 2;
        if (canScrollY && !((dy > 0 && atBottom) || (dy < 0 && atTop))) {
          acc = 0;
          return;
        }
        e.preventDefault();
        acc += dy;
      }
      if (Math.abs(acc) > 40) turn(acc > 0 ? 1 : -1);
    };
    let start: { x: number; y: number; t: number } | null = null;
    const onTouchStart = (e: TouchEvent) => {
      const t = e.touches[0] as Touch & { touchType?: string };
      start = e.touches.length === 1 && t.touchType !== 'stylus' && fingersFreeRef.current ? { x: t.clientX, y: t.clientY, t: Date.now() } : null;
    };
    const onTouchEnd = (e: TouchEvent) => {
      if (!start) return;
      const t = e.changedTouches[0];
      const dx = t.clientX - start.x;
      const dy = t.clientY - start.y;
      const fast = Date.now() - start.t < 600;
      start = null;
      if (el.scrollWidth > el.clientWidth + 2) return; // zoomed in: let the finger pan
      if (fast && Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5) turn(dx < 0 ? 1 : -1);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    el.addEventListener('touchstart', onTouchStart, { passive: true });
    el.addEventListener('touchend', onTouchEnd, { passive: true });
    return () => {
      el.removeEventListener('wheel', onWheel);
      el.removeEventListener('touchstart', onTouchStart);
      el.removeEventListener('touchend', onTouchEnd);
    };
  }, [mode]);

  // Single-page mode: render the next and previous pages in the background so turning is instant.
  useEffect(() => {
    if (!pdf || mode !== 'single') return;
    const dpr = window.devicePixelRatio || 1;
    let cancelled = false;
    const t = window.setTimeout(async () => {
      for (const n of [page + 1, page - 1, page + 2]) {
        if (cancelled || n < 1 || n > pdf.numPages) continue;
        await renderBase(pdf, n, cssWidth, dpr, () => cancelled);
      }
    }, 120);
    return () => {
      cancelled = true;
      window.clearTimeout(t);
    };
  }, [pdf, mode, page, cssWidth]);

  // Button/keyboard zoom anchors at the centre.
  useEffect(() => {
    const clear = () => (anchor.current = null);
    window.addEventListener('keydown', clear);
    window.addEventListener('pointerdown', clear);
    return () => {
      window.removeEventListener('keydown', clear);
      window.removeEventListener('pointerdown', clear);
    };
  }, []);

  // --- Current page tracking (scrolling modes) ---
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || mode === 'single') return;
    let raf = 0;
    const onScroll = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        const r = el.getBoundingClientRect();
        for (const fy of [0.35, 0.5, 0.2, 0.7]) {
          const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height * fy);
          const p = hit?.closest<HTMLElement>('[data-page]');
          if (p) {
            setPage(Number(p.dataset.page));
            break;
          }
        }
      });
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      cancelAnimationFrame(raf);
      el.removeEventListener('scroll', onScroll);
    };
  }, [mode, setPage, pdf]);

  // Jump to a page when asked.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || !pdf) return;
    if (mode === 'single') {
      el.scrollTop = 0;
      return;
    }
    const target = el.querySelector<HTMLElement>(`[data-page="${page}"]`);
    if (target) el.scrollTop += target.getBoundingClientRect().top - el.getBoundingClientRect().top - GAP;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jump, pdf, mode]);

  if (error) return <div className="center">Could not open PDF: {error}</div>;

  const pageProps = (n: number) => ({
    pdf: pdf!,
    pageNum: n,
    cssWidth: mode === 'grid' ? Math.round(180 * zoom) : cssWidth,
    aspect: aspects[n - 1],
    items: byPage.get(n) ?? EMPTY,
    getDoc,
    apply,
    settings,
    interactive: mode !== 'grid',
    scroller: scrollRef,
    onUndoStack,
    onPalette,
    hits: hits?.get(n),
    onNeedSignature,
    onHighlight,
    onOpenComments,
    activeHit: activeHit && activeHit.page === n ? activeHit.index : undefined,
    onSelect:
      mode === 'grid'
        ? (p: number) => {
            setPage(p);
            setMode('continuous');
          }
        : undefined,
  });

  const nums = aspects.map((_, i) => i + 1);
  return (
    <div className={`scroller mode-${mode}`} ref={scrollRef}>
      {!pdf && <div className="center muted">Opening…</div>}
      {pdf && mode === 'single' && (
        <div className="pages single">
          <Page key={page} {...pageProps(page)} />
        </div>
      )}
      {pdf && mode !== 'single' && (
        <div className="pages" style={mode === "two" ? { width: cssWidth * 2 + GAP * 3 } : undefined}>
          {nums.map((n) => (
            <Page key={n} {...pageProps(n)} />
          ))}
        </div>
      )}
    </div>
  );
}
