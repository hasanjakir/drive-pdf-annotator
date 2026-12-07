import { useCallback, useEffect, useState } from 'react';
import { clientIdConfigured, consumeRedirect, getToken, hasSignedInBefore, signIn, signOut } from './auth';
import type { DriveItem } from './drive';
import { AuthError, FOLDER_MIME, getMeta, listComputers, listFolder, searchPdfs } from './drive';
import Reader from './Reader';
import { Icon } from './icons';

const redirectError = consumeRedirect();

interface Crumb {
  id: string;
  name: string;
}

const COMPUTERS = '__computers';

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
      <div className="center">
        <div className="card welcome">
          <div className="logo">
            <Icon name="highlighter" size={30} />
          </div>
          <h1>PDF Annotator</h1>
          <p className="muted">Read and annotate the PDFs in your Google Drive. Your notes sync between your laptop and iPad.</p>
          <button className="btn primary big" onClick={() => signIn(false)}>
            Sign in with Google
          </button>
          {redirectError && <p className="muted">Sign-in didn't complete ({redirectError}). Try again.</p>}
        </div>
      </div>
    );
  }

  return (
    <>
      {authExpired && (
        <div className="banner">
          Your Google session expired. Unsaved annotations are kept on this device.
          <button className="btn primary" onClick={() => signIn()}>
            Reconnect
          </button>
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
  if (openId)
    return (
      <div className="center muted">
        <div className="spinner" />
        Loading…
      </div>
    );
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

  const isComputers = current.id === COMPUTERS;
  return (
    <div className="browser">
      <aside className="sidebar">
        <div className="brand">
          <span className="logo small">
            <Icon name="highlighter" size={18} />
          </span>
          PDF Annotator
        </div>
        <button className={'nav' + (path[0]?.id === 'root' && !search ? ' active' : '')} onClick={() => goTo([{ id: 'root', name: 'My Drive' }])}>
          <Icon name="drive" size={18} /> My Drive
        </button>
        <button className={'nav' + (path[0]?.id === COMPUTERS && !search ? ' active' : '')} onClick={() => goTo([{ id: COMPUTERS, name: 'Computers' }])}>
          <Icon name="monitor" size={18} /> Computers
        </button>
        {home.length > 0 && (
          <button className={'nav' + (isHome && !search ? ' active' : '')} onClick={() => goTo(home)}>
            <Icon name="star" size={18} /> {home[home.length - 1].name}
          </button>
        )}
        <div className="spacer" />
        <button className="nav" onClick={onSignOut}>
          <Icon name="logout" size={18} /> Sign out
        </button>
      </aside>
      <section className="files-pane">
        <header className="files-head">
          <div className="crumbs">
            {path.map((c, i) => (
              <span key={c.id + i}>
                {i > 0 && <span className="crumb-sep">›</span>}
                <button className="crumb" onClick={() => goTo(path.slice(0, i + 1))}>
                  {c.name}
                </button>
              </span>
            ))}
          </div>
          <label className="search">
            <Icon name="search" size={16} />
            <input type="search" placeholder="Search all PDFs" value={search} onChange={(e) => setSearch(e.target.value)} />
          </label>
          {!isComputers && (
            <button
              className={'btn' + (isHome ? ' on' : '')}
              onClick={() => {
                localStorage.setItem('homePath', JSON.stringify(path));
                setPath([...path]);
              }}
              disabled={isHome}
              title="Open this folder when the app starts"
            >
              <Icon name="star" size={16} />
              <span className="label">{isHome ? 'Home folder' : 'Set as home'}</span>
            </button>
          )}
        </header>
        {!shown && (
          <div className="center muted">
            <div className="spinner" />
            {isComputers && !search ? 'Finding your computers…' : 'Loading…'}
          </div>
        )}
        {shown && shown.length === 0 && <div className="center muted">{results ? 'No PDFs match your search.' : 'No folders or PDFs here.'}</div>}
        <ul className="files">
          {shown?.map((f) => {
            const folder = f.mimeType === FOLDER_MIME;
            return (
              <li key={f.id}>
                <button onClick={() => (folder ? goTo([...path, { id: f.id, name: f.name }]) : onOpen(f))}>
                  <span className={'ficon ' + (folder ? (isComputers ? 'pc' : 'folder') : 'pdf')}>
                    <Icon name={folder ? (isComputers ? 'monitor' : 'folder') : 'file'} size={20} />
                  </span>
                  <span className="name">{f.name}</span>
                  {f.modifiedTime && <span className="muted date">{new Date(f.modifiedTime).toLocaleDateString()}</span>}
                </button>
              </li>
            );
          })}
        </ul>
      </section>
    </div>
  );
}

