import { useCallback, useEffect, useRef, useState } from 'react';
import type { DriveItem } from './drive';
import { AuthError, setStarred, uploadPdf, userName as fetchUserName } from './drive';
import CommentsPane from './CommentsPane';
import SignaturePad, { savedSignature } from './SignaturePad';
import { loadPdf } from './offline';
import SidePanel from './SidePanel';
import type { PanelTab, SearchResult } from './SidePanel';
import type { PDFDocumentProxy } from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { TextRun } from './textSnap';
import { findInRuns, loadTextRuns } from './textSnap';
import { THEME_ICON, THEME_LABEL, useTheme } from './theme';
import type { Bookmark, Item, ShapeKind, Tool } from './annotations';
import { deviceId, deviceName, newId } from './annotations';
import { useAnnotationSync } from './useAnnotationSync';
import type { SyncStatus } from './useAnnotationSync';
import Viewer, { clampZoom } from './Viewer';
import type { PenSettings, ViewMode } from './Viewer';
import { exportAnnotated } from './exportPdf';
import { Icon } from './icons';
import type { IconName } from './icons';

const COLORS = ['#1b1b1f', '#e03131', '#1971c2', '#2f9e44', '#f08c00', '#ae3ec9'];
const HL_COLORS = ['#ffe066', '#8ce99a', '#74c0fc', '#faa2c1'];
const WIDTHS: [number, string][] = [
  [0.0012, 'Fine'],
  [0.0025, 'Medium'],
  [0.005, 'Bold'],
];

const ERASER_SIZES: [number, string][] = [
  [0.006, 'Small eraser'],
  [0.014, 'Medium eraser'],
  [0.03, 'Large eraser'],
];

const STATUS: Record<SyncStatus, [string, IconName]> = {
  loading: ['Loading', 'cloud'],
  synced: ['Synced', 'cloud'],
  pending: ['Saving…', 'cloud'],
  saving: ['Saving…', 'cloud'],
  offline: ['Offline', 'cloudOff'],
  auth: ['Sign-in needed', 'cloudOff'],
};

const TOOLS: [Tool, IconName, string][] = [
  ['hand', 'hand', 'Read / scroll (H)'],
  ['pen', 'pen', 'Pen (P)'],
  ['highlighter', 'highlighter', 'Highlighter (L)'],
  ['underline', 'underline', 'Underline (U)'],
  ['eraser', 'eraser', 'Eraser (E)'],
  ['note', 'note', 'Text note (N)'],
  ['shape', 'shapes', 'Shapes (S)'],
  ['lasso', 'lasso', 'Lasso select (V)'],
  ['sign', 'signature', 'Sign'],
];

const SHAPES: [ShapeKind, IconName, string][] = [
  ['line', 'line', 'Line'],
  ['arrow', 'arrow', 'Arrow'],
  ['rect', 'rect', 'Rectangle'],
  ['ellipse', 'ellipse', 'Circle / ellipse'],
];

const MODES: [ViewMode, IconName, string][] = [
  ['single', 'single', 'Single page'],
  ['continuous', 'continuous', 'Continuous scroll'],
  ['two', 'two', 'Two pages'],
  ['grid', 'grid', 'Page grid'],
];

function loadJSON<T>(key: string, fallback: T): T {
  try {
    const v = localStorage.getItem(key);
    return v ? { ...fallback, ...(JSON.parse(v) as T) } : fallback;
  } catch {
    return fallback;
  }
}

