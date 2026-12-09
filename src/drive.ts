import { getToken } from './auth';

const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';

export class AuthError extends Error {}

export interface DriveItem {
  id: string;
  name: string;
  mimeType: string;
  modifiedTime?: string;
  version?: string;
  parents?: string[];
  starred?: boolean;
}

export const FOLDER_MIME = 'application/vnd.google-apps.folder';
const SIDECAR_MIME = 'application/json';

async function api(url: string, init: RequestInit = {}): Promise<Response> {
  const token = getToken();
  if (!token) throw new AuthError('Not signed in');
  const res = await fetch(url, {
    ...init,
    headers: { ...(init.headers ?? {}), Authorization: `Bearer ${token}` },
  });
  if (res.status === 401) throw new AuthError('Session expired');
  if (!res.ok) throw new Error(`Drive ${res.status}: ${await res.text()}`);
  return res;
}

function q(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

export async function listFolder(folderId: string): Promise<DriveItem[]> {
  const items: DriveItem[] = [];
  let pageToken: string | undefined;
  do {
    const params = new URLSearchParams({
      q: `'${q(folderId)}' in parents and trashed = false and (mimeType = '${FOLDER_MIME}' or mimeType = 'application/pdf')`,
      fields: 'nextPageToken, files(id, name, mimeType, modifiedTime, starred)',
      orderBy: 'folder,name',
      pageSize: '200',
      supportsAllDrives: 'true',
      includeItemsFromAllDrives: 'true',
    });
    if (pageToken) params.set('pageToken', pageToken);
    const data = await (await api(`${API}/files?${params}`)).json();
    items.push(...data.files);
    pageToken = data.nextPageToken;
  } while (pageToken);
  return items;
}

export async function getMeta(fileId: string): Promise<DriveItem> {
  const params = new URLSearchParams({
    fields: 'id, name, mimeType, modifiedTime, version, parents, starred',
    supportsAllDrives: 'true',
  });
  return (await api(`${API}/files/${encodeURIComponent(fileId)}?${params}`)).json();
}

export async function download(fileId: string): Promise<ArrayBuffer> {
  return (await api(`${API}/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`)).arrayBuffer();
}

/** Sidecar annotation files are tagged with appProperties.annotatesPdf = <pdf id>. */
export async function findSidecar(pdfId: string): Promise<DriveItem | null> {
  const params = new URLSearchParams({
    q: `appProperties has { key='annotatesPdf' and value='${q(pdfId)}' } and trashed = false`,
    fields: 'files(id, name, mimeType, modifiedTime, version)',
    supportsAllDrives: 'true',
    includeItemsFromAllDrives: 'true',
  });
  const data = await (await api(`${API}/files?${params}`)).json();
  return data.files[0] ?? null;
}

/** PDFs whose name contains `text`, or recently viewed PDFs when `text` is empty. Searches all of Drive, including Computers. */
export async function searchPdfs(text: string): Promise<DriveItem[]> {
  const params = new URLSearchParams({
    q: `mimeType = 'application/pdf' and trashed = false` + (text ? ` and name contains '${q(text)}'` : ''),
    fields: 'files(id, name, mimeType, modifiedTime, starred)',
    pageSize: '50',
    supportsAllDrives: 'true',
    includeItemsFromAllDrives: 'true',
  });
  if (!text) params.set('orderBy', 'viewedByMeTime desc');
  return (await (await api(`${API}/files?${params}`)).json()).files;
}

/**
 * Top-level folders of the "Computers" section (Drive for desktop backups).
 * The API has no direct listing for them; they are the folders you own that have no parent.
 */
export async function listComputers(): Promise<DriveItem[]> {
  const roots: DriveItem[] = [];
  let pageToken: string | undefined;
  let pages = 0;
  do {
    const params = new URLSearchParams({
      q: `mimeType = '${FOLDER_MIME}' and 'me' in owners and trashed = false`,
      fields: 'nextPageToken, files(id, name, mimeType, parents)',
      pageSize: '1000',
    });
    if (pageToken) params.set('pageToken', pageToken);
    const data = await (await api(`${API}/files?${params}`)).json();
    roots.push(...(data.files as DriveItem[]).filter((f) => !f.parents || f.parents.length === 0));
    pageToken = data.nextPageToken;
  } while (pageToken && ++pages < 30);
  return roots.sort((a, b) => a.name.localeCompare(b.name));
}

let fallbackFolder: Promise<string> | null = null;
/** Folder in My Drive used for sidecars when the PDF's own folder doesn't accept new files. */
function annotationsFolder(): Promise<string> {
  fallbackFolder ??= (async () => {
    const name = 'PDF Annotator annotations';
    const params = new URLSearchParams({
      q: `name = '${name}' and mimeType = '${FOLDER_MIME}' and 'root' in parents and trashed = false`,
      fields: 'files(id)',
    });
    const found = (await (await api(`${API}/files?${params}`)).json()).files[0];
    if (found) return found.id as string;
    const res = await api(`${API}/files?fields=id`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, mimeType: FOLDER_MIME, parents: ['root'] }),
    });
    return (await res.json()).id as string;
  })().catch((e) => {
    fallbackFolder = null;
    throw e;
  });
  return fallbackFolder;
}

