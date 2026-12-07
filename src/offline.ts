// Keeps recently opened PDFs on the device so they open instantly and work offline.
import type { DriveItem } from './drive';
import { download } from './drive';

const CACHE = 'pdf-files-v1';
const KEEP = 25;

const keyFor = (f: DriveItem) => `/__pdf/${f.id}?v=${encodeURIComponent(f.modifiedTime ?? '')}`;

/** Returns the PDF bytes, from the device cache when it is current, otherwise from Drive. */
export async function loadPdf(f: DriveItem): Promise<{ bytes: ArrayBuffer; offline: boolean }> {
  const cache = 'caches' in window ? await caches.open(CACHE).catch(() => null) : null;
  const key = keyFor(f);
  if (cache) {
    const hit = await cache.match(key);
    if (hit) {
      return { bytes: await hit.arrayBuffer(), offline: false };
    }
  }
  try {
    const bytes = await download(f.id);
    if (cache) void store(cache, f, key, bytes);
    return { bytes, offline: false };
  } catch (e) {
    // Offline or Drive unreachable: fall back to any cached version of this file.
    if (cache && e instanceof TypeError) {
      for (const req of await cache.keys()) {
        if (new URL(req.url).pathname === `/__pdf/${f.id}`) {
          const res = await cache.match(req);
          if (res) return { bytes: await res.arrayBuffer(), offline: true };
        }
      }
    }
    throw e;
  }
}

async function store(cache: Cache, f: DriveItem, key: string, bytes: ArrayBuffer) {
  try {
    for (const req of await cache.keys()) if (new URL(req.url).pathname === `/__pdf/${f.id}`) await cache.delete(req);
    await cache.put(key, new Response(bytes.slice(0), { headers: { 'Content-Type': 'application/pdf' } }));
    const keys = await cache.keys();
    // Oldest entries come first; keep the most recent KEEP files.
    for (const req of keys.slice(0, Math.max(0, keys.length - KEEP))) await cache.delete(req);
  } catch {
    /* storage full or unavailable: not fatal */
  }
}

/** Last known metadata, so a cached file can be reopened offline. */
export function rememberMeta(f: DriveItem) {
  try {
    localStorage.setItem('meta:' + f.id, JSON.stringify(f));
  } catch {
    /* ignore */
  }
}
export function cachedMeta(id: string): DriveItem | null {
  try {
    const v = localStorage.getItem('meta:' + id);
    return v ? (JSON.parse(v) as DriveItem) : null;
  } catch {
    return null;
  }
}