export default function Reader({
  pdf,
  onClose,
  onError,
  onOpenFile,
}: {
  pdf: DriveItem;
  onClose: () => void;
  onError: (e: unknown) => void;
  onOpenFile: (id: string) => void;
}) {
  const [sigPad, setSigPad] = useState(false);
  const [signDialog, setSignDialog] = useState(false);
  const [bytes, setBytes] = useState<ArrayBuffer | null>(null);
  const { doc, status, apply, incoming, setPosition } = useAnnotationSync(pdf);
  const [offlineCopy, setOfflineCopy] = useState(false);
  const [pdfDoc, setPdfDoc] = useState<PDFDocumentProxy | null>(null);
  const [panel, setPanel] = useState<PanelTab | null>(() => (localStorage.getItem('panel') as PanelTab) || null);
  const theme = useTheme();
  const [darkPages, setDarkPages] = useState(() => localStorage.getItem('darkPages') !== '0');
  const [starred, setStarredState] = useState(!!pdf.starred);
  const [toast, setToast] = useState<string | null>(null);
  // Comments pane (right side).
  const [commentsOpen, setCommentsOpen] = useState(() => localStorage.getItem('commentsOpen') === '1');
  const [focusComment, setFocusComment] = useState<{ id: string; n: number } | null>(null);
  const [commentChip, setCommentChip] = useState<{ id: string; x: number; y: number } | null>(null);
  const [me, setMe] = useState(() => localStorage.getItem('userName') || '');
  useEffect(() => {
    fetchUserName()
      .then((n) => n && setMe(n))
      .catch(() => {});
  }, []);
  useEffect(() => localStorage.setItem('commentsOpen', commentsOpen ? '1' : '0'), [commentsOpen]);
  useEffect(() => {
    if (!commentChip) return;
    const t = window.setTimeout(() => setCommentChip(null), 5000);
    return () => window.clearTimeout(t);
  }, [commentChip]);
  const openComments = useCallback((id: string) => {
    setCommentChip(null);
    setCommentsOpen(true);
    setFocusComment((f) => ({ id, n: (f?.n ?? 0) + 1 }));
  }, []);
  const [settings, setSettings] = useState<PenSettings>(() =>
    loadJSON('pen', { tool: 'pen', color: COLORS[0], width: 0.0025, penOnly: false, snapText: true } as PenSettings),
  );
  const [mode, setMode] = useState<ViewMode>(() => (localStorage.getItem('viewMode') as ViewMode) || 'continuous');
  const [zoom, setZoomState] = useState(1);
  const [page, setPage] = useState(1);
  const [pageCount, setPageCount] = useState(0);
  const [jump, setJump] = useState(0);
  const [paletteAt, setPalette] = useState<{ x: number; y: number } | null>(null);

  const undoRef = useRef<Item[][]>([]);
  const redoRef = useRef<Item[][]>([]);
  const [, setTick] = useState(0);
  const bump = () => setTick((t) => t + 1);

  useEffect(() => localStorage.setItem('pen', JSON.stringify(settings)), [settings]);
  useEffect(() => localStorage.setItem('viewMode', mode), [mode]);
  useEffect(() => localStorage.setItem('darkPages', darkPages ? '1' : '0'), [darkPages]);

  // Turn on Pencil-only mode the first time an Apple Pencil / stylus is used.
  useEffect(() => {
    if (localStorage.getItem('penSeen')) return;
    const onPen = (e: PointerEvent) => {
      if (e.pointerType !== 'pen') return;
      localStorage.setItem('penSeen', '1');
      setSettings((s) => ({ ...s, penOnly: true }));
      setToast('Apple Pencil detected: fingers now scroll, the Pencil draws');
      window.removeEventListener('pointerdown', onPen, true);
    };
    window.addEventListener('pointerdown', onPen, true);
    return () => window.removeEventListener('pointerdown', onPen, true);
  }, []);

  useEffect(() => {
    if (incoming) setToast(`${incoming.count} ${incoming.count === 1 ? 'change' : 'changes'} from ${incoming.from}`);
  }, [incoming]);
  useEffect(() => {
    if (!toast) return;
    const t = window.setTimeout(() => setToast(null), 3500);
    return () => window.clearTimeout(t);
  }, [toast]);

  const toggleStar = () => {
    const next = !starred;
    setStarredState(next);
    setStarred(pdf.id, next).catch((e) => {
      setStarredState(!next);
      onError(e);
    });
  };

  useEffect(() => {
    setBytes(null);
    loadPdf(pdf).then((r) => {
      setOfflineCopy(r.offline);
      setBytes(r.bytes);
    }, onError);
  }, [pdf, onError]);

  useEffect(() => {
    if (status === 'auth') onError(new AuthError('expired'));
  }, [status, onError]);

  const setZoom = useCallback((z: number) => setZoomState(clampZoom(z)), []);
  const goTo = useCallback(
    (p: number) => {
      if (!pageCount) return;
      setPage(Math.min(pageCount, Math.max(1, p)));
      setJump((j) => j + 1);
    },
    [pageCount],
  );
  const changeMode = useCallback((m: ViewMode) => {
    setMode(m);
    setZoomState(1);
    setJump((j) => j + 1);
  }, []);

  const pushUndo = useCallback((items: Item[]) => {
    undoRef.current = [...undoRef.current.slice(-199), items];
    redoRef.current = [];
    bump();
  }, []);

  const step = useCallback(
    (from: React.RefObject<Item[][]>, to: React.RefObject<Item[][]>) => {
      const last = from.current.pop();
      if (!last || !doc) return;
      to.current.push(last.map((it) => doc.items[it.id] ?? { ...it, deleted: true }));
      apply(last.map((it) => ({ ...it, updatedAt: Date.now(), device: deviceId() })));
      bump();
    },
    [doc, apply],
  );
  const doUndo = useCallback(() => step(undoRef, redoRef), [step]);
  const doRedo = useCallback(() => step(redoRef, undoRef), [step]);

  const setTool = useCallback(
    (tool: Tool) =>
      setSettings((s) => ({
        ...s,
        tool,
        color:
          tool === 'highlighter' && !HL_COLORS.includes(s.color)
            ? HL_COLORS[0]
            : (tool === 'pen' || tool === 'underline') && !COLORS.includes(s.color)
              ? COLORS[0]
              : s.color,
      })),
    [],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement)?.tagName === 'INPUT') return;
      const mod = e.ctrlKey || e.metaKey;
      const k = e.key.toLowerCase();
      if (mod && ((k === 'z' && e.shiftKey) || k === 'y')) {
        e.preventDefault();
        doRedo();
      } else if (mod && k === 'z') {
        e.preventDefault();
        doUndo();
      } else if (mod && (k === '=' || k === '+')) {
        e.preventDefault();
        setZoom(zoom * 1.25);
      } else if (mod && k === '-') {
        e.preventDefault();
        setZoom(zoom / 1.25);
      } else if (mod && k === '0') {
        e.preventDefault();
        setZoom(1);
      } else if (!mod && mode === 'single' && (k === 'arrowright' || k === 'pagedown')) {
        goTo(page + 1);
      } else if (!mod && mode === 'single' && (k === 'arrowleft' || k === 'pageup')) {
        goTo(page - 1);
      } else if (mod && k === 'f') {
        e.preventDefault();
        setPanel('search');
      } else if (!mod && !e.altKey) {
        const t = ({ h: 'hand', p: 'pen', l: 'highlighter', u: 'underline', e: 'eraser', n: 'note', s: 'shape', v: 'lasso' } as Record<string, Tool>)[k];
        if (t) setTool(t);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [doUndo, doRedo, zoom, setZoom, mode, page, goTo, setTool]);

  useEffect(() => {
    if (panel) localStorage.setItem('panel', panel);
    else localStorage.removeItem('panel');
  }, [panel]);

  // Reopen where you left off (on any device), then keep the position up to date.
  const restored = useRef(false);
  useEffect(() => {
    restored.current = false;
  }, [pdf.id]);
  useEffect(() => {
    if (restored.current || !doc || !pageCount) return;
    restored.current = true;
    const p = doc.position?.page;
    if (p && p > 1 && p <= pageCount) {
      goTo(p);
      setToast(`Continuing at page ${p}` + (doc.position?.by && doc.position.by !== deviceName() ? ` (from ${doc.position.by})` : ''));
    }
  }, [doc, pageCount, goTo]);
  useEffect(() => {
    if (!restored.current) return;
    const t = window.setTimeout(() => setPosition(page), 1500);
    return () => window.clearTimeout(t);
  }, [page, setPosition]);

  // Bookmarks
  const pageBookmark = doc ? (Object.values(doc.items).find((i) => i.kind === 'bookmark' && !i.deleted && i.page === page) as Bookmark | undefined) : undefined;
  const toggleBookmark = () => {
    if (pageBookmark) {
      pushUndo([pageBookmark]);
      apply([{ ...pageBookmark, deleted: true, updatedAt: Date.now(), device: deviceId() }]);
      return;
    }
    const title = window.prompt('Bookmark name', `Page ${page}`);
    if (title === null) return;
    const b: Bookmark = { kind: 'bookmark', id: newId(), page, title: title.trim() || `Page ${page}`, updatedAt: Date.now(), device: deviceId(), by: deviceName() };
    pushUndo([{ ...b, deleted: true }]);
    apply([b]);
  };

  // Search
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<SearchResult[] | null>(null);
  const [hitRects, setHitRects] = useState<Map<number, [number, number, number, number][]>>(new Map());
  const [searching, setSearching] = useState(false);
  const [activeResult, setActiveResult] = useState(0);
  const runsCache = useRef(new Map<number, TextRun[]>());
  useEffect(() => {
    runsCache.current = new Map();
  }, [pdfDoc]);
  useEffect(() => {
    const q = query.trim();
    if (!pdfDoc || q.length < 2) {
      setResults(null);
      setHitRects(new Map());
      return;
    }
    let cancelled = false;
    const t = window.setTimeout(async () => {
      setSearching(true);
      const found: SearchResult[] = [];
      const rects = new Map<number, [number, number, number, number][]>();
      for (let n = 1; n <= pdfDoc.numPages && !cancelled; n++) {
        let runs = runsCache.current.get(n);
        if (!runs) {
          runs = await loadTextRuns(await pdfDoc.getPage(n));
          runsCache.current.set(n, runs);
        }
        const m = findInRuns(runs, q);
        if (m.length) {
          rects.set(n, m.map((x) => x.rect));
          m.forEach((x, i) => found.push({ page: n, index: i, snippet: x.snippet }));
        }
      }
      if (cancelled) return;
      setResults(found);
      setHitRects(rects);
      setActiveResult(0);
      setSearching(false);
    }, 300);
    return () => {
      cancelled = true;
      window.clearTimeout(t);
      setSearching(false);
    };
  }, [query, pdfDoc]);
  const pickResult = (i: number) => {
    setActiveResult(i);
    const r = results?.[i];
    if (r) goTo(r.page);
  };
  const activeHit = results?.[activeResult] ? { page: results[activeResult].page, index: results[activeResult].index } : null;
  const shownHits = panel === 'search' ? hitRects : undefined;

  const onExport = async () => {
    if (!bytes || !doc) return;
    try {
      const out = await exportAnnotated(bytes, doc);
      const blob = new Blob([out as BlobPart], { type: 'application/pdf' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = pdf.name.replace(/\.pdf$/i, '') + ' (annotated).pdf';
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    } catch (e) {
      onError(e);
    }
  };

  const palette = settings.tool === 'highlighter' ? HL_COLORS : COLORS;
  const inking = settings.tool === 'pen' || settings.tool === 'highlighter' || settings.tool === 'underline';
  const colored = inking || settings.tool === 'shape';
  const [statusText, statusIcon] = STATUS[status];

  const eraserSize = settings.eraserSize ?? ERASER_SIZES[1][0];
  const eraserControls = () => (
    <>
      <div className="seg">
        {ERASER_SIZES.map(([w, label], i) => (
          <button
            key={w}
            className={'icon-btn' + (eraserSize === w ? ' active' : '')}
            onClick={() => setSettings((s) => ({ ...s, eraserSize: w }))}
            title={label}
            aria-label={label}
          >
            <span className="ring" style={{ width: 6 + i * 6, height: 6 + i * 6 }} />
          </button>
        ))}
      </div>
      <button
        className={'chip' + (settings.eraserWhole ? ' on' : '')}
        onClick={() => setSettings((s) => ({ ...s, eraserWhole: !s.eraserWhole }))}
        title={settings.eraserWhole ? 'Erases whole strokes' : 'Erases only the part you rub over'}
        aria-label="Eraser mode"
        aria-pressed={!!settings.eraserWhole}
      >
        {settings.eraserWhole ? 'Whole stroke' : 'Partial'}
      </button>
    </>
  );

  const toolButtons = (onPick?: () => void) =>
    TOOLS.map(([t, icon, label]) => (
      <button
        key={t}
        className={'icon-btn' + (settings.tool === t ? ' active' : '')}
        onClick={() => {
          setTool(t);
          if (t === 'sign' && !savedSignature()) setSigPad(true);
          onPick?.();
        }}
        title={label}
        aria-label={label}
      >
        <Icon name={icon} />
      </button>
    ));

  const swatches = (onPick?: () => void) =>
    palette.map((c) => (
      <button
        key={c}
        className={'swatch' + (settings.color === c ? ' active' : '')}
        style={{ ['--c' as string]: c }}
        onClick={() => {
          setSettings((s) => ({ ...s, color: c }));
          onPick?.();
        }}
        title={c}
        aria-label={'Color ' + c}
      />
    ));

  return (
    <div className="reader">
      <header className="topbar">
        <button className="icon-btn" onClick={onClose} title="Back to files" aria-label="Back to files">
          <Icon name="back" />
        </button>
        <button
          className={'icon-btn' + (panel ? ' active' : '')}
          onClick={() => setPanel((p) => (p ? null : 'contents'))}
          title="Contents, bookmarks, annotations and search (Ctrl+F)"
          aria-label="Toggle side panel"
        >
          <Icon name="panel" />
        </button>
        <div className="doc-title">
          <span className="name">{pdf.name.replace(/\.pdf$/i, '')}</span>
          <span className={'sync ' + status}>
            <Icon name={statusIcon} size={14} />
            {statusText}
            {offlineCopy && ' · offline copy'}
          </span>
        </div>

        <div className="toolbar">
          <div className="seg">{toolButtons()}</div>
          {inking && (
            <>
              <div className="sep" />
              <div className="seg swatches">{swatches()}</div>
              <div className="seg">
                {WIDTHS.map(([w, label], i) => (
                  <button
                    key={w}
                    className={'icon-btn' + (settings.width === w ? ' active' : '')}
                    onClick={() => setSettings((s) => ({ ...s, width: w }))}
                    title={label}
                    aria-label={label}
                  >
                    <span className="dot" style={{ width: 4 + i * 4, height: 4 + i * 4 }} />
                  </button>
                ))}
              </div>
            </>
          )}
          {settings.tool === 'eraser' && (
            <>
              <div className="sep" />
              {eraserControls()}
            </>
          )}
          {settings.tool === 'shape' && (
            <>
              <div className="sep" />
              <div className="seg">
                {SHAPES.map(([k, icon, label]) => (
                  <button
                    key={k}
                    className={'icon-btn' + ((settings.shape ?? 'arrow') === k ? ' active' : '')}
                    onClick={() => setSettings((s) => ({ ...s, shape: k }))}
                    title={label + ' (hold Shift for straight / square)'}
                    aria-label={label}
                  >
                    <Icon name={icon} />
                  </button>
                ))}
              </div>
              <div className="seg swatches">{swatches()}</div>
            </>
          )}
          {settings.tool === 'sign' && (
            <>
              <div className="sep" />
              <button className="btn" onClick={() => setSigPad(true)} title="Draw, type or upload a new signature" aria-label="Change signature">
                <Icon name="edit" size={16} />
                <span className="label">{savedSignature() ? 'Change signature' : 'Create signature'}</span>
              </button>
              <button className="btn primary" onClick={() => setSignDialog(true)} title="Save a copy with signatures burned in" aria-label="Save signed copy">
                <Icon name="download" size={16} />
                <span className="label">Save signed copy</span>
              </button>
            </>
          )}
          {settings.tool === 'pen' && (
            <button
              className={'chip' + (settings.pressure ? ' on' : '')}
              onClick={() => setSettings((s) => ({ ...s, pressure: !s.pressure }))}
              title={settings.pressure ? 'Pressure on: pressing harder draws thicker lines' : 'Pressure off: every line is the chosen size'}
              aria-label="Pencil pressure"
              aria-pressed={!!settings.pressure}
            >
              <Icon name="pressure" size={16} />
              Pressure
            </button>
          )}
          {settings.tool === 'highlighter' && (
            <button
              className={'icon-btn' + (settings.snapText !== false ? ' active' : '')}
              onClick={() => setSettings((s) => ({ ...s, snapText: s.snapText === false }))}
              title="Snap highlights to text"
              aria-label="Snap highlights to text"
            >
              <Icon name="magnet" />
            </button>
          )}
          <div className="sep" />
          <button
            className={'icon-btn' + (settings.penOnly ? ' active' : '')}
            onClick={() => setSettings((s) => ({ ...s, penOnly: !s.penOnly }))}
            title="Pencil only: fingers scroll, only the Pencil draws"
            aria-label="Pencil only"
          >
            <Icon name="pencilOnly" />
          </button>
          <button className="icon-btn" onClick={doUndo} disabled={!undoRef.current.length} title="Undo (Ctrl+Z)" aria-label="Undo">
            <Icon name="undo" />
          </button>
          <button className="icon-btn" onClick={doRedo} disabled={!redoRef.current.length} title="Redo (Ctrl+Y)" aria-label="Redo">
            <Icon name="redo" />
          </button>
        </div>

        <button
          className={'icon-btn' + (commentsOpen ? ' active' : '')}
          onClick={() => setCommentsOpen((o) => !o)}
          title="Comments"
          aria-label="Comments"
        >
          <Icon name="comment" />
        </button>
        <button
          className={'icon-btn' + (pageBookmark ? ' active' : '')}
          onClick={toggleBookmark}
          title={pageBookmark ? 'Remove bookmark from this page' : 'Bookmark this page'}
          aria-label="Bookmark page"
        >
          <Icon name="bookmark" filled={!!pageBookmark} />
        </button>
        <button
          className={'icon-btn star' + (starred ? ' on' : '')}
          onClick={toggleStar}
          title={starred ? 'Remove from favourites' : 'Add to favourites'}
          aria-label="Favourite"
        >
          <Icon name="star" filled={starred} />
        </button>
        <button
          className={'icon-btn' + (settings.showSources ? ' active' : '')}
          onClick={() => setSettings((s) => ({ ...s, showSources: !s.showSources }))}
          title="Show which device made each annotation"
          aria-label="Show annotation sources"
        >
          <Icon name="tag" />
        </button>
        {theme.resolved === 'dark' && (
          <button
            className={'icon-btn' + (darkPages ? ' active' : '')}
            onClick={() => setDarkPages((d) => !d)}
            title="Dark pages (night reading)"
            aria-label="Dark pages"
          >
            <Icon name="invert" />
          </button>
        )}
        <button className="icon-btn" onClick={theme.cycle} title={THEME_LABEL[theme.mode]} aria-label={THEME_LABEL[theme.mode]}>
          <Icon name={THEME_ICON[theme.mode]} />
        </button>
        <button className="btn" onClick={onExport} disabled={!bytes || !doc} title="Download a PDF with annotations baked in" aria-label="Export">
          <Icon name="download" size={18} />
          <span className="label">Export</span>
        </button>
      </header>

      <div className="workspace">
      {panel && doc && (
        <SidePanel
          tab={panel}
          setTab={setPanel}
          onClose={() => setPanel(null)}
          pdf={pdfDoc}
          doc={doc}
          page={page}
          goTo={goTo}
          apply={apply}
          onUndoStack={pushUndo}
          query={query}
          setQuery={setQuery}
          results={results}
          searching={searching}
          activeResult={activeResult}
          pickResult={pickResult}
        />
      )}
      <main className={'stage' + (theme.resolved === 'dark' && darkPages ? ' dark-pages' : '')}>
        {toast && <div className="toast">{toast}</div>}
        {commentChip && (
          <button
            className="comment-chip"
            style={{ left: commentChip.x, top: commentChip.y }}
            onClick={() => openComments(commentChip.id)}
          >
            <Icon name="comment" size={15} /> Comment
          </button>
        )}
        {bytes && doc ? (
          <Viewer
            bytes={bytes}
            doc={doc}
            apply={apply}
            settings={settings}
            zoom={zoom}
            setZoom={setZoom}
            mode={mode}
            setMode={changeMode}
            page={page}
            setPage={setPage}
            jump={jump}
            onPageCount={setPageCount}
            onUndoStack={pushUndo}
            onPalette={(x, y) => setPalette({ x, y })}
            onTurn={(d) => goTo(page + d)}
            onPdf={setPdfDoc}
            hits={shownHits}
            onNeedSignature={() => setSigPad(true)}
            onHighlight={(h, x, y) => setCommentChip({ id: h.id, x, y })}
            onOpenComments={openComments}
            activeHit={panel === 'search' ? activeHit : null}
          />
        ) : (
          <div className="center muted">
            <div className="spinner" />
            Downloading PDF…
          </div>
        )}

        {pageCount > 0 && (
          <div className="floating pager">
            <button className="icon-btn" onClick={() => goTo(page - 1)} disabled={page <= 1} aria-label="Previous page">
              <Icon name="back" size={18} />
            </button>
            <input
              key={page}
              className="page-input"
              defaultValue={page}
              inputMode="numeric"
              onKeyDown={(e) => e.key === 'Enter' && goTo(Number((e.target as HTMLInputElement).value) || page)}
              onBlur={(e) => (e.target.value = String(page))}
              aria-label="Page number"
            />
            <span className="muted">/ {pageCount}</span>
            <button className="icon-btn" onClick={() => goTo(page + 1)} disabled={page >= pageCount} aria-label="Next page">
              <Icon name="next" size={18} />
            </button>
          </div>
        )}

        <div className="floating viewbar">
          <div className="seg">
            {MODES.map(([m, icon, label]) => (
              <button key={m} className={'icon-btn' + (mode === m ? ' active' : '')} onClick={() => changeMode(m)} title={label} aria-label={label}>
                <Icon name={icon} size={18} />
              </button>
            ))}
          </div>
          <div className="sep" />
          <button className="icon-btn" onClick={() => setZoom(zoom / 1.25)} title="Zoom out (Ctrl −)" aria-label="Zoom out">
            <Icon name="zoomOut" size={18} />
          </button>
          <span className="zoom-label">{Math.round(zoom * 100)}%</span>
          <button className="icon-btn" onClick={() => setZoom(zoom * 1.25)} title="Zoom in (Ctrl +)" aria-label="Zoom in">
            <Icon name="zoomIn" size={18} />
          </button>
          <button className="icon-btn" onClick={() => setZoom(1)} disabled={zoom === 1} title="Reset zoom (Ctrl 0)" aria-label="Reset zoom">
            <Icon name="fit" size={18} />
          </button>
        </div>
      </main>
      {commentsOpen && doc && (
        <CommentsPane
          doc={doc}
          apply={apply}
          onUndoStack={pushUndo}
          goTo={goTo}
          onClose={() => setCommentsOpen(false)}
          focusId={focusComment ? focusComment.id + '#' + focusComment.n : null}
          userName={me}
        />
      )}
      </div>

      {sigPad && (
        <SignaturePad
          onCancel={() => setSigPad(false)}
          onDone={() => {
            setSigPad(false);
            setTool('sign');
            setToast('Signature saved. Tap a page to place it.');
          }}
        />
      )}
      {signDialog && bytes && doc && (
        <SignCopyDialog
          pdf={pdf}
          bytes={bytes}
          doc={doc}
          onClose={() => setSignDialog(false)}
          onOpen={onOpenFile}
          onError={onError}
        />
      )}
      {paletteAt && (
        <div className="palette-backdrop" onPointerDown={() => setPalette(null)}>
          <div
            className="palette"
            style={{
              left: Math.min(Math.max(8, paletteAt.x - 140), window.innerWidth - 288),
              top: paletteAt.y + 24 + 170 > window.innerHeight ? paletteAt.y - 190 : paletteAt.y + 24,
            }}
            onPointerDown={(e) => e.stopPropagation()}
          >
            <div className="seg">{toolButtons(() => undefined)}</div>
            {colored && <div className="seg swatches">{swatches(() => setPalette(null))}</div>}
            {settings.tool === 'eraser' && eraserControls()}
            {settings.tool === 'pen' && (
              <button
                className={'chip' + (settings.pressure ? ' on' : '')}
                onClick={() => setSettings((s) => ({ ...s, pressure: !s.pressure }))}
                aria-pressed={!!settings.pressure}
              >
                <Icon name="pressure" size={16} />
                Pressure {settings.pressure ? 'on' : 'off'}
              </button>
            )}
            <div className="seg">
              <button className="btn" onClick={doUndo} disabled={!undoRef.current.length}>
                <Icon name="undo" size={18} /> Undo
              </button>
              <button className="btn" onClick={doRedo} disabled={!redoRef.current.length}>
                <Icon name="redo" size={18} /> Redo
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function SignCopyDialog({
  pdf,
  bytes,
  doc,
  onClose,
  onOpen,
  onError,
}: {
  pdf: DriveItem;
  bytes: ArrayBuffer;
  doc: import('./annotations').AnnotationDoc;
  onClose: () => void;
  onOpen: (id: string) => void;
  onError: (e: unknown) => void;
}) {
  const [includeAll, setIncludeAll] = useState(false);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<DriveItem | null>(null);
  const sigCount = Object.values(doc.items).filter((i) => i.kind === 'signature' && !i.deleted).length;
  const name = pdf.name.replace(/\.pdf$/i, '') + ' (signed).pdf';

  const create = async () => {
    setBusy(true);
    try {
      const items = Object.fromEntries(
        Object.entries(doc.items).filter(([, i]) => !i.deleted && (includeAll ? i.kind !== 'bookmark' : i.kind === 'signature')),
      );
      const out = await exportAnnotated(bytes, { ...doc, items });
      let file: DriveItem;
      try {
        file = await uploadPdf(name, pdf.parents, out);
      } catch (e) {
        if (e instanceof AuthError) throw e;
        file = await uploadPdf(name, undefined, out); // folder not writable: save to My Drive
      }
      setDone(file);
    } catch (e) {
      onError(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" onPointerDown={onClose}>
      <div className="modal" onPointerDown={(e) => e.stopPropagation()}>
        <h3>Save signed copy</h3>
        {done ? (
          <>
            <p>
              Saved <b>{done.name}</b> in Google Drive{pdf.parents ? ', next to the original' : ''}. The original PDF is unchanged.
            </p>
            <div className="modal-actions">
              <div className="spacer" />
              <button className="btn" onClick={onClose}>
                Close
              </button>
              <button className="btn primary" onClick={() => onOpen(done.id)}>
                Open signed copy
              </button>
            </div>
          </>
        ) : (
          <>
            <p>
              Creates <b>{name}</b> in Google Drive with {sigCount === 1 ? 'your signature' : `${sigCount} signatures`} drawn into the page itself, not as an annotation, so it can't
              be moved or deleted in readers like this one, Acrobat or Preview. The original stays as it is.
            </p>
            <label className="check">
              <input type="checkbox" checked={includeAll} onChange={(e) => setIncludeAll(e.target.checked)} />
              <span>Also burn in my other annotations (ink, highlights, notes, shapes)</span>
            </label>
            <p className="notice">
              Burned-in signatures can't be removed as an annotation, but anyone with a full PDF editor can still change any PDF. For legally binding, tamper-evident signing you'd
              need a certificate-based digital signature, which I can add later.
            </p>
            <div className="modal-actions">
              <div className="spacer" />
              <button className="btn" onClick={onClose}>
                Cancel
              </button>
              <button className="btn primary" onClick={create} disabled={busy || sigCount === 0}>
                {busy ? 'Saving…' : sigCount === 0 ? 'Place a signature first' : 'Save signed copy'}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
