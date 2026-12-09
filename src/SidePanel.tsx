import { useEffect, useRef, useState } from 'react';
import type { PDFDocumentProxy } from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { AnnotationDoc, Bookmark, Item } from './annotations';
import { deviceColor, deviceId } from './annotations';
import { Icon } from './icons';
import type { IconName } from './icons';

export type PanelTab = 'contents' | 'bookmarks' | 'annotations' | 'search';

export interface SearchResult {
  page: number;
  index: number;
  snippet: string;
}

interface OutlineNode {
  title: string;
  page: number | null;
  items: OutlineNode[];
}

interface Props {
  tab: PanelTab;
  setTab: (t: PanelTab) => void;
  onClose: () => void;
  pdf: PDFDocumentProxy | null;
  doc: AnnotationDoc;
  page: number;
  goTo: (p: number) => void;
  apply: (items: Item[]) => void;
  onUndoStack: (items: Item[]) => void;
  query: string;
  setQuery: (q: string) => void;
  results: SearchResult[] | null;
  searching: boolean;
  activeResult: number;
  pickResult: (i: number) => void;
}

const TABS: [PanelTab, IconName, string][] = [
  ['contents', 'toc', 'Contents'],
  ['bookmarks', 'bookmark', 'Bookmarks'],
  ['annotations', 'list', 'Annotations'],
  ['search', 'search', 'Search'],
];

const KIND_LABEL: Record<string, string> = { stroke: 'Ink', highlight: 'Highlight', note: 'Note', shape: 'Shape' };

