# Drive PDF Annotator

Read and annotate PDFs stored in your Google Drive, from a Windows laptop and an iPad,
with annotations synced between devices within a few seconds.

- Installable web app (PWA): Edge/Chrome on Windows, Safari "Add to Home Screen" on iPad.
- Pen (pressure-sensitive with Apple Pencil), highlighter that snaps to the text under it, eraser, text notes, undo/redo.
- Hold the Apple Pencil still on the page (~0.5 s) or right-click to open a tool palette at that spot.
  (Safari doesn't expose Pencil squeeze or double-tap to web apps.)
- Smooth zoom (Ctrl + scroll wheel, trackpad pinch, iPad pinch, Ctrl +/−/0) that stays sharp at any zoom:
  pages render a capped whole-page bitmap plus a high-res bitmap of just the visible area; ink is vector (SVG).
- View modes: single page (wheel / swipe / arrow keys turn pages), continuous, two pages, page grid.
- Side panel: table of contents, bookmarks (synced), list of all annotations, full-text search (Ctrl+F).
- Shapes (line, arrow, rectangle, ellipse; Shift to constrain) and lasso select to move or delete annotations.
- Reopens each PDF at the last page read, on any device. Recently opened PDFs are cached for instant/offline opening.
- Pen width is constant by default; Pencil pressure sensitivity is an optional toggle.
- Sign: draw or type a signature, place/move/resize it, and save a signed copy to Drive with signatures burned into the page content.
- "Pencil only" mode: fingers scroll, only the Pencil/stylus draws (palm rejection).
- Your PDFs are never modified. Annotations live in a small sidecar file next to each PDF
  (`<name>.pdf.annotations.json`), so they never conflict with the PDF itself.
- **Export** downloads a copy of the PDF with the annotations baked in, for sharing or other apps.

## How sync works

- Every stroke/note has its own id and timestamp. Erasing writes a "deleted" marker instead of
  removing it. Merging two copies keeps the newest version of each id, so edits made on both
  devices at the same time are both kept.
- Edits are cached on the device immediately, saved to Drive ~1.5 s after you stop drawing,
  and retried automatically if you're offline.
- While a PDF is open, the app checks Drive for changes every 4 s (and immediately when you
  switch back to the app), so changes from the other device appear within ~5 s.

## Setup

### 1. Create a Google OAuth client ID (one time, ~5 min)

1. Open <https://console.cloud.google.com/>, create a project (e.g. "PDF Annotator").
2. **APIs & Services → Library**: enable **Google Drive API**.
3. **APIs & Services → OAuth consent screen** (Google Auth Platform):
   - User type **External**, app name "PDF Annotator", your email as support/developer contact.
   - **Data access / Scopes**: add `https://www.googleapis.com/auth/drive`.
   - **Audience / Test users**: add your own Google account.
   - Optional: click **Publish app** to stop Google asking you to re-approve every 7 days.
     For personal use you'll just see an "unverified app" warning once; click Advanced → continue.
4. **APIs & Services → Credentials → Create credentials → OAuth client ID**
   - Type **Web application**.
   - **Authorized JavaScript origins** and **Authorized redirect URIs**: add the exact URL where
     the app is hosted, e.g. `https://<your-github-user>.github.io` (origin) and
     `https://<your-github-user>.github.io/drive-pdf-annotator/` (redirect, with trailing slash).
     For local testing also add `http://localhost:5173` and `http://localhost:5173/`.
5. Copy the client ID (`….apps.googleusercontent.com`).

### 2. Host it

**GitHub Pages** (needs a public repo, or GitHub Pro for a private one):
1. Repo **Settings → Pages → Source: GitHub Actions**.
2. Repo **Settings → Secrets and variables → Actions → Variables**: add
   `VITE_GOOGLE_CLIENT_ID` = your client ID. (A client ID isn't secret.)
3. Push to `main`. The workflow in `.github/workflows/deploy.yml` builds and deploys.

Alternatives with free private-repo hosting: Cloudflare Pages or Netlify
(build command `npm run build`, output `dist`, env var `VITE_GOOGLE_CLIENT_ID`).

### 3. Install on your devices

- **Windows**: open the URL in Edge or Chrome → install icon in the address bar → Install.
- **iPad**: open the URL in Safari → Share → **Add to Home Screen**.

Sign in once on each device, browse to your PDF folder (files synced from a PC are under **💻 Computers**, or use the search box) and tap **☆ Set as home folder**.

## Local development

```bash
cp .env.example .env   # put your client ID in it
npm install
npm run dev            # http://localhost:5173
```

## Limitations (MVP)

- Sync latency is a few seconds (Drive has no live push to browsers). A realtime layer
  (e.g. Firestore) can be added later for sub-second sync.
- Annotations made in other apps (e.g. inside the PDF by Acrobat) are displayed but not editable.
- Export uses a Latin-only font for notes; other scripts show as `?` in the exported PDF
  (they display fine in the app).
- No pinch-zoom yet; use the − / + buttons.
