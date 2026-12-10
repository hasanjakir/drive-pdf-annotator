import { useEffect, useRef, useState } from 'react';
import type { AnnotationDoc, Comment, Highlight, Item } from './annotations';
import { deviceColor, deviceId, deviceName, newId } from './annotations';
import { Icon } from './icons';

interface Props {
  doc: AnnotationDoc;
  apply: (items: Item[]) => void;
  onUndoStack: (items: Item[]) => void;
  goTo: (page: number) => void;
  onClose: () => void;
  focusId: string | null;
  userName: string;
}

const fmt = (t: number) =>
  new Date(t).toLocaleString(undefined, { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });

function Who({ it }: { it: Highlight | Comment }) {
  const name = it.author || it.by || 'Unknown';
  return (
    <div className="c-who">
      <span className="c-avatar" style={{ background: deviceColor(it.author || it.by || '') }}>
        {name.trim()[0]?.toUpperCase() ?? '?'}
      </span>
      <span className="c-name">{name}</span>
      {it.author && it.by && <span className="c-device">{it.by}</span>}
      <span className="c-time">{fmt(it.createdAt ?? it.updatedAt)}</span>
    </div>
  );
}

export default function CommentsPane({ doc, apply, onUndoStack, goTo, onClose, focusId, userName }: Props) {
  const live = Object.values(doc.items).filter((i) => !i.deleted);
  const marks = live
    .filter((i): i is Highlight => i.kind === 'highlight')
    .sort((a, b) => a.page - b.page || a.rects[0][1] - b.rects[0][1] || a.rects[0][0] - b.rects[0][0]);
  const byTarget = new Map<string, Comment[]>();
  for (const c of live) if (c.kind === 'comment') byTarget.set(c.target, [...(byTarget.get(c.target) ?? []), c]);
  for (const list of byTarget.values()) list.sort((a, b) => (a.createdAt ?? a.updatedAt) - (b.createdAt ?? b.updatedAt));
  // Default: only highlights that have comments; the one being opened is always shown.
  const [onlyCommented, setOnlyCommented] = useState(true);
  const focusTarget = focusId?.split('#')[0];
  const shown = onlyCommented ? marks.filter((m) => byTarget.has(m.id) || m.id === focusTarget) : marks;
  const total = [...byTarget.entries()].filter(([t]) => marks.some((m) => m.id === t)).reduce((n, [, l]) => n + l.length, 0);

  const body = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!focusId) return;
    const id = focusId.split('#')[0];
    const card = body.current?.querySelector<HTMLElement>(`[data-card="${id}"]`);
    if (!card) return;
    card.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    card.classList.add('flash');
    window.setTimeout(() => card.classList.remove('flash'), 1200);
    card.querySelector('textarea')?.focus({ preventScroll: true });
  }, [focusId]);

  const post = (h: Highlight, text: string) => {
    const now = Date.now();
    const c: Comment = {
      kind: 'comment',
      id: newId(),
      page: h.page,
      target: h.id,
      text: text.trim(),
      ...(userName ? { author: userName } : {}),
      by: deviceName(),
      device: deviceId(),
      createdAt: now,
      updatedAt: now,
    };
    onUndoStack([{ ...c, deleted: true }]);
    apply([c]);
  };
  const remove = (c: Comment) => {
    onUndoStack([c]);
    apply([{ ...c, deleted: true, updatedAt: Date.now(), device: deviceId() }]);
  };

  return (
    <aside className="comments-pane" aria-label="Comments">
      <div className="c-head">
        <Icon name="comment" size={18} />
        <span className="grow">Comments</span>
        <span className="muted">{total}</span>
        <button className="icon-btn small" onClick={onClose} title="Close comments" aria-label="Close comments">
          <Icon name="close" size={16} />
        </button>
      </div>
      <label className="c-filter">
        <input type="checkbox" checked={onlyCommented} onChange={(e) => setOnlyCommented(e.target.checked)} /> Only highlights with comments
      </label>
      <div className="c-body" ref={body}>
        {!shown.length && (
          <p className="side-empty">
            {onlyCommented ? 'No comments yet. Double-click (or double-tap) a highlight to comment on it.' : 'No highlights yet. Highlight or underline some text, then double-click it to comment.'}
          </p>
        )}
        {shown.map((h) => (
          <Card key={h.id} h={h} comments={byTarget.get(h.id) ?? []} goTo={goTo} post={post} remove={remove} />
        ))}
      </div>
    </aside>
  );
}

function Card({
  h,
  comments,
  goTo,
  post,
  remove,
}: {
  h: Highlight;
  comments: Comment[];
  goTo: (p: number) => void;
  post: (h: Highlight, text: string) => void;
  remove: (c: Comment) => void;
}) {
  const [draft, setDraft] = useState('');
  const send = () => {
    if (!draft.trim()) return;
    post(h, draft);
    setDraft('');
  };
  const me = deviceId();
  return (
    <div className="c-card" data-card={h.id} style={{ borderLeftColor: h.color }}>
      <button className="c-quote" onClick={() => goTo(h.page)} title="Go to this highlight">
        <span className={'c-text' + (h.style === 'underline' ? ' underline' : '')} style={h.style === 'underline' ? { textDecorationColor: h.color } : { background: h.color + '66' }}>
          {h.text || (h.style === 'underline' ? 'Underlined text' : 'Highlighted text')}
        </span>
        <span className="c-page">p. {h.page}</span>
      </button>
      <Who it={h} />
      {comments.map((c) => (
        <div className="c-comment" key={c.id}>
          <Who it={c} />
          <div className="c-msg">{c.text}</div>
          {c.device === me && (
            <button className="c-del" onClick={() => remove(c)} title="Delete comment" aria-label="Delete comment">
              <Icon name="trash" size={13} />
            </button>
          )}
        </div>
      ))}
      <div className="c-compose">
        <textarea
          rows={1}
          value={draft}
          placeholder={comments.length ? 'Reply…' : 'Add a comment…'}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              send();
            }
          }}
          aria-label="Comment text"
        />
        <button className="icon-btn small primary" onClick={send} disabled={!draft.trim()} title="Post comment" aria-label="Post comment">
          <Icon name="send" size={15} />
        </button>
      </div>
    </div>
  );
}
