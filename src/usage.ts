import { useEffect, useState } from 'react';
import type { UsageView } from './types';
import { api, onPiEvent, onSessionsChanged } from './api';

/* ---- one shared usage fetch, refreshed when sessions change (debounced) ---- */
let cache: UsageView | null = null;
let failed = false;
let updatedAt = 0;
let inflight: Promise<void> | null = null;
const subs = new Set<() => void>();
let timer: ReturnType<typeof setTimeout> | null = null;
let listening = false;

function refresh() {
  if (inflight) return inflight;
  inflight = api
    .get<UsageView>('/api/usage')
    .then((u) => {
      cache = u;
      failed = false;
      updatedAt = Date.now();
    })
    .catch(() => {
      failed = true;
    })
    .finally(() => {
      inflight = null;
      subs.forEach((f) => f());
    });
  subs.forEach((f) => f());
  return inflight;
}

/** Read the session files again now (the button on Usage and the sessions rail). */
export function refreshUsage() {
  return refresh();
}

const soon = (ms: number) => {
  if (timer) clearTimeout(timer);
  timer = setTimeout(refresh, ms);
};

export function useUsage(): { usage: UsageView | null; failed: boolean; updatedAt: number; refreshing: boolean } {
  const [, bump] = useState(0);
  useEffect(() => {
    const f = () => bump((n) => n + 1);
    subs.add(f);
    if (!listening) {
      listening = true;
      onSessionsChanged(() => soon(4000));
      // each finished reply adds cost: pick it up shortly after, even for sessions run here
      onPiEvent((e) => {
        if (e.event.type === 'agent_end' || e.event.type === 'compaction_end' || e.event.type === 'auto_compaction_end') soon(2500);
      });
      // sessions run in a terminal write files the console is not told about
      setInterval(() => document.visibilityState === 'visible' && refresh(), 120_000);
    }
    if (!cache) refresh();
    return () => void subs.delete(f);
  }, []);
  return { usage: cache, failed, updatedAt, refreshing: !!inflight };
}

/* ---- dates are local calendar days, YYYY-MM-DD ---- */
export const dayKey = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const addDays = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);

export type RangeId = 'today' | 'yesterday' | '7d' | '30d' | 'month' | 'last-month' | 'year' | 'all' | 'custom';
export type Range = { from: string | null; to: string | null };

export const RANGES: [RangeId, string][] = [
  ['today', 'Today'],
  ['yesterday', 'Yesterday'],
  ['7d', 'Last 7 days'],
  ['30d', 'Last 30 days'],
  ['month', 'This month'],
  ['last-month', 'Last month'],
  ['year', 'This year'],
  ['all', 'All time'],
  ['custom', 'Custom'],
];

export function rangeFor(id: RangeId, custom: Range = { from: null, to: null }, now = new Date()): Range {
  const today = dayKey(now);
  switch (id) {
    case 'today':
      return { from: today, to: today };
    case 'yesterday': {
      const y = dayKey(addDays(now, -1));
      return { from: y, to: y };
    }
    case '7d':
      return { from: dayKey(addDays(now, -6)), to: today };
    case '30d':
      return { from: dayKey(addDays(now, -29)), to: today };
    case 'month':
      return { from: dayKey(new Date(now.getFullYear(), now.getMonth(), 1)), to: today };
    case 'last-month':
      return { from: dayKey(new Date(now.getFullYear(), now.getMonth() - 1, 1)), to: dayKey(new Date(now.getFullYear(), now.getMonth(), 0)) };
    case 'year':
      return { from: `${now.getFullYear()}-01-01`, to: today };
    case 'all':
      return { from: null, to: null };
    case 'custom':
      return custom;
  }
}

export const inRange = (day: string, r: Range) => (!r.from || day >= r.from) && (!r.to || day <= r.to);

export type Totals = {
  cost: number;
  tokens: number;
  sessions: number;
  byDay: Map<string, number>;
  byModel: Map<string, { cost: number; tokens: number }>;
  bySession: Map<string, { cost: number; tokens: number }>;
  firstDay: string | null;
  lastDay: string | null;
};

export function totals(usage: UsageView | null, r: Range, ids?: Set<string>): Totals {
  const t: Totals = { cost: 0, tokens: 0, sessions: 0, byDay: new Map(), byModel: new Map(), bySession: new Map(), firstDay: null, lastDay: null };
  if (!usage) return t;
  for (const s of usage.sessions) {
    if (ids && !ids.has(s.id)) continue;
    let sc = 0;
    let st = 0;
    for (const [day, models] of Object.entries(s.days)) {
      if (!inRange(day, r)) continue;
      for (const [model, [c, k]] of Object.entries(models)) {
        sc += c;
        st += k;
        t.byDay.set(day, (t.byDay.get(day) || 0) + c);
        const m = t.byModel.get(model) || { cost: 0, tokens: 0 };
        m.cost += c;
        m.tokens += k;
        t.byModel.set(model, m);
      }
      if (!t.firstDay || day < t.firstDay) t.firstDay = day;
      if (!t.lastDay || day > t.lastDay) t.lastDay = day;
    }
    if (sc || st) {
      t.sessions++;
      t.cost += sc;
      t.tokens += st;
      t.bySession.set(s.id, { cost: sc, tokens: st });
    }
  }
  return t;
}

/** Every day from..to inclusive (for the chart), capped to keep the chart readable. */
export function daysBetween(from: string, to: string, max = 400): string[] {
  const [fy, fm, fd] = from.split('-').map(Number);
  const [ty, tm, td] = to.split('-').map(Number);
  const out: string[] = [];
  let d = new Date(fy, fm - 1, fd);
  const end = new Date(ty, tm - 1, td);
  while (d <= end && out.length < max) {
    out.push(dayKey(d));
    d = addDays(d, 1);
  }
  return out;
}

export function fmtDay(day: string, opts: Intl.DateTimeFormatOptions = { day: 'numeric', month: 'short', year: 'numeric' }) {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString(undefined, opts);
}
