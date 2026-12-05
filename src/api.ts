import { useEffect, useState } from 'react';
import type { Live } from './types';

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/* ---- access token: arrives once in the link (#token=...), then lives in this origin's storage ---- */
const TOKEN_KEY = 'pc-token';
/**
 * Takes a token from the address (#token=...) out of the address bar and, if the server accepts it, into storage.
 * Checked first, so a page that opens this address with a wrong token cannot replace a good one.
 */
export async function takeTokenFromLink(): Promise<boolean> {
  const m = /^#token=([0-9a-f]{64})$/.exec(location.hash);
  if (!m) return false;
  history.replaceState(null, '', location.pathname + location.search);
  const res = await fetch('/api/info', { headers: { 'X-Pi-Console-Token': m[1] } }).catch(() => null);
  if (!res?.ok) return false;
  localStorage.setItem(TOKEN_KEY, m[1]);
  return true;
}
const token = () => localStorage.getItem(TOKEN_KEY) || '';
export const hasToken = () => !!token();
/** Fired when the server refuses the token, so the app can show how to get a fresh link. */
export const UNAUTHORIZED = 'pc-unauthorized';

async function call<T>(method: string, url: string, body?: unknown): Promise<T> {
  const auth = { 'X-Pi-Console-Token': token() };
  const res = await fetch(url, {
    method,
    headers: method === 'GET' ? auth : { ...auth, 'Content-Type': 'application/json', 'X-Pi-Console': '1' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 401) window.dispatchEvent(new Event(UNAUTHORIZED));
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!res.ok) {
    let msg = (data as { error?: string })?.error || `${res.status} ${res.statusText}`;
    // a route the running server does not know: it is older than this page
    if (res.status === 404 && msg === 'not found') msg = 'The Pi Console server is running older code than this page. Use Restart server in the banner at the top.';
    throw new ApiError(res.status, msg);
  }
  return data as T;
}

export const api = {
  get: <T>(url: string) => call<T>('GET', url),
  post: <T>(url: string, body: unknown = {}) => call<T>('POST', url, body),
  patch: <T>(url: string, body: unknown = {}) => call<T>('PATCH', url, body),
  del: <T>(url: string) => call<T>('DELETE', url),
};

/* ---- one EventSource for the whole app ---- */
type PiEvent = { liveId: string; event: { type: string; [k: string]: unknown } };
type Handlers = { pi: Set<(e: PiEvent) => void>; live: Set<(l: Live[]) => void>; sessions: Set<() => void>; conn: Set<(ok: boolean) => void> };
const handlers: Handlers = { pi: new Set(), live: new Set(), sessions: new Set(), conn: new Set() };
let source: EventSource | null = null;
let lastLive: Live[] = [];

function ensureSource() {
  if (source) return;
  source = new EventSource(`/api/events?t=${encodeURIComponent(token())}`);
  source.addEventListener('open', () => handlers.conn.forEach((f) => f(true)));
  source.addEventListener('error', () => handlers.conn.forEach((f) => f(false)));
  source.addEventListener('pi', (e) => {
    const data = JSON.parse((e as MessageEvent).data) as PiEvent;
    handlers.pi.forEach((f) => f(data));
  });
  source.addEventListener('live', (e) => {
    lastLive = JSON.parse((e as MessageEvent).data);
    handlers.live.forEach((f) => f(lastLive));
  });
  source.addEventListener('sessions-changed', () => handlers.sessions.forEach((f) => f()));
}

export function onPiEvent(fn: (e: PiEvent) => void) {
  ensureSource();
  handlers.pi.add(fn);
  return () => void handlers.pi.delete(fn);
}
export function onSessionsChanged(fn: () => void) {
  ensureSource();
  handlers.sessions.add(fn);
  return () => void handlers.sessions.delete(fn);
}

export function useLive(): Live[] {
  const [live, setLive] = useState<Live[]>(lastLive);
  useEffect(() => {
    ensureSource();
    handlers.live.add(setLive);
    setLive(lastLive);
    return () => void handlers.live.delete(setLive);
  }, []);
  return live;
}

export function useConnected(): boolean {
  const [ok, setOk] = useState(true);
  useEffect(() => {
    ensureSource();
    handlers.conn.add(setOk);
    return () => void handlers.conn.delete(setOk);
  }, []);
  return ok;
}

/* ---- small formatting helpers ---- */
export function ago(iso: string | number | null | undefined): string {
  if (!iso) return '';
  const ms = Date.now() - (typeof iso === 'number' ? iso : Date.parse(iso));
  const s = Math.round(ms / 1000);
  if (s < 45) return 'now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.round(h / 24);
  if (d < 31) return `${d} d ago`;
  const mo = Math.round(d / 30);
  if (mo < 12) return `${mo} mo ago`;
  return `${Math.round(mo / 12)} y ago`;
}

export function money(n: number | null | undefined) {
  if (!n) return '$0';
  return n < 0.01 ? `$${n.toFixed(4)}` : `$${n.toFixed(2)}`;
}

export function compact(n: number | null | undefined) {
  if (n == null) return '–';
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}k`;
  return String(n);
}

export function shortPath(p: string | null | undefined, home?: string) {
  if (!p) return '';
  let s = p;
  if (home && s.toLowerCase() === home.toLowerCase()) return '~ (home)';
  if (home && s.toLowerCase().startsWith(home.toLowerCase())) s = '~' + s.slice(home.length);
  return s.replace(/\\/g, '/');
}
