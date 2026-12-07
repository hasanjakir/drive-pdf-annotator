import { useCallback, useEffect, useRef, useState } from 'react';
import { clientIdConfigured, consumeRedirect, getToken, hasSignedInBefore, signIn, signOut } from './auth';
import type { DriveItem } from './drive';
import { AuthError, FOLDER_MIME, download, getMeta, listComputers, listFolder, searchPdfs } from './drive';
import type { Item, Tool } from './annotations';
import { deviceId } from './annotations';
import { useAnnotationSync } from './useAnnotationSync';
import type { SyncStatus } from './useAnnotationSync';
import Viewer from './Viewer';
import type { PenSettings } from './Viewer';
import { exportAnnotated } from './exportPdf';

const redirectError = consumeRedirect();

interface Crumb {
  id: string;
  name: string;
}

const COMPUTERS = '__computers';
const COLORS = ['#111111', '#d92b2b', '#1f5fd6', '#1a8a3a', '#f2c200', '#ff7ab8'];
const HL_COLORS = ['#ffe14d', '#7dff7a', '#7ad7ff', '#ff9ad5'];

function loadJSON<T>(key: string, fallback: T): T {
  try {
    const v = localStorage.getItem(key);
    return v ? (JSON.parse(v) as T) : fallback;
  } catch {
    return fallback;
  }
}

