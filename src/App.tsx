import { useCallback, useEffect, useState } from 'react';
import { clientIdConfigured, consumeRedirect, getToken, hasSignedInBefore, signIn, signOut } from './auth';
import type { DriveItem } from './drive';
import { AuthError, FOLDER_MIME, getMeta, listComputers, listFolder, listStarred, markViewed, searchPdfs, setStarred } from './drive';
import { deviceName, setDeviceName } from './annotations';
import { THEME_LABEL, useTheme } from './theme';
import { cachedMeta, rememberMeta } from './offline';
import Reader from './Reader';
import { Icon } from './icons';

const redirectError = consumeRedirect();

interface Crumb {
  id: string;
  name: string;
}

const COMPUTERS = '__computers';
const STARRED = '__starred';
const RECENT = '__recent';

function openCounts(): Record<string, number> {
  return loadJSON<Record<string, number>>('openCounts', {});
}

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
    const counts = openCounts();
    counts[openId] = (counts[openId] ?? 0) + 1;
    localStorage.setItem('openCounts', JSON.stringify(counts));
    void markViewed(openId).catch(() => {});
    getMeta(openId).then(
      (m) => {
        rememberMeta(m);
        setOpen(m);
      },
      (e) => {
        const cached = cachedMeta(openId);
        if (cached && !(e instanceof AuthError)) return setOpen(cached); // offline: use the cached copy
        setOpenId(null);
        onError(e);
      },
    );
  }, [openId, onError]);

  if (openId && open) return <Reader key={open.id} pdf={open} onClose={() => setOpenId(null)} onError={onError} onOpenFile={setOpenId} />;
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

  const [offline, setOffline] = useState(false);
  useEffect(() => {
    setItems(null);
    const key = 'list:' + current.id;
    const load: Promise<DriveItem[]> =
      current.id === COMPUTERS
        ? listComputers()
        : current.id === RECENT
          ? searchPdfs('')
          : current.id === STARRED
            ? listStarred().then((list) => {
                const c = openCounts();
                return [...list].sort((a, b) => (c[b.id] ?? 0) - (c[a.id] ?? 0));
              })
            : listFolder(current.id);
    load.then(
      (list) => {
        setOffline(false);
        setItems(list);
        try {
          localStorage.setItem(key, JSON.stringify(list.slice(0, 300)));
        } catch {
          /* ignore */
        }
      },
      (e) => {
        const cached = localStorage.getItem(key);
        if (cached && !(e instanceof AuthError)) {
          setOffline(true);
          setItems(JSON.parse(cached));
        } else onError(e);
      },
    );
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
  const isVirtual = current.id === COMPUTERS || current.id === STARRED || current.id === RECENT;
  const theme = useTheme();
  const [devName, setDevName] = useState(deviceName());
  const [stars, setStars] = useState<Record<string, boolean>>({});
  const isStarred = (f: DriveItem) => stars[f.id] ?? !!f.starred;
  const toggleStar = (f: DriveItem) => {
    const next = !isStarred(f);
    setStars((m) => ({ ...m, [f.id]: next }));
    setStarred(f.id, next).catch((e) => {
      setStars((m) => ({ ...m, [f.id]: !next }));
      onError(e);
    });
  };
  const nav = (id: string, name: string, icon: Parameters<typeof Icon>[0]['name']) => (
    <button className={'nav' + (path[0]?.id === id && !search ? ' active' : '')} onClick={() => goTo([{ id, name }])}>
      <Icon name={icon} size={18} /> {name}
    </button>
  );
  return (
    <div className="browser">
      <aside className="sidebar">
        <div className="brand">
          <span className="logo small">
            <Icon name="highlighter" size={18} />
          </span>
          PDF Annotator
        </div>
        {nav(STARRED, 'Starred', 'star')}
        {nav(RECENT, 'Recent', 'clock')}
        <div className="nav-sep" />
        {nav('root', 'My Drive', 'drive')}
        {nav(COMPUTERS, 'Computers', 'monitor')}
        {home.length > 0 && (
          <button className={'nav' + (isHome && !search ? ' active' : '')} onClick={() => goTo(home)}>
            <Icon name="folder" size={18} /> {home[home.length - 1].name}
          </button>
        )}
        <div className="spacer" />
        <button
          className="nav"
          title="Name shown on annotations made on this device"
          onClick={() => {
            const n = window.prompt('Name for this device (shown on its annotations)', devName);
            if (n && n.trim()) {
              setDeviceName(n);
              setDevName(deviceName());
            }
          }}
        >
          <Icon name="edit" size={18} /> This device: {devName}
        </button>
        <button className="nav" onClick={theme.cycle} title={THEME_LABEL[theme.mode]}>
          <Icon name={theme.mode === 'system' ? 'auto' : theme.mode === 'dark' ? 'moon' : 'sun'} size={18} /> {THEME_LABEL[theme.mode].replace('Theme: ', 'Theme: ')}
        </button>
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
          {!isVirtual && (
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
        {offline && <div className="offline-note">Offline: showing the last saved list. PDFs you opened before still open.</div>}
        {!shown && (
          <div className="center muted">
            <div className="spinner" />
            {isComputers && !search ? 'Finding your computers…' : 'Loading…'}
          </div>
        )}
        {shown && shown.length === 0 && (
          <div className="center muted">
            {results
              ? 'No PDFs match your search.'
              : current.id === STARRED
                ? 'No favourites yet. Tap the ☆ next to a PDF to add it here.'
                : 'No folders or PDFs here.'}
          </div>
        )}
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
                {!folder && (
                  <button
                    className={'icon-btn star' + (isStarred(f) ? ' on' : '')}
                    onClick={() => toggleStar(f)}
                    title={isStarred(f) ? 'Remove from favourites' : 'Add to favourites'}
                    aria-label="Favourite"
                  >
                    <Icon name="star" size={18} filled={isStarred(f)} />
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      </section>
    </div>
  );
}