export default function SidePanel(p: Props) {
  const searchInput = useRef<HTMLInputElement>(null);
  const [width, setWidth] = useState(() => Number(localStorage.getItem('panelWidth')) || 320);
  const resize = useRef<{ x: number; w: number } | null>(null);
  useEffect(() => localStorage.setItem('panelWidth', String(Math.round(width))), [width]);
  useEffect(() => {
    if (p.tab === 'search') searchInput.current?.focus();
  }, [p.tab]);

  const remove = (it: Item) => {
    p.onUndoStack([it]);
    p.apply([{ ...it, deleted: true, updatedAt: Date.now(), device: deviceId() } as Item]);
  };

  const live = Object.values(p.doc.items).filter((i) => !i.deleted);
  const bookmarks = live.filter((i): i is Bookmark => i.kind === 'bookmark').sort((a, b) => a.page - b.page);
  const annotations = live.filter((i) => i.kind !== 'bookmark' && i.kind !== 'comment').sort((a, b) => a.page - b.page || a.updatedAt - b.updatedAt);

  return (
    <aside className="side-panel" style={{ width }}>
      <div
        className="side-resize"
        title="Drag to resize"
        onPointerDown={(e) => {
          (e.currentTarget as Element).setPointerCapture(e.pointerId);
          resize.current = { x: e.clientX, w: width };
        }}
        onPointerMove={(e) => {
          if (!resize.current) return;
          setWidth(Math.min(window.innerWidth * 0.8, Math.max(220, resize.current.w + e.clientX - resize.current.x)));
        }}
        onPointerUp={() => (resize.current = null)}
        onPointerCancel={() => (resize.current = null)}
        onDoubleClick={() => setWidth((w) => (w < 450 ? 520 : 320))}
      />
      <div className="side-tabs">
        {TABS.map(([t, icon, label]) => (
          <button key={t} className={'icon-btn' + (p.tab === t ? ' active' : '')} onClick={() => p.setTab(t)} title={label} aria-label={label}>
            <Icon name={icon} size={18} />
          </button>
        ))}
        <div className="spacer" />
        <button className="icon-btn" onClick={p.onClose} title="Close panel" aria-label="Close panel">
          <Icon name="close" size={18} />
        </button>
      </div>
      <div className="side-title">{TABS.find((t) => t[0] === p.tab)![2]}</div>
      <div className="side-body">
        {p.tab === 'contents' && <Outline pdf={p.pdf} goTo={p.goTo} page={p.page} />}

        {p.tab === 'bookmarks' &&
          (bookmarks.length ? (
            <ul className="side-list">
              {bookmarks.map((b) => (
                <li key={b.id} className={b.page === p.page ? 'current' : ''}>
                  <button className="row" onClick={() => p.goTo(b.page)}>
                    <Icon name="bookmark" size={16} />
                    <span className="grow">{b.title}</span>
                    <span className="muted">p. {b.page}</span>
                  </button>
                  <button className="icon-btn small" onClick={() => remove(b)} title="Remove bookmark" aria-label="Remove bookmark">
                    <Icon name="trash" size={15} />
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="side-empty">No bookmarks yet. Use the bookmark button in the toolbar to mark the current page.</p>
          ))}

        {p.tab === 'annotations' &&
          (annotations.length ? (
            <ul className="side-list">
              {annotations.map((a) => (
                <li key={a.id}>
                  <button className="row" onClick={() => p.goTo(a.page)}>
                    <span className="swatch-dot" style={{ background: 'color' in a ? a.color : '#fab005' }} />
                    <span className="grow">
                      <span className="kind">{a.kind === 'shape' ? a.shape[0].toUpperCase() + a.shape.slice(1) : a.kind === 'highlight' && a.style === 'underline' ? 'Underline' : KIND_LABEL[a.kind]}</span>
                      {a.kind === 'note' && <span className="snippet">{a.text}</span>}
                      <span className="meta">
                        p. {a.page}
                        {a.by && (
                          <>
                            {' · '}
                            <span style={{ color: deviceColor(a.by) }}>{a.by}</span>
                          </>
                        )}
                        {' · '}
                        {new Date(a.updatedAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}
                      </span>
                    </span>
                  </button>
                  <button className="icon-btn small" onClick={() => remove(a)} title="Delete" aria-label="Delete annotation">
                    <Icon name="trash" size={15} />
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="side-empty">No annotations in this PDF yet.</p>
          ))}

        {p.tab === 'search' && (
          <>
            <label className="search wide">
              <Icon name="search" size={16} />
              <input
                ref={searchInput}
                type="search"
                placeholder="Find in this PDF"
                value={p.query}
                onChange={(e) => p.setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && p.results?.length) p.pickResult((p.activeResult + (e.shiftKey ? -1 : 1) + p.results.length) % p.results.length);
                }}
              />
            </label>
            {p.searching && <p className="side-empty">Searching…</p>}
            {p.results && !p.searching && (
              <p className="side-count">
                {p.results.length ? `${p.results.length} match${p.results.length === 1 ? '' : 'es'} · Enter for next` : 'No matches'}
              </p>
            )}
            <ul className="side-list">
              {p.results?.slice(0, 500).map((r, i) => (
                <li key={i} className={i === p.activeResult ? 'current' : ''}>
                  <button className="row" onClick={() => p.pickResult(i)}>
                    <span className="grow snippet">{r.snippet}</span>
                    <span className="muted">p. {r.page}</span>
                  </button>
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
    </aside>
  );
}

function Outline({ pdf, goTo, page }: { pdf: PDFDocumentProxy | null; goTo: (p: number) => void; page: number }) {
  const [nodes, setNodes] = useState<OutlineNode[] | null>(null);
  useEffect(() => {
    if (!pdf) return;
    let cancelled = false;
    const resolve = async (items: Awaited<ReturnType<PDFDocumentProxy['getOutline']>>): Promise<OutlineNode[]> =>
      Promise.all(
        (items ?? []).map(async (it) => {
          let pg: number | null = null;
          try {
            const dest = typeof it.dest === 'string' ? await pdf.getDestination(it.dest) : it.dest;
            const ref = dest?.[0];
            if (typeof ref === 'number') pg = ref + 1;
            else if (ref) pg = (await pdf.getPageIndex(ref)) + 1;
          } catch {
            /* unresolvable destination */
          }
          return { title: it.title.replace(/\s+/g, " ").trim(), page: pg, items: await resolve(it.items) };
        }),
      );
    pdf
      .getOutline()
      .then(resolve)
      .then((n) => !cancelled && setNodes(n))
      .catch(() => !cancelled && setNodes([]));
    return () => {
      cancelled = true;
    };
  }, [pdf]);

  if (!nodes) return <p className="side-empty">Loading…</p>;
  if (!nodes.length) return <p className="side-empty">This PDF has no table of contents. Bookmarks work for any PDF.</p>;
  return (
    <ul className="toc">
      {nodes.map((n, i) => (
        <TocNode key={i} node={n} depth={0} goTo={goTo} page={page} />
      ))}
    </ul>
  );
}

function TocNode({ node, depth, goTo, page }: { node: OutlineNode; depth: number; goTo: (p: number) => void; page: number }) {
  const [open, setOpen] = useState(depth === 0 && node.items.length <= 12);
  const hasKids = node.items.length > 0;
  return (
    <li>
      <div className={'toc-row' + (node.page === page ? ' here' : '')} style={{ paddingLeft: 4 + depth * 16 }}>
        <button
          className={'toc-toggle' + (hasKids ? '' : ' empty')}
          onClick={() => hasKids && setOpen(!open)}
          aria-label={open ? 'Collapse' : 'Expand'}
          tabIndex={hasKids ? 0 : -1}
        >
          {hasKids && <span className={'chev' + (open ? ' open' : '')}>›</span>}
        </button>
        <button className="toc-title" onClick={() => (node.page ? goTo(node.page) : hasKids && setOpen(!open))} title={node.title}>
          {node.title}
        </button>
        {node.page && <span className="toc-page">{node.page}</span>}
      </div>
      {hasKids && open && (
        <ul className="toc">
          {node.items.map((c, i) => (
            <TocNode key={i} node={c} depth={depth + 1} goTo={goTo} page={page} />
          ))}
        </ul>
      )}
    </li>
  );
}
