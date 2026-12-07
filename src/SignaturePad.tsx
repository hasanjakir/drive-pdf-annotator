import { useEffect, useRef, useState } from 'react';

const KEY = 'signature';

/** The saved signature (PNG data URL with transparent background), kept on this device. */
export function savedSignature(): string | null {
  return localStorage.getItem(KEY);
}

export default function SignaturePad({ onDone, onCancel }: { onDone: (src: string) => void; onCancel: () => void }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [mode, setMode] = useState<'draw' | 'type'>('draw');
  const [typed, setTyped] = useState('');
  const [empty, setEmpty] = useState(true);
  const last = useRef<[number, number] | null>(null);
  const W = 600;
  const H = 220;

  useEffect(() => {
    const c = canvas.current!;
    const dpr = window.devicePixelRatio || 1;
    c.width = W * dpr;
    c.height = H * dpr;
    const ctx = c.getContext('2d')!;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    setEmpty(true);
    if (mode === 'type' && typed.trim()) {
      ctx.fillStyle = '#111';
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'center';
      let size = 72;
      do {
        ctx.font = `italic ${size}px "Segoe Script", "Snell Roundhand", "Brush Script MT", "Lucida Handwriting", cursive`;
        size -= 4;
      } while (ctx.measureText(typed).width > W - 40 && size > 20);
      ctx.fillText(typed, W / 2, H / 2);
      setEmpty(false);
    }
  }, [mode, typed]);

  const pos = (e: React.PointerEvent): [number, number] => {
    const r = canvas.current!.getBoundingClientRect();
    return [((e.clientX - r.left) / r.width) * W, ((e.clientY - r.top) / r.height) * H];
  };
  const down = (e: React.PointerEvent) => {
    if (mode !== 'draw') return;
    (e.target as Element).setPointerCapture(e.pointerId);
    last.current = pos(e);
  };
  const move = (e: React.PointerEvent) => {
    if (!last.current) return;
    const ctx = canvas.current!.getContext('2d')!;
    const p = pos(e);
    ctx.strokeStyle = '#111';
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.lineWidth = e.pointerType === 'pen' ? 1.5 + (e.pressure || 0.5) * 3 : 3;
    ctx.beginPath();
    ctx.moveTo(...last.current);
    ctx.lineTo(...p);
    ctx.stroke();
    last.current = p;
    setEmpty(false);
  };
  const up = () => (last.current = null);

  const clear = () => {
    setTyped('');
    const c = canvas.current!;
    c.getContext('2d')!.clearRect(0, 0, c.width, c.height);
    setEmpty(true);
  };

  /** Crop to the ink and return a PNG. */
  const save = () => {
    const c = canvas.current!;
    const ctx = c.getContext('2d')!;
    const { data, width, height } = ctx.getImageData(0, 0, c.width, c.height);
    let [l, t, r, b] = [width, height, 0, 0];
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++)
        if (data[(y * width + x) * 4 + 3] > 10) {
          if (x < l) l = x;
          if (x > r) r = x;
          if (y < t) t = y;
          if (y > b) b = y;
        }
    if (r <= l || b <= t) return;
    const pad = 8;
    l = Math.max(0, l - pad);
    t = Math.max(0, t - pad);
    r = Math.min(width, r + pad);
    b = Math.min(height, b + pad);
    const out = document.createElement('canvas');
    out.width = r - l;
    out.height = b - t;
    out.getContext('2d')!.drawImage(c, l, t, r - l, b - t, 0, 0, r - l, b - t);
    const src = out.toDataURL('image/png');
    localStorage.setItem(KEY, src);
    onDone(src);
  };

  return (
    <div className="modal-backdrop" onPointerDown={onCancel}>
      <div className="modal" onPointerDown={(e) => e.stopPropagation()}>
        <h3>Your signature</h3>
        <div className="seg tabs">
          <button className={'btn' + (mode === 'draw' ? ' on' : '')} onClick={() => setMode('draw')}>
            Draw
          </button>
          <button className={'btn' + (mode === 'type' ? ' on' : '')} onClick={() => setMode('type')}>
            Type
          </button>
        </div>
        {mode === 'type' && (
          <input className="text-input" placeholder="Type your name" value={typed} onChange={(e) => setTyped(e.target.value)} autoFocus />
        )}
        <canvas
          ref={canvas}
          className="sig-canvas"
          style={{ touchAction: 'none' }}
          onPointerDown={down}
          onPointerMove={move}
          onPointerUp={up}
          onPointerCancel={up}
        />
        <p className="muted small">{mode === 'draw' ? 'Sign with your Pencil, finger or mouse.' : 'Shown in a handwriting font.'} Saved on this device for next time.</p>
        <div className="modal-actions">
          <button className="btn" onClick={clear}>
            Clear
          </button>
          <div className="spacer" />
          <button className="btn" onClick={onCancel}>
            Cancel
          </button>
          <button className="btn primary" onClick={save} disabled={empty}>
            Use signature
          </button>
        </div>
      </div>
    </div>
  );
}
