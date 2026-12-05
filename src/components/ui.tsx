import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { marked } from 'marked';
import DOMPurify from 'dompurify';

/* ---------- icons: stroked SVG, never text glyphs ---------- */
const P = { fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const };
export const Icon = {
  plus: () => (<svg viewBox="0 0 16 16" {...P}><path d="M8 3v10M3 8h10" /></svg>),
  folder: () => (<svg viewBox="0 0 16 16" {...P}><path d="M2 4.5h4l1.5 1.5H14v6.5H2z" /></svg>),
  chevron: () => (<svg viewBox="0 0 10 10" {...P}><path d="M3.5 1.5L7 5l-3.5 3.5" /></svg>),
  dots: () => (<svg viewBox="0 0 16 16" fill="currentColor"><circle cx="3.5" cy="8" r="1.3" /><circle cx="8" cy="8" r="1.3" /><circle cx="12.5" cy="8" r="1.3" /></svg>),
  close: () => (<svg viewBox="0 0 16 16" {...P}><path d="M4 4l8 8M12 4l-8 8" /></svg>),
  sun: () => (<svg viewBox="0 0 16 16" {...P}><circle cx="8" cy="8" r="3" /><path d="M8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1 1M11.6 11.6l1 1M3.4 12.6l1-1M11.6 4.4l1-1" /></svg>),
  moon: () => (<svg viewBox="0 0 16 16" {...P}><path d="M13 9.5A5.5 5.5 0 016.5 3a5.5 5.5 0 106.5 6.5z" /></svg>),
  stop: () => (<svg viewBox="0 0 16 16" {...P}><rect x="4" y="4" width="8" height="8" rx="1.5" /></svg>),
  send: () => (<svg viewBox="0 0 16 16" {...P}><path d="M2.5 8h10M9 4.5L12.5 8 9 11.5" /></svg>),
  fork: () => (<svg viewBox="0 0 16 16" {...P}><circle cx="4" cy="3.5" r="1.5" /><circle cx="12" cy="3.5" r="1.5" /><circle cx="8" cy="12.5" r="1.5" /><path d="M4 5v1.5c0 1.5 4 2 4 4.5M12 5v1.5c0 1.5-4 2-4 4.5" /></svg>),
  external: () => (<svg viewBox="0 0 16 16" {...P}><path d="M9 3h4v4M13 3L7.5 8.5M11 9.5V13H3V5h3.5" /></svg>),
  refresh: () => (<svg viewBox="0 0 16 16" {...P}><path d="M13 8a5 5 0 11-1.5-3.6M13 2.5v2.5h-2.5" /></svg>),
  image: () => (<svg viewBox="0 0 16 16" {...P}><rect x="2" y="3" width="12" height="10" rx="1.5" /><circle cx="6" cy="6.5" r="1.2" /><path d="M2.5 12l3.5-3.5 2.5 2.5 2-2 3 3" /></svg>),
  search: () => (<svg viewBox="0 0 16 16" {...P}><circle cx="7" cy="7" r="4.5" /><path d="M10.5 10.5L14 14" /></svg>),
  pin: () => (<svg viewBox="0 0 16 16" {...P}><path d="M6 2h4l-.5 4 2.5 2.5H4L6.5 6zM8 8.5V14" /></svg>),
  terminal: () => (<svg viewBox="0 0 16 16" {...P}><path d="M3 4.5L6.5 8 3 11.5M8 12h5" /></svg>),
  trash: () => (<svg viewBox="0 0 16 16" {...P}><path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.7 9h5.6l.7-9" /></svg>),
};

/* ---------- the hand-drawn ring (ink, 1.3 stroke, round caps; once per view) ---------- */
export function Ring({ children }: { children: ReactNode }) {
  return (
    <span className="mark mark--circle">
      {children}
      <svg viewBox="0 0 200 100" preserveAspectRatio="none" aria-hidden="true">
        <path d="M108 9C62 5 16 18 9 47c-7 30 44 45 96 44 52-1 92-17 87-46C187 17 138 6 86 12" />
      </svg>
    </span>
  );
}

/* ---------- markdown ---------- */
marked.setOptions({ gfm: true, breaks: false });
export function Markdown({ text, streaming }: { text: string; streaming?: boolean }) {
  const html = useMemo(() => DOMPurify.sanitize(marked.parse(text || '', { async: false }) as string), [text]);
  return <div className={`md${streaming ? ' cursor-blink' : ''}`} dangerouslySetInnerHTML={{ __html: html }} />;
}

/* ---------- dialog ---------- */
export function Dialog({ title, onClose, children, wide, footer }: { title: ReactNode; onClose: () => void; children: ReactNode; wide?: boolean; footer?: ReactNode }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [onClose]);
  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`dialog${wide ? ' wide' : ''}`} role="dialog" aria-modal="true">
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <h2 className="headline" style={{ flex: 1 }}>{title}</h2>
          <button className="icon-btn" onClick={onClose} aria-label="Close"><Icon.close /></button>
        </div>
        {children}
        {footer && <div className="actions">{footer}</div>}
      </div>
    </div>
  );
}

