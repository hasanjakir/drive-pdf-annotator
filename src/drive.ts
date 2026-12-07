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
      fields: 'nextPageToken, files(id, name, mimeType, modifiedTime)',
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
    fields: 'id, name, mimeType, modifiedTime, version, parents',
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

export async function createSidecar(pdf: DriveItem, body: string): Promise<DriveItem> {
  const metadata = {
    name: `${pdf.name}.annotations.json`,
    mimeType: SIDECAR_MIME,
    parents: pdf.parents,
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