export default function App() {
  const [token, setToken] = useState(getToken());
  const [authExpired, setAuthExpired] = useState(false);

  // Try a silent sign-in when we have been here before.
  useEffect(() => {
    if (!token && !redirectError && hasSignedInBefore() && clientIdConfigured()) signIn(true);
  }, [token]);

  const onError = useCallback((e: unknown) => {
    if (e instanceof AuthError) setAuthExpired(true);
    else alert(String(e));
  }, []);

  if (!clientIdConfigured()) {
    return (
      <div className="center card">
        <h2>Setup needed</h2>
        <p>
          Set <code>VITE_GOOGLE_CLIENT_ID</code> in a <code>.env</code> file (see README) and rebuild.
        </p>
      </div>
    );
  }

  if (!token) {
    return (
      <div className="center card">
        <h1>Drive PDF Annotator</h1>
        <p>Read and annotate PDFs in your Google Drive. Annotations sync between your devices.</p>
        <button className="primary" onClick={() => signIn(false)}>
          Sign in with Google
        </button>
        {redirectError && <p className="muted">Sign-in didn't complete ({redirectError}). Try again.</p>}
      </div>
    );
  }

  return (
    <>
      {authExpired && (
        <div className="banner">
          Your Google session expired. Unsaved annotations are kept on this device.
          <button onClick={() => signIn()}>Reconnect</button>
        </div>
      )}
      <Main
        onError={onError}
        onSignOut={() => {
          signOut();
          setToken(null);
        }}
      />
    </>
  );
}

function Main({ onError, onSignOut }: { onError: (e: unknown) => void; onSignOut: () => void }) {
  const [open, setOpen] = useState<DriveItem | null>(null);
  const [openId, setOpenId] = useState<string | null>(localStorage.getItem('lastOpen'));

  useEffect(() => {
    if (!openId) {
      setOpen(null);
      localStorage.removeItem('lastOpen');
      return;
    }
    localStorage.setItem('lastOpen', openId);
    getMeta(openId).then(setOpen, (e) => {
      setOpenId(null);
      onError(e);
    });
  }, [openId, onError]);

  if (openId && open) return <Reader pdf={open} onClose={() => setOpenId(null)} onError={onError} />;
  if (openId) return <div className="center">Loading…</div>;
  return <Browser onOpen={(f) => setOpenId(f.id)} onError={onError} onSignOut={onSignOut} />;
}

function Browser({ onOpen, onError, onSignOut }: { onOpen: (f: DriveItem) => void; onError: (e: unknown) => void; onSignOut: () => void }) {
  const [path, setPath] = useState<Crumb[]>(() => loadJSON('homePath', [{ id: 'root', name: 'My Drive' }]));
  const [items, setItems] = useState<DriveItem[] | null>(null);
  const [search, setSearch] = useState('');
  const [results, setResults] = useState<DriveItem[] | null>(null);
  const current = path[path.length - 1];

  useEffect(() => {
    setItems(null);
    if (current.id === COMPUTERS) listComputers().then(setItems, onError);
    else listFolder(current.id).then(setItems, onError);
  }, [current.id, onError]);

  useEffect(() => {
    const text = search.trim();
    if (!text) {
      setResults(null);
      return;
    }
    let stale = false;
    const t = window.setTimeout(() => {
      searchPdfs(text).then((r) => !stale && setResults(r), onError);
    }, 350);
    return () => {
      stale = true;
      window.clearTimeout(t);
    };
  }, [search, onError]);

  const goTo = (crumbs: Crumb[]) => {
    setSearch('');
    setPath(crumbs);
  };
  const shown = results ?? items;

  const home = loadJSON<Crumb[]>('homePath', []);
  const isHome = home.length > 0 && home[home.length - 1].id === current.id;

  return (
    <div className="browser">
      <header className="bar">
        <div className="crumbs">
          {path.map((c, i) => (
            <span key={c.id}>
              {i > 0 && ' / '}
              <button className="link" onClick={() => goTo(path.slice(0, i + 1))}>
                {c.name}
              </button>
            </span>
          ))}
        </div>
        <div className="spacer" />
        <button onClick={() => goTo([{ id: 'root', name: 'My Drive' }])} disabled={current.id === 'root'}>
          🗂️ My Drive
        </button>
        <button onClick={() => goTo([{ id: COMPUTERS, name: 'Computers' }])} disabled={current.id === COMPUTERS}>
          💻 Computers
        </button>
        <input
          className="search"
          type="search"
          placeholder="Search all PDFs"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <button onClick={() => {
            localStorage.setItem('homePath', JSON.stringify(path));
            setPath([...path]);
          }} disabled={isHome}>
          {isHome ? '★ Home folder' : '☆ Set as home folder'}
        </button>
        <button onClick={onSignOut}>Sign out</button>
      </header>
      {!shown && <div className="center">{current.id === COMPUTERS && !search ? 'Finding your computers…' : 'Loading…'}</div>}
      {shown && shown.length === 0 && (
        <div className="center muted">{results ? 'No PDFs match your search.' : 'No folders or PDFs here.'}</div>
      )}
      <ul className="files">
        {shown?.map((f) => (
          <li key={f.id}>
            <button
              onClick={() => (f.mimeType === FOLDER_MIME ? goTo([...path, { id: f.id, name: f.name }]) : onOpen(f))}
            >
              <span className="icon">{f.mimeType === FOLDER_MIME ? '📁' : '📄'}</span>
              <span className="name">{f.name}</span>
              {f.modifiedTime && <span className="muted">{new Date(f.modifiedTime).toLocaleDateString()}</span>}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

const STATUS_TEXT: Record<SyncStatus, string> = {
  loading: 'Loading…',
  synced: 'Synced',
  pending: 'Unsaved…',
  saving: 'Saving…',
  offline: 'Offline, will retry',
  auth: 'Sign-in needed',
};

function Reader({ pdf, onClose, onError }: { pdf: DriveItem; onClose: () => void; onError: (e: unknown) => void }) {
  const [bytes, setBytes] = useState<ArrayBuffer | null>(null);
  const { doc, status, apply } = useAnnotationSync(pdf);
  const [settings, setSettings] = useState<PenSettings>(() =>
    loadJSON('pen', { tool: 'pen', color: COLORS[0], width: 0.0025, penOnly: false }),
  );
  const [zoom, setZoom] = useState(1);
  // Undo/redo stacks hold the previous versions of the items an action changed.
  const undoRef = useRef<Item[][]>([]);
  const redoRef = useRef<Item[][]>([]);
  const [, setHistoryTick] = useState(0);
  const bump = () => setHistoryTick((t) => t + 1);
  const [paletteAt, setPalette] = useState<{ x: number; y: number } | null>(null);

  useEffect(() => {
    localStorage.setItem('pen', JSON.stringify(settings));
  }, [settings]);

  useEffect(() => {
    setBytes(null);
    download(pdf.id).then(setBytes, onError);
  }, [pdf.id, onError]);

  useEffect(() => {
    if (status === 'auth') onError(new AuthError('expired'));
  }, [status, onError]);

  const pushUndo = useCallback((items: Item[]) => {
    undoRef.current = [...undoRef.current.slice(-199), items];
    redoRef.current = [];
    bump();
  }, []);

  const step = useCallback(
    (from: React.RefObject<Item[][]>, to: React.RefObject<Item[][]>) => {
      const last = from.current.pop();
      if (!last || !doc) return;
      // Remember the current versions so the step can be reversed.
      to.current.push(last.map((it) => doc.items[it.id] ?? { ...it, deleted: true }));
      apply(last.map((it) => ({ ...it, updatedAt: Date.now(), device: deviceId() })));
      bump();
    },
    [doc, apply],
  );
  const doUndo = useCallback(() => step(undoRef, redoRef), [step]);
  const doRedo = useCallback(() => step(redoRef, undoRef), [step]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      const k = e.key.toLowerCase();
      if ((k === 'z' && e.shiftKey) || k === 'y') {
        e.preventDefault();
        doRedo();
      } else if (k === 'z') {
        e.preventDefault();
        doUndo();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [doUndo, doRedo]);

  const setTool = (tool: Tool) =>
    setSettings((s) => ({
      ...s,
      tool,
      color:
        tool === 'highlighter' && !HL_COLORS.includes(s.color)
          ? HL_COLORS[0]
          : tool === 'pen' && !COLORS.includes(s.color)
            ? COLORS[0]
            : s.color,
    }));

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
  const tools: [Tool, string, string][] = [
    ['hand', '✋', 'Scroll / read'],
    ['pen', '✒️', 'Pen'],
    ['highlighter', '🖍️', 'Highlighter'],
    ['eraser', '🧽', 'Eraser'],
    ['note', '📝', 'Text note'],
  ];

  return (
    <div className="reader">
      <header className="bar">
        <button onClick={onClose} title="Back to files">
          ←
        </button>
        <span className="title">{pdf.name}</span>
        <div className="spacer" />
        {tools.map(([t, icon, label]) => (
          <button key={t} className={settings.tool === t ? 'active' : ''} onClick={() => setTool(t)} title={label}>
            {icon}
          </button>
        ))}
        {(settings.tool === 'pen' || settings.tool === 'highlighter') && (
          <>
            {palette.map((c) => (
              <button
                key={c}
                className={'swatch' + (settings.color === c ? ' active' : '')}
                style={{ background: c }}
                onClick={() => setSettings((s) => ({ ...s, color: c }))}
                title={c}
              />
            ))}
            <select
              value={settings.width}
              onChange={(e) => setSettings((s) => ({ ...s, width: Number(e.target.value) }))}
              title="Thickness"
            >
              <option value={0.0012}>Fine</option>
              <option value={0.0025}>Medium</option>
              <option value={0.005}>Bold</option>
            </select>
          </>
        )}
        {settings.tool === 'highlighter' && (
          <label className="toggle" title="Highlights cover the text under your stroke">
            <input
              type="checkbox"
              checked={settings.snapText !== false}
              onChange={(e) => setSettings((s) => ({ ...s, snapText: e.target.checked }))}
            />
            Snap to text
          </label>
        )}
        <label className="toggle" title="When on, fingers scroll and only a pen/Apple Pencil draws">
          <input type="checkbox" checked={settings.penOnly} onChange={(e) => setSettings((s) => ({ ...s, penOnly: e.target.checked }))} />
          Pencil only
        </label>
        <button onClick={doUndo} disabled={!undoRef.current.length} title="Undo (Ctrl+Z)">
          ↶
        </button>
        <button onClick={doRedo} disabled={!redoRef.current.length} title="Redo (Ctrl+Y)">
          ↷
        </button>
        <button onClick={() => setZoom((z) => Math.max(0.5, z - 0.25))}>−</button>
        <span className="muted">{Math.round(zoom * 100)}%</span>
        <button onClick={() => setZoom((z) => Math.min(4, z + 0.25))}>+</button>
        <button onClick={onExport} disabled={!bytes || !doc} title="Download a PDF with annotations baked in">
          ⤓ Export
        </button>
        <span className={'status ' + status}>{STATUS_TEXT[status]}</span>
      </header>
      {paletteAt && (
        <div className="palette-backdrop" onPointerDown={() => setPalette(null)}>
          <div
            className="palette"
            style={{
              left: Math.min(Math.max(8, paletteAt.x - 150), window.innerWidth - 308),
              top: paletteAt.y + 24 + 150 > window.innerHeight ? paletteAt.y - 150 : paletteAt.y + 24,
            }}
            onPointerDown={(e) => e.stopPropagation()}
          >
            <div className="row">
              {tools.map(([t, icon, label]) => (
                <button
                  key={t}
                  className={settings.tool === t ? 'active' : ''}
                  onClick={() => {
                    setTool(t);
                    if (t !== 'pen' && t !== 'highlighter') setPalette(null);
                  }}
                  title={label}
                >
                  {icon}
                </button>
              ))}
            </div>
            {(settings.tool === 'pen' || settings.tool === 'highlighter') && (
              <div className="row">
                {(settings.tool === 'highlighter' ? HL_COLORS : COLORS).map((c) => (
                  <button
                    key={c}
                    className={'swatch' + (settings.color === c ? ' active' : '')}
                    style={{ background: c }}
                    onClick={() => {
                      setSettings((s) => ({ ...s, color: c }));
                      setPalette(null);
                    }}
                  />
                ))}
              </div>
            )}
            <div className="row">
              <button onClick={doUndo} disabled={!undoRef.current.length}>
                ↶ Undo
              </button>
              <button onClick={doRedo} disabled={!redoRef.current.length}>
                ↷ Redo
              </button>
            </div>
          </div>
        </div>
      )}
      {bytes && doc ? (
        <Viewer
          bytes={bytes}
          doc={doc}
          apply={apply}
          settings={settings}
          zoom={zoom}
          onUndoStack={pushUndo}
          onPalette={(x, y) => setPalette({ x, y })}
        />
      ) : (
        <div className="center">Downloading PDF…</div>
      )}
    </div>
  );
}
