import { memo, useEffect, useRef, useState } from 'react';
import type { PDFDocumentProxy, RenderTask } from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { AnnotationDoc, Highlight, Item, Note, Pt, Shape, Signature, Stroke } from './annotations';
import { savedSignature } from './SignaturePad';
import { deviceColor, deviceId, deviceName, eraseStrokePart, hitTest, itemPoints, moveItem, newId, pointInPolygon } from './annotations';
import { arrowHead } from './exportPdf';
import { Icon } from './icons';
import { UNITS, penGeometry, polyline } from './ink';
import type { TextRun } from './textSnap';
import { loadTextRuns, snapToText, textInRects } from './textSnap';
import { CANCEL_INPUT, gesture } from './gesture';
import type { PenSettings } from './Viewer';

/** Max pixels for the whole-page bitmap (~16 MB). Detail above that is rendered for the visible area only. */
const BASE_MAX_PX = 4_000_000;
/** Recently rendered page bitmaps, so turning back and forth is instant. Kept small to save memory. */
const CACHE_SIZE = 4;
const bitmapCache = new Map<string, HTMLCanvasElement>();
const cachedCanvases = new Set<HTMLCanvasElement>();

function baseScaleFor(w: number, h: number, cssWidth: number, dpr: number) {
  return Math.min((cssWidth / w) * dpr, Math.sqrt(BASE_MAX_PX / (w * h)));
}

function releaseCanvases(holder: HTMLElement) {
  for (const c of Array.from(holder.querySelectorAll('canvas'))) {
    if (!cachedCanvases.has(c)) c.width = c.height = 0;
  }
  holder.replaceChildren();
}

function remember(key: string, c: HTMLCanvasElement) {
  bitmapCache.delete(key);
  bitmapCache.set(key, c);
  cachedCanvases.add(c);
  while (bitmapCache.size > CACHE_SIZE) {
    const [k, old] = bitmapCache.entries().next().value!;
    bitmapCache.delete(k);
    cachedCanvases.delete(old);
    if (!old.isConnected) old.width = old.height = 0;
  }
}

const inflight = new Map<string, Promise<HTMLCanvasElement | null>>();

/** Renders (or fetches from cache) the whole-page bitmap for a page at a given CSS width. */
export async function renderBase(
  pdf: PDFDocumentProxy,
  pageNum: number,
  cssWidth: number,
  dpr: number,
  isCancelled: () => boolean = () => false,
): Promise<HTMLCanvasElement | null> {
  const page = await pdf.getPage(pageNum);
  const vp1 = page.getViewport({ scale: 1 });
  const scale = baseScaleFor(vp1.width, vp1.height, cssWidth, dpr);
  const key = `${pdf.fingerprints[0]}:${pageNum}:${scale.toFixed(3)}`;
  const hit = bitmapCache.get(key);
  if (hit) {
    remember(key, hit);
    return hit;
  }
  const running = inflight.get(key);
  if (running) return running;
  const job = (async () => {
    if (isCancelled()) return null;
    const vp = page.getViewport({ scale });
    const c = document.createElement('canvas');
    c.width = Math.floor(vp.width);
    c.height = Math.floor(vp.height);
    try {
      await page.render({ canvas: c, viewport: vp }).promise;
    } catch {
      c.width = c.height = 0;
      return null;
    }
    remember(key, c);
    return c;
  })();
  inflight.set(key, job);
  try {
    return await job;
  } finally {
    inflight.delete(key);
  }
}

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
  /** Called when the sign tool is used before a signature exists. */
  onNeedSignature?: () => void;
  /** A highlight/underline was just made (to offer "Add comment"). */
  onHighlight?: (h: Highlight, x: number, y: number) => void;
  /** Open the comments for a highlight. */
  onOpenComments?: (id: string) => void;
}

