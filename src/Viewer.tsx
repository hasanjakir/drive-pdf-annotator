import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
// Legacy build: works on older Safari / iPadOS versions too.
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';
import type { AnnotationDoc, Item, Tool } from './annotations';
import Page from './Page';

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

export interface PenSettings {
  tool: Tool;
  color: string;
  width: number; // fraction of page width
  penOnly: boolean; // fingers scroll, only Apple Pencil / stylus draws
  snapText?: boolean; // highlighter snaps to text (default on)
  showSources?: boolean; // label each annotation with the device that made it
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
}

const EMPTY: Item[] = [];
const GAP = 16;

export default function Viewer(props: Props) {
  const { bytes, doc, apply, settings, zoom, setZoom, mode, setMode, page, setPage, jump, onPageCount, onUndoStack, onPalette } = props;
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
        }
      })
      .catch((e) => !cancelled && setError(String(e)));
    return () => {
      cancelled = true;
      window.clearTimeout(timeout);
      void task.destroy();
    };
  }, [bytes, onPageCount]);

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
  const prevWidth = useRef(cssWidth);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const old = prevWidth.current;
    prevWidth.current = cssWidth;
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
    // Ctrl + wheel (and trackpad pinch, which browsers report as ctrl + wheel).
    let pending = 1;
    let raf = 0;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
      pending *= Math.exp(-Math.max(-60, Math.min(60, dy)) * 0.0045);
      anchor.current = { x: e.clientX, y: e.clientY };
      if (!raf)
        raf = requestAnimationFrame(() => {
          raf = 0;
          setZoom(clampZoom(zoomRef.current * pending));
          pending = 1;
        });
    };
    // iPad / Safari pinch.
    let start = 1;
    const onGestureStart = (e: Event) => {
      e.preventDefault();
      start = zoomRef.current;
    };
    const onGestureChange = (e: Event) => {
      e.preventDefault();
      const g = e as Event & { scale: number; clientX: number; clientY: number };
      anchor.current = { x: g.clientX, y: g.clientY };
      setZoom(clampZoom(start * g.scale));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    el.addEventListener('gesturestart', onGestureStart);
    el.addEventListener('gesturechange', onGestureChange);
    return () => {
      cancelAnimationFrame(raf);
      el.removeEventListener('wheel', onWheel);
      el.removeEventListener('gesturestart', onGestureStart);
      el.removeEventListener('gesturechange', onGestureChange);
    };
  }, [setZoom]);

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