export async function createSidecar(pdf: DriveItem, body: string): Promise<DriveItem> {
  try {
    return await createSidecarIn(pdf, pdf.parents, body);
  } catch (e) {
    if (e instanceof AuthError) throw e;
    // e.g. no write access to the PDF's folder: keep annotations in My Drive instead.
    return createSidecarIn(pdf, [await annotationsFolder()], body);
  }
}

async function createSidecarIn(pdf: DriveItem, parents: string[] | undefined, body: string): Promise<DriveItem> {
  const metadata = {
    name: `${pdf.name}.annotations.json`,
    mimeType: SIDECAR_MIME,
    parents,
    appProperties: { annotatesPdf: pdf.id },
  };
  const boundary = 'b' + Math.random().toString(36).slice(2);
  const multipart =
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n` +
    `--${boundary}\r\nContent-Type: ${SIDECAR_MIME}\r\n\r\n${body}\r\n--${boundary}--`;
  const res = await api(
    `${UPLOAD}/files?uploadType=multipart&supportsAllDrives=true&fields=id,name,mimeType,modifiedTime,version`,
    { method: 'POST', headers: { 'Content-Type': `multipart/related; boundary=${boundary}` }, body: multipart },
  );
  return res.json();
}

export async function updateSidecar(fileId: string, body: string): Promise<DriveItem> {
  const res = await api(
    `${UPLOAD}/files/${encodeURIComponent(fileId)}?uploadType=media&supportsAllDrives=true&fields=id,name,mimeType,modifiedTime,version`,
    { method: 'PATCH', headers: { 'Content-Type': SIDECAR_MIME }, body },
  );
  return res.json();
}

export async function downloadText(fileId: string): Promise<string> {
  return (await api(`${API}/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`)).text();
}

/** Starred PDFs: Drive's own star, so favourites are the same on every device (and in Drive). */
export async function listStarred(): Promise<DriveItem[]> {
  const params = new URLSearchParams({
    q: `mimeType = 'application/pdf' and starred = true and trashed = false`,
    fields: 'files(id, name, mimeType, modifiedTime, starred)',
    pageSize: '200',
    orderBy: 'viewedByMeTime desc',
    supportsAllDrives: 'true',
    includeItemsFromAllDrives: 'true',
  });
  return (await (await api(`${API}/files?${params}`)).json()).files;
}

export async function setStarred(fileId: string, starred: boolean): Promise<void> {
  await api(`${API}/files/${encodeURIComponent(fileId)}?supportsAllDrives=true&fields=id`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ starred }),
  });
}

/** Records an open so "Recent" is shared between devices. */
export async function markViewed(fileId: string): Promise<void> {
  await api(`${API}/files/${encodeURIComponent(fileId)}?supportsAllDrives=true&fields=id`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ viewedByMeTime: new Date().toISOString() }),
  }).catch(() => {});
}

/** Uploads a new PDF into the given folder(s). */
export async function uploadPdf(name: string, parents: string[] | undefined, bytes: Uint8Array): Promise<DriveItem> {
  const boundary = 'b' + Math.random().toString(36).slice(2);
  const meta = JSON.stringify({ name, mimeType: 'application/pdf', parents });
  const body = new Blob([
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: application/pdf\r\n\r\n`,
    bytes as BlobPart,
    `\r\n--${boundary}--`,
  ]);
  const res = await api(`${UPLOAD}/files?uploadType=multipart&supportsAllDrives=true&fields=id,name,mimeType,modifiedTime,version,parents,starred`, {
    method: 'POST',
    headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
    body,
  });
  return res.json();
}

/** The signed-in Google account's display name (cached), used to label comments. */
export async function userName(): Promise<string> {
  const cached = localStorage.getItem('userName');
  if (cached) return cached;
  const res = await api('https://www.googleapis.com/drive/v3/about?fields=user(displayName)');
  const name = ((await res.json()) as { user?: { displayName?: string } }).user?.displayName ?? '';
  if (name) localStorage.setItem('userName', name);
  return name;
}