/* ---------- context menu ---------- */
export type MenuItem = { label: string; onClick: () => void; danger?: boolean; disabled?: boolean } | 'sep' | { heading: string };
export function Menu({ x, y, items, onClose }: { x: number; y: number; items: MenuItem[]; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: x, top: y });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    setPos({ left: Math.min(x, window.innerWidth - r.width - 8), top: Math.min(y, window.innerHeight - r.height - 8) });
  }, [x, y]);
  useEffect(() => {
    const close = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && onClose();
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    setTimeout(() => window.addEventListener('mousedown', close), 0);
    window.addEventListener('keydown', esc);
    return () => {
      window.removeEventListener('mousedown', close);
      window.removeEventListener('keydown', esc);
    };
  }, [onClose]);
  return (
    <div className="menu" ref={ref} style={pos} role="menu">
      {items.map((it, i) =>
        it === 'sep' ? (
          <hr key={i} />
        ) : 'heading' in it ? (
          <span key={i} className="label">{it.heading}</span>
        ) : (
          <button
            key={i}
            role="menuitem"
            className={it.danger ? 'danger' : ''}
            disabled={it.disabled}
            style={it.disabled ? { opacity: 0.4, cursor: 'default' } : undefined}
            onClick={() => {
              onClose();
              it.onClick();
            }}
          >
            {it.label}
          </button>
        ),
      )}
    </div>
  );
}

/* ---------- toasts ---------- */
type Toast = { id: number; text: string; crit?: boolean };
const ToastCtx = createContext<(text: string, crit?: boolean) => void>(() => {});
export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const push = useCallback((text: string, crit?: boolean) => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t.slice(-3), { id, text, crit }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), crit ? 8000 : 3500);
  }, []);
  return (
    <ToastCtx.Provider value={push}>
      {children}
      <div className="toasts" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={`toast${t.crit ? ' crit' : ''}`}>{t.text}</div>
        ))}
      </div>
    </ToastCtx.Provider>
  );
}
export const useToast = () => useContext(ToastCtx);

/** Run an async action and report failures as a toast. */
export function useAction() {
  const toast = useToast();
  return useCallback(
    async <T,>(fn: () => Promise<T>, ok?: string): Promise<T | undefined> => {
      try {
        const r = await fn();
        if (ok) toast(ok);
        return r;
      } catch (e) {
        toast((e as Error).message, true);
        return undefined;
      }
    },
    [toast],
  );
}

export function Switch({ on, onChange, label, disabled }: { on: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }) {
  return <button type="button" className={`switch${on ? ' on' : ''}`} role="switch" aria-checked={on} aria-label={label} disabled={disabled} onClick={() => onChange(!on)} />;
}
