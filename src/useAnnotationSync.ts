import { useCallback, useEffect, useRef, useState } from 'react';
import type { AnnotationDoc, Item } from './annotations';
import { deviceId, deviceName, emptyDoc, hasNewerThan, merge, parseDoc } from './annotations';
import type { DriveItem } from './drive';
import { AuthError, createSidecar, downloadText, findSidecar, getMeta, updateSidecar } from './drive';

export type SyncStatus = 'loading' | 'synced' | 'pending' | 'saving' | 'offline' | 'auth';

const SAVE_DELAY_MS = 1500;
const POLL_MS = 4000;
const RETRY_MS = 10000;

function cacheKey(pdfId: string) {
  return 'annot:' + pdfId;
}

/**
 * Keeps an annotation document in sync with its sidecar JSON on Google Drive.
 * Local edits are cached in localStorage immediately, saved to Drive shortly
 * after, and remote changes are polled and merged while the file is open.
 */
export function useAnnotationSync(pdf: DriveItem | null) {
  const [doc, setDoc] = useState<AnnotationDoc | null>(null);
  const [status, setStatus] = useState<SyncStatus>('loading');
  const [lastSync, setLastSync] = useState<number | null>(null);
  /** Latest batch of changes received from another device. */
  const [incoming, setIncoming] = useState<{ count: number; from: string; at: number } | null>(null);

  const docRef = useRef<AnnotationDoc | null>(null);
  const sidecarRef = useRef<DriveItem | null>(null);
  const versionRef = useRef<string | null>(null);
  const dirtyRef = useRef(false);
  const busyRef = useRef(false);
  const timerRef = useRef<number | null>(null);
  const pdfRef = useRef<DriveItem | null>(pdf);
  const loadedRef = useRef(false);
  const saveRef = useRef<() => Promise<void>>(async () => {});

  const publish = useCallback((d: AnnotationDoc) => {
    docRef.current = d;
    setDoc(d);
    try {
      localStorage.setItem(cacheKey(d.pdfId), JSON.stringify(d));
    } catch {
      /* storage full: Drive copy is still the source of truth */
    }
  }, []);

  const handleError = useCallback((e: unknown) => {
    console.warn('sync error', e);
    setStatus(e instanceof AuthError ? 'auth' : 'offline');
  }, []);

  const scheduleSave = useCallback((delay = SAVE_DELAY_MS) => {
    dirtyRef.current = true;
    setStatus((s) => (s === 'auth' ? s : 'pending'));
    if (timerRef.current) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => void saveRef.current(), delay);
  }, []);

  /** Pull the remote copy if it changed since we last saw it, and merge it in. */
  const pull = useCallback(async (): Promise<AnnotationDoc | null> => {
    const pdfItem = pdfRef.current;
    if (!pdfItem || !docRef.current) return null;
    if (!sidecarRef.current) {
      sidecarRef.current = await findSidecar(pdfItem.id);
      if (!sidecarRef.current) return null;
      versionRef.current = null;
    }
    const meta = await getMeta(sidecarRef.current.id);
    if (meta.version === versionRef.current) return null;
    const remote = parseDoc(await downloadText(meta.id), pdfItem.id);
    versionRef.current = meta.version ?? null;
    if (pdfRef.current?.id !== pdfItem.id || !docRef.current) return null;
    const before = docRef.current;
    const me = deviceId();
    const fresh = Object.values(remote.items).filter((it) => {
      const mine = before.items[it.id];
      return it.device !== me && (!mine || it.updatedAt > mine.updatedAt);
    });
    publish(merge(before, remote));
    if (fresh.length && versionRef.current !== null && loadedRef.current) {
      const names = [...new Set(fresh.map((it) => it.by).filter(Boolean))];
      setIncoming({ count: fresh.length, from: names.join(', ') || 'another device', at: Date.now() });
    }
    loadedRef.current = true;
    return remote;
  }, [publish]);

  const save = useCallback(async () => {
    const pdfItem = pdfRef.current;
    if (!pdfItem || !docRef.current) return;
    if (busyRef.current) {
      scheduleSave(500);
      return;
    }
    busyRef.current = true;
    setStatus('saving');
    try {
      await pull();
      dirtyRef.current = false;
      const body = JSON.stringify(docRef.current);
      const result = sidecarRef.current
        ? await updateSidecar(sidecarRef.current.id, body)
        : await createSidecar(pdfItem, body);
      if (pdfRef.current?.id !== pdfItem.id) return;
      sidecarRef.current = result;
      versionRef.current = result.version ?? null;
      setLastSync(Date.now());
      setStatus(dirtyRef.current ? 'pending' : 'synced');
    } catch (e) {
      dirtyRef.current = true;
      handleError(e);
      if (!(e instanceof AuthError)) {
        timerRef.current = window.setTimeout(() => void save(), RETRY_MS);
      }
    } finally {
      busyRef.current = false;
    }
  }, [pull, scheduleSave, handleError]);

  useEffect(() => {
    saveRef.current = save;
  }, [save]);

  const poll = useCallback(async () => {
    if (busyRef.current || dirtyRef.current || document.visibilityState !== 'visible') return;
    busyRef.current = true;
    try {
      const remote = await pull();
      setLastSync(Date.now());
      setStatus('synced');
      // Remote lacked some of our edits (e.g. two devices saved at once): push them.
      if (remote && docRef.current && hasNewerThan(docRef.current, remote)) scheduleSave(200);
    } catch (e) {
      handleError(e);
    } finally {
      busyRef.current = false;
    }
  }, [pull, scheduleSave, handleError]);

  // Initial load whenever the open PDF changes.
  useEffect(() => {
    pdfRef.current = pdf;
    sidecarRef.current = null;
    versionRef.current = null;
    dirtyRef.current = false;
    docRef.current = null;
    loadedRef.current = false;
    setDoc(null);
    if (!pdf) return;
    setStatus('loading');
    let local = emptyDoc(pdf.id);
    const cached = localStorage.getItem(cacheKey(pdf.id));
    if (cached) local = parseDoc(cached, pdf.id);
    publish(local);
    let cancelled = false;
    (async () => {
      try {
        const remote = await pull();
        loadedRef.current = true;
        if (cancelled) return;
        setLastSync(Date.now());
        setStatus('synced');
        if (docRef.current && hasNewerThan(docRef.current, remote ?? emptyDoc(pdf.id))) scheduleSave(200);
      } catch (e) {
        if (!cancelled) handleError(e);
      }
    })();
    return () => {
      cancelled = true;
      if (timerRef.current) window.clearTimeout(timerRef.current);
      // Flush pending edits of the file we are leaving.
      if (dirtyRef.current && docRef.current && sidecarRef.current) {
        updateSidecar(sidecarRef.current.id, JSON.stringify(docRef.current)).catch(() => {});
      }
    };
  }, [pdf, publish, pull, scheduleSave, handleError]);

  // Poll for remote changes while open, and right away when the tab becomes visible.
  useEffect(() => {
    if (!pdf) return;
    const id = window.setInterval(() => void poll(), POLL_MS);
    const onVisible = () => {
      if (document.visibilityState === 'visible') void poll();
      else if (dirtyRef.current) void save();
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', onVisible);
    return () => {
      window.clearInterval(id);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', onVisible);
    };
  }, [pdf, poll, save]);

  /** Apply a set of new/changed items (already stamped with updatedAt). */
  const apply = useCallback(
    (items: Item[]) => {
      if (!docRef.current || items.length === 0) return;
      const next = { ...docRef.current, items: { ...docRef.current.items } };
      for (const it of items) next.items[it.id] = it;
      publish(next);
      scheduleSave();
    },
    [publish, scheduleSave],
  );

  /** Remember the reading position (shared with other devices). */
  const setPosition = useCallback(
    (page: number) => {
      const d = docRef.current;
      if (!d || d.position?.page === page) return;
      publish({ ...d, position: { page, updatedAt: Date.now(), by: deviceName() } });
      scheduleSave(3000);
    },
    [publish, scheduleSave],
  );

  return { doc, status, lastSync, incoming, apply, setPosition, saveNow: save };
}