function PageImpl(props: PageProps) {
  const { pdf, pageNum, cssWidth, aspect, items, getDoc, apply, settings, interactive, scroller, onUndoStack, onPalette, onSelect, hits, activeHit, onNeedSignature, onOpenComments } = props;
  const wrapRef = useRef<HTMLDivElement>(null);
  const baseHolder = useRef<HTMLDivElement>(null);
  const detailHolder = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const livePath = useRef<SVGPathElement>(null);
  const livePoly = useRef<SVGPolylineElement>(null);
  const liveSnap = useRef<SVGPathElement>(null);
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

  // Whole-page bitmap. Rendered off-screen (or taken from the small cache of recent pages), then swapped in,
  // so zooming and page turns never flash blank. While zooming, the old bitmap is stretched until the new one is ready.
  const baseScaleRef = useRef(0);
  useEffect(() => {
    const holder = baseHolder.current;
    if (!holder) return;
    if (!visible) {
      releaseCanvases(holder);
      baseScaleRef.current = 0;
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      const c = await renderBase(pdf, pageNum, cssWidth, dpr, () => cancelled);
      if (!c || cancelled) return;
      if (holder.firstChild === c) return;
      releaseCanvases(holder);
      holder.replaceChildren(c);
      baseScaleRef.current = 1;
    }, baseScaleRef.current ? 160 : 0);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [visible, pdf, pageNum, cssWidth, dpr]);

  useEffect(() => {
    const holder = baseHolder.current;
    return () => {
      if (holder) releaseCanvases(holder);
    };
  }, []);

  // Sharp detail for the visible part of the page when zoomed past the whole-page bitmap's resolution.
  useEffect(() => {
    const holder = detailHolder.current;
    const sc = scroller.current;
    const clear = () => {
      if (!holder) return;
      for (const c of holder.querySelectorAll('canvas')) c.width = c.height = 0;
      holder.replaceChildren();
    };
    // On a zoom change keep the old sharp tile, stretched to the new size, until the new one is ready
    // (instead of flashing to the blurrier whole-page bitmap).
    if (holder && visible) {
      const prevW = Number(holder.dataset.w) || cssWidth;
      const k = cssWidth / prevW;
      if (k !== 1)
        for (const c of holder.querySelectorAll('canvas')) {
          for (const prop of ['left', 'top', 'width', 'height'] as const) c.style[prop] = `${parseFloat(c.style[prop]) * k}px`;
        }
      holder.dataset.w = String(cssWidth);
    } else clear();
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
  const rawTip = useRef<Pt | null>(null);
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

  const snapping = settings.tool === 'underline' || (settings.tool === 'highlighter' && settings.snapText !== false);
  const showLive = (st: Stroke | null) => {
    const path = livePath.current;
    const poly = livePoly.current;
    if (!path || !poly) return;
    const g = st && st.tool === 'pen' ? penGeometry(st, aspect) : null;
    path.setAttribute('d', g ? g.d : '');
    // Highlighter/underline: preview exactly the text that will be marked.
    const snap = liveSnap.current;
    const rects = st && st.tool === 'highlighter' && snapping && textRuns.current ? snapToText(textRuns.current, st.points) : null;
    if (snap) {
      snap.setAttribute('d', rects ? rectsPath(rects, aspect, settings.tool === 'underline') : '');
      if (st) snap.setAttribute('fill', st.color);
      snap.setAttribute('fill-opacity', settings.tool === 'underline' ? '1' : '0.4');
    }
    poly.setAttribute('points', st && st.tool === 'highlighter' ? polyline(st, aspect) : '');
    poly.setAttribute('stroke-opacity', rects ? '0.12' : '0.35');
    if (st && g) {
      path.setAttribute('fill', g.mode === 'fill' ? st.color : 'none');
      path.setAttribute('stroke', g.mode === 'stroke' ? st.color : 'none');
      path.setAttribute('stroke-width', String(g.width));
    }
    if (st) {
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

  // Eraser: removes only the ink it passes over (or whole items in "whole stroke" mode).
  // One drag is one undo step.
  const eraseUndo = useRef(new Map<string, Item>());
  const lastErase = useRef<[number, number] | null>(null);
  const eraserR = settings.eraserSize ?? 0.014;
  const eraseAlong = (to: [number, number][]) => {
    // Fill in the eraser's path so fast moves don't skip ink.
    const centers: [number, number][] = [];
    let prev = lastErase.current;
    for (const p of to) {
      if (prev) {
        const len = Math.hypot(p[0] - prev[0], (p[1] - prev[1]) * aspect);
        const n = Math.min(40, Math.floor(len / (eraserR / 2)));
        for (let k = 1; k <= n; k++) centers.push([prev[0] + ((p[0] - prev[0]) * k) / (n + 1), prev[1] + ((p[1] - prev[1]) * k) / (n + 1)]);
      }
      centers.push(p);
      prev = p;
    }
    lastErase.current = prev;
    const doc = getDoc();
    const ids = new Set<string>();
    for (const [x, y] of centers) for (const id of hitTest(doc, pageNum, x, y, eraserR, aspect)) ids.add(id);
    if (!ids.size) return;
    const now = Date.now();
    const changes: Item[] = [];
    const remember = (it: Item) => {
      if (!eraseUndo.current.has(it.id)) eraseUndo.current.set(it.id, it);
    };
    for (const id of ids) {
      const it = doc.items[id];
      if (it.kind === 'stroke' && !settings.eraserWhole) {
        const pieces = eraseStrokePart(it, centers, eraserR, aspect);
        if (!pieces) continue;
        for (const p of pieces) {
          remember({ ...p, deleted: true });
          changes.push({ ...p, updatedAt: now, device: deviceId() });
        }
      }
      remember(it);
      changes.push({ ...it, deleted: true, updatedAt: now, device: deviceId() } as Item);
    }
    if (changes.length) apply(changes);
  };
  const endErase = () => {
    lastErase.current = null;
    if (eraseUndo.current.size) onUndoStack([...eraseUndo.current.values()]);
    eraseUndo.current = new Map();
  };
  const eraserEl = useRef<SVGCircleElement>(null);
  const showEraser = (pt: Pt | null) => {
    const c = eraserEl.current;
    if (!c) return;
    c.style.display = pt ? '' : 'none';
    if (pt) {
      c.setAttribute('cx', String(pt[0] * UNITS));
      c.setAttribute('cy', String(pt[1] * UNITS * aspect));
      c.setAttribute('r', String(eraserR * UNITS));
    }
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

  // Sign tool: a tap (finger, Pencil or mouse) places the saved signature. Taps are detected on
  // pointer-up so a finger can still scroll the page in Pencil-only mode.
  const signTap = useRef<{ x: number; y: number } | null>(null);
  const placeSignature = (pt: Pt) => {
    const src = savedSignature();
    if (!src) {
      onNeedSignature?.();
      return;
    }
    const img = new Image();
    img.onload = () => {
      const w = 0.28;
      const h = (w * (img.height / img.width)) / aspect;
      const sig: Signature = {
        kind: 'signature',
        id: newId(),
        page: pageNum,
        x: Math.min(1 - w, Math.max(0, pt[0] - w / 2)),
        y: Math.min(1 - h, Math.max(0, pt[1] - h / 2)),
        w,
        h,
        src,
        updatedAt: Date.now(),
        device: deviceId(),
        by: deviceName(),
      };
      onUndoStack([{ ...sig, deleted: true }]);
      apply([sig]);
    };
    img.src = src;
  };

  // Drop whatever a finger started (stroke, shape, lasso...), e.g. when a second finger begins a pinch.
  const cancelInput = () => {
    cancelHold();
    endErase();
    showEraser(null);
    signTap.current = null;
    live.current = null;
    liveShape.current = null;
    lasso.current = null;
    dragStart.current = null;
    setDrag(null);
    showLive(null);
    showShape(null);
    showLasso(null);
  };
  const cancelRef = useRef(cancelInput);
  cancelRef.current = cancelInput;
  useEffect(() => {
    const f = () => cancelRef.current();
    window.addEventListener(CANCEL_INPUT, f);
    return () => window.removeEventListener(CANCEL_INPUT, f);
  }, []);
  const touchIds = useRef(new Set<number>());

  // Double-click / double-tap on a highlight opens its comments (with any tool but the eraser).
  const downAt = useRef<{ x: number; y: number } | null>(null);
  const lastTap = useRef<{ t: number; x: number; y: number; created?: Item } | null>(null);
  const highlightAt = (pt: Pt) => {
    const doc = getDoc();
    return hitTest(doc, pageNum, pt[0], pt[1], 0.004, aspect).find((i) => doc.items[i]?.kind === 'highlight');
  };
  const onDown = (e: React.PointerEvent) => {
    if (!interactive) return;
    if (e.pointerType === 'touch') {
      touchIds.current.add(e.pointerId);
      // Two fingers = pinch zoom, never ink.
      if (gesture.pinch || touchIds.current.size > 1) {
        cancelInput();
        return;
      }
    }
    downAt.current = { x: e.clientX, y: e.clientY };
    const lt = lastTap.current;
    if (lt && onOpenComments && settings.tool !== 'eraser' && Date.now() - lt.t < 450 && Math.hypot(e.clientX - lt.x, e.clientY - lt.y) < 25) {
      const id = highlightAt(toPt(e));
      if (id) {
        e.preventDefault();
        // Drop the dot the first tap may have drawn.
        if (lt.created) apply([{ ...lt.created, deleted: true, updatedAt: Date.now() } as Item]);
        lastTap.current = null;
        downAt.current = null;
        cancelInput();
        onOpenComments(id);
        return;
      }
    }
    startHold(e);
    if (!drawing) return;
    if (settings.tool === 'sign') {
      signTap.current = { x: e.clientX, y: e.clientY };
      return;
    }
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
    if (tool === 'eraser') {
      lastErase.current = null;
      eraseUndo.current = new Map();
      showEraser(pt);
      return eraseAlong([[pt[0], pt[1]]]);
    }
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
      tool: tool === 'highlighter' || tool === 'underline' ? 'highlighter' : 'pen',
      color: settings.color,
      width: tool === 'highlighter' ? settings.width * 4 : tool === 'underline' ? settings.width * 2 : settings.width,
      points: [pt],
      updatedAt: Date.now(),
      device: deviceId(),
      by: deviceName(),
    };
    showLive(live.current);
  };

  const onMove = (e: React.PointerEvent) => {
    if (e.pointerType === 'touch' && (gesture.pinch || touchIds.current.size > 1)) return;
    if (hold.current && Math.hypot(e.clientX - hold.current.x, e.clientY - hold.current.y) > 6) cancelHold();
    if (drawing && settings.tool === 'eraser' && !(e.pointerType === 'touch' && penOnly)) showEraser(toPt(e));
    if (!drawing || e.buttons === 0 || holdFired.current) return;
    if (e.pointerType === 'touch' && penOnly) return;
    const events = e.nativeEvent.getCoalescedEvents?.() ?? [];
    const evs = events.length ? events : [e.nativeEvent];
    const tool = settings.tool;
    if (tool === 'eraser') {
      eraseAlong(evs.map((ev) => toPt(ev)).map(([x, y]) => [x, y] as [number, number]));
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
      // Streamline: follow the pen with a little smoothing to remove hand / digitiser jitter.
      const k = 0.55;
      const q: Pt = [last[0] + (p[0] - last[0]) * k, last[1] + (p[1] - last[1]) * k, p[2]];
      rawTip.current = p;
      if (Math.hypot(q[0] - last[0], q[1] - last[1]) > 0.0006) st.points.push(q);
    }
    showLive(st);
  };

  const onUp = (e: React.PointerEvent) => {
    if (e.pointerType === 'touch') {
      const many = touchIds.current.size > 1;
      touchIds.current.delete(e.pointerId);
      if (gesture.pinch || many) return;
    }
    const da = downAt.current;
    downAt.current = null;
    const isTap = !!da && !holdFired.current && Math.hypot(e.clientX - da.x, e.clientY - da.y) < 8;
    lastTap.current = isTap ? { t: Date.now(), x: e.clientX, y: e.clientY } : null;
    const tapOnHighlight = isTap && !!highlightAt(toPt(e));
    cancelHold();
    if (settings.tool === 'sign') {
      const t = signTap.current;
      signTap.current = null;
      if (t && !holdFired.current && Math.hypot(e.clientX - t.x, e.clientY - t.y) < 10) placeSignature(toPt(e));
      return;
    }
    if (e.pointerType === 'touch' && penOnly) return;
    if (settings.tool === 'eraser') {
      endErase();
      if (e.pointerType !== 'mouse') showEraser(null);
    }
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
    // End exactly where the pen lifted.
    if (rawTip.current) {
      const last = st.points[st.points.length - 1];
      if (Math.hypot(rawTip.current[0] - last[0], rawTip.current[1] - last[1]) > 0.0003) st.points.push(rawTip.current);
      rawTip.current = null;
    }
    st.points = st.points.map(([x, y, p]) => [Math.round(x * 1e4) / 1e4, Math.round(y * 1e4) / 1e4, p]);
    const underline = settings.tool === 'underline';
    if (st.tool === 'highlighter' && snapping && textRuns.current) {
      const rects = snapToText(textRuns.current, st.points);
      // A tap on an existing highlight is (half of) a double-tap, not a new highlight.
      if (rects && tapOnHighlight) return;
      if (rects) {
        const now = Date.now();
        const text = textInRects(textRuns.current, rects);
        const author = localStorage.getItem('userName') || undefined;
        const h: Highlight = { kind: 'highlight', id: st.id, page: pageNum, color: st.color, rects, ...(underline ? { style: 'underline' as const } : {}), ...(text ? { text } : {}), ...(author ? { author } : {}), createdAt: now, updatedAt: now, device: deviceId(), by: deviceName() };
        onUndoStack([{ ...h, deleted: true }]);
        apply([h]);
        if (lastTap.current) lastTap.current.created = h;
        return;
      }
    }
    // An underline that missed the text is kept as a plain pen line.
    if (underline) {
      st.tool = 'pen';
      st.width = settings.width;
    }
    if (tapOnHighlight && st.tool === 'highlighter') return;
    onUndoStack([{ ...st, deleted: true }]);
    const done = { ...st, updatedAt: Date.now() };
    apply([done]);
    if (tapOnHighlight && lastTap.current) lastTap.current.created = done;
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
  const signatures = view.filter((i): i is Signature => i.kind === 'signature');
  // Highlights that have comments get a small speech-bubble badge at their end.
  const commentCount = new Map<string, number>();
  for (const i of items) if (i.kind === 'comment') commentCount.set(i.target, (commentCount.get(i.target) ?? 0) + 1);
  const commented = view.filter((i): i is Highlight => i.kind === 'highlight' && commentCount.has(i.id));
  const signMode = interactive && settings.tool === 'sign';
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
        <path ref={liveSnap} />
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
          touchAction: drawing ? (penOnly || settings.tool === 'sign' ? 'pan-x pan-y' : 'none') : 'auto',
          cursor: !drawing ? (settings.tool === 'hand' && interactive ? 'grab' : 'default') : settings.tool === 'lasso' ? (drag ? 'grabbing' : 'default') : settings.tool === 'eraser' ? 'none' : 'crosshair',
          pointerEvents: interactive ? 'auto' : 'none',
        }}
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onPointerLeave={() => showEraser(null)}
        onPointerCancel={(e) => {
          touchIds.current.delete(e.pointerId);
          cancelInput();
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
        <path ref={livePath} strokeLinecap="round" strokeLinejoin="round" />
        <path ref={liveShapeEl} fill="none" strokeLinecap="round" strokeLinejoin="round" />
        <polygon ref={lassoEl} className="lasso" />
        <circle ref={eraserEl} className="eraser-cursor" vectorEffect="non-scaling-stroke" style={{ display: 'none' }} />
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
      {signatures.map((sg) => (
        <SignatureBox
          key={sg.id}
          sig={sg}
          cssWidth={cssWidth}
          cssHeight={cssHeight}
          editable={signMode}
          onChange={(next) => {
            onUndoStack([sg]);
            apply([{ ...next, updatedAt: Date.now(), device: deviceId() }]);
          }}
          onDelete={() => {
            onUndoStack([sg]);
            apply([{ ...sg, deleted: true, updatedAt: Date.now(), device: deviceId() }]);
          }}
        />
      ))}
      {bounds && !drag && (
        <div className="selection-bar" style={{ left: bounds.l * cssWidth, top: bounds.t * cssHeight }}>
          <span>{selected.length} selected · drag to move</span>
          <button onClick={deleteSelection}>Delete</button>
        </div>
      )}
      {interactive &&
        commented.map((h) => {
          const [x, y, w] = h.rects[0];
          return (
            <button
              key={'c' + h.id}
              className="comment-badge"
              style={{ left: (x + w) * cssWidth, top: y * cssHeight, borderColor: h.color }}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={() => onOpenComments?.(h.id)}
              title="Show comments"
              aria-label="Show comments"
            >
              <Icon name="comment" size={12} />
              {commentCount.get(h.id)}
            </button>
          );
        })}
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

function SignatureBox({
  sig,
  cssWidth,
  cssHeight,
  editable,
  onChange,
  onDelete,
}: {
  sig: Signature;
  cssWidth: number;
  cssHeight: number;
  editable: boolean;
  onChange: (s: Signature) => void;
  onDelete: () => void;
}) {
  const [live, setLive] = useState<Signature | null>(null);
  const start = useRef<{ x: number; y: number; s: Signature; mode: 'move' | 'resize' } | null>(null);
  const cur = live ?? sig;
  const begin = (e: React.PointerEvent, mode: 'move' | 'resize') => {
    if (!editable) return;
    e.stopPropagation();
    e.preventDefault();
    (e.currentTarget as Element).setPointerCapture(e.pointerId);
    start.current = { x: e.clientX, y: e.clientY, s: sig, mode };
  };
  const move = (e: React.PointerEvent) => {
    const st = start.current;
    if (!st) return;
    const dx = (e.clientX - st.x) / cssWidth;
    const dy = (e.clientY - st.y) / cssHeight;
    if (st.mode === 'move') setLive({ ...st.s, x: st.s.x + dx, y: st.s.y + dy });
    else {
      const w = Math.max(0.05, st.s.w + dx);
      setLive({ ...st.s, w, h: (st.s.h * w) / st.s.w });
    }
  };
  const end = () => {
    if (start.current && live) onChange(live);
    start.current = null;
    setLive(null);
  };
  return (
    <div
      className={'sig' + (editable ? ' editable' : '')}
      style={{ left: cur.x * cssWidth, top: cur.y * cssHeight, width: cur.w * cssWidth, height: cur.h * cssHeight }}
      onPointerDown={(e) => begin(e, 'move')}
      onPointerMove={move}
      onPointerUp={end}
      onPointerCancel={end}
    >
      <img src={sig.src} alt="Signature" draggable={false} />
      {editable && (
        <>
          <button
            className="sig-del"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              onDelete();
            }}
            aria-label="Remove signature"
          >
            ×
          </button>
          <span className="sig-handle" onPointerDown={(e) => begin(e, 'resize')} onPointerMove={move} onPointerUp={end} />
        </>
      )}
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
    <PenPath s={s} aspect={aspect} />
  );
});

function PenPath({ s, aspect }: { s: Stroke; aspect: number }) {
  const g = penGeometry(s, aspect);
  return g.mode === 'stroke' ? (
    <path d={g.d} fill="none" stroke={s.color} strokeWidth={g.width} strokeLinecap="round" strokeLinejoin="round">
      {s.by && <title>{'Pen · ' + s.by}</title>}
    </path>
  ) : (
    <path d={g.d} fill={s.color}>
      {s.by && <title>{'Pen · ' + s.by}</title>}
    </path>
  );
}

const ShapeEl = memo(function ShapeEl({ s, aspect }: { s: Shape; aspect: number }) {
  return (
    <path d={shapePath(s, aspect)} fill="none" stroke={s.color} strokeWidth={s.width * UNITS} strokeLinecap="round" strokeLinejoin="round">
      {s.by && <title>{'Shape · ' + s.by}</title>}
    </path>
  );
});

const Mark = memo(function Mark({ item, aspect }: { item: Item; aspect: number }) {
  if (item.kind === 'highlight' && item.style === 'underline') {
    return (
      <path d={rectsPath(item.rects, aspect, true)} fill={item.color}>
        {item.by && <title>{'Underline · ' + item.by}</title>}
      </path>
    );
  }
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

/** SVG path for text rects: filled boxes, or thin lines under the text for underlines. */
function rectsPath(rects: [number, number, number, number][], aspect: number, underline: boolean): string {
  return rects
    .map(([x, y, w, h]) => {
      const X = x * UNITS;
      const W = w * UNITS;
      if (!underline) return `M${X} ${y * UNITS * aspect}h${W}v${h * UNITS * aspect}h${-W}z`;
      const t = Math.max(0.9, h * UNITS * aspect * 0.07);
      const Y = (y + h) * UNITS * aspect - t * 0.6;
      return `M${X} ${Y}h${W}v${t}h${-W}z`;
    })
    .join('');
}

const Page = memo(PageImpl);
export default Page;
