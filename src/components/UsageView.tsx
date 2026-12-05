import { useCallback, useEffect, useMemo, useState } from 'react';
import { api, ago, compact, money, shortPath } from '../api';
import { RANGES, daysBetween, fmtDay, rangeFor, refreshUsage, totals, useUsage, dayKey, type Range, type RangeId } from '../usage';
import { Icon } from './ui';

type Credit = { id: string; name: string; source: string | null; billingUrl: string | null; status: 'ok' | 'error' | 'unsupported'; balance: number | null; currency: string | null; lines: [string, number | null][]; note: string | null; error: string | null };
type Credits = { checkedAt: string; providers: Credit[] };
const cash = (n: number | null, cur: string | null) => (n === null ? '–' : cur && cur !== 'USD' ? `${n.toFixed(2)} ${cur}` : money(n));

const RANGE_KEY = 'pc-usage-range';

function loadRange(): { id: RangeId; custom: Range } {
  try {
    const v = JSON.parse(localStorage.getItem(RANGE_KEY) || 'null');
    if (v && RANGES.some(([id]) => id === v.id)) return v;
  } catch {}
  return { id: '30d', custom: { from: null, to: null } };
}

export function UsageView({ home, onOpenSession }: { home: string; onOpenSession: (id: string) => void }) {
  const { usage, failed, updatedAt, refreshing } = useUsage();
  const [credits, setCredits] = useState<Credits | null>(null);
  const [creditsBusy, setCreditsBusy] = useState(false);
  const [creditsErr, setCreditsErr] = useState<string | null>(null);
  const loadCredits = useCallback((force = false) => {
    setCreditsBusy(true);
    return api
      .get<Credits>(`/api/credits${force ? '?refresh=1' : ''}`)
      .then(
        (c) => {
          setCredits(c);
          setCreditsErr(null);
        },
        (e) => setCreditsErr(e.message),
      )
      .finally(() => setCreditsBusy(false));
  }, []);
  useEffect(() => {
    loadCredits();
  }, [loadCredits]);
  const refreshAll = () => {
    refreshUsage();
    loadCredits(true);
  };
  const [sel, setSel] = useState(loadRange);
  const [groupBy, setGroupBy] = useState<'session' | 'folder'>('session');
  const choose = (next: { id: RangeId; custom: Range }) => {
    setSel(next);
    localStorage.setItem(RANGE_KEY, JSON.stringify(next));
  };
  const range = rangeFor(sel.id, sel.custom);
  const t = useMemo(() => totals(usage, range), [usage, range.from, range.to]);

  const info = useMemo(() => new Map((usage?.sessions || []).map((s) => [s.id, s])), [usage]);
  const chartFrom = range.from || t.firstDay;
  const chartTo = range.to || t.lastDay || dayKey(new Date());
  const chartDays = chartFrom && chartTo ? daysBetween(chartFrom, chartTo) : [];
  const max = Math.max(0, ...chartDays.map((d) => t.byDay.get(d) || 0));
  const spanDays = chartDays.length || 1;

  const rows = useMemo(() => {
    if (groupBy === 'session')
      return [...t.bySession.entries()]
        .map(([id, v]) => ({ key: id, label: info.get(id)?.title || id, sub: shortPath(info.get(id)?.cwd, home), ...v, id }))
        .sort((a, b) => b.cost - a.cost);
    const byFolder = new Map<string, { cost: number; tokens: number; n: number }>();
    for (const [id, v] of t.bySession) {
      const cwd = info.get(id)?.cwd || '(unknown folder)';
      const f = byFolder.get(cwd) || { cost: 0, tokens: 0, n: 0 };
      f.cost += v.cost;
      f.tokens += v.tokens;
      f.n++;
      byFolder.set(cwd, f);
    }
    return [...byFolder.entries()].map(([cwd, v]) => ({ key: cwd, label: shortPath(cwd, home), sub: `${v.n} sessions`, cost: v.cost, tokens: v.tokens, id: null as string | null })).sort((a, b) => b.cost - a.cost);
  }, [groupBy, t, info, home]);
  const [shown, setShown] = useState(25);

  const models = [...t.byModel.entries()].sort((a, b) => b[1].cost - a[1].cost);
  const rangeLabel = range.from && range.to ? (range.from === range.to ? fmtDay(range.from) : `${fmtDay(range.from)} – ${fmtDay(range.to)}`) : range.from ? `from ${fmtDay(range.from)}` : range.to ? `until ${fmtDay(range.to)}` : 'All time';

  return (
    <div className="page">
      <div className="page-inner">
        <div className="page-head">
          <h1 className="display">Usage</h1>
          <p>What Pi sessions on this PC cost, by the day each model call was made. Read from the session files, so it includes sessions run in a terminal. Costs are Pi's own estimate per call.</p>
        </div>

        <div className="toolbar">
          <div className="filters">
            {RANGES.map(([id, label]) => (
              <button key={id} className={`chip${sel.id === id ? ' active' : ''}`} onClick={() => choose({ id, custom: id === 'custom' && !sel.custom.from && !sel.custom.to ? rangeFor('30d') : sel.custom })}>
                {label}
              </button>
            ))}
          </div>
          {sel.id === 'custom' && (
            <span style={{ display: 'inline-flex', gap: 8, alignItems: 'center' }}>
              <input type="date" className="field sm" value={sel.custom.from || ''} max={sel.custom.to || undefined} onChange={(e) => choose({ id: 'custom', custom: { ...sel.custom, from: e.target.value || null } })} />
              <span className="muted">to</span>
              <input type="date" className="field sm" value={sel.custom.to || ''} min={sel.custom.from || undefined} onChange={(e) => choose({ id: 'custom', custom: { ...sel.custom, to: e.target.value || null } })} />
            </span>
          )}
          <span className="grow" />
          <span className="th" title="Costs refresh by themselves after each reply and every two minutes">
            {updatedAt ? `updated ${ago(updatedAt)}` : ''}
          </span>
          <button className="btn ghost sm" onClick={refreshAll} disabled={refreshing || creditsBusy} title="Read the session files again and ask providers for their balances">
            {refreshing || creditsBusy ? <span className="spin" /> : <Icon.refresh />} Refresh
          </button>
        </div>

        {failed && !usage ? (
          <div className="note warn">Usage needs the updated Pi Console server. Quit Pi Console (with no session working) and open it again.</div>
        ) : !usage ? (
          <div className="note"><span className="spin" /> Reading session files…</div>
        ) : (
          <>
            <div className="kpis">
              <div className="kpi">
                <span className="label">Total cost · {rangeLabel}</span>
                <div className="num">{money(t.cost)}</div>
              </div>
              <div className="kpi">
                <span className="label">Tokens</span>
                <div className="num">{compact(t.tokens)}</div>
              </div>
              <div className="kpi">
                <span className="label">Sessions with usage</span>
                <div className="num">{t.sessions.toLocaleString()}</div>
              </div>
              <div className="kpi">
                <span className="label">Per day</span>
                <div className="num">{money(t.cost / spanDays)}</div>
              </div>
            </div>

            {chartDays.length > 1 && (
              <div className="region">
                <div className="region-head"><span className="label grow">By day</span><span className="th">peak {money(max)}</span></div>
                <div className="bars" role="img" aria-label={`Cost per day, ${rangeLabel}`}>
                  {chartDays.map((d) => {
                    const v = t.byDay.get(d) || 0;
                    return (
                      <div key={d} className="bar" title={`${fmtDay(d, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })}: ${money(v)}`}>
                        <i style={{ height: max ? `${Math.max(v ? 2 : 0, (v / max) * 100)}%` : 0 }} />
                      </div>
                    );
                  })}
                </div>
                <div className="bars-axis th">
                  <span>{fmtDay(chartDays[0])}</span>
                  <span>{fmtDay(chartDays[chartDays.length - 1])}</span>
                </div>
              </div>
            )}

            <div className="region">
              <div className="region-head">
                <span className="label grow">Credit left at providers</span>
                <span className="th">{credits ? `checked ${ago(credits.checkedAt)}` : ''}</span>
              </div>
              {creditsErr && <div className="note warn" style={{ marginTop: 10 }}>{creditsErr}</div>}
              <div className="lines">
                {!credits && !creditsErr && (
                  <div className="line small muted">
                    <span className="spin" /> Asking providers…
                  </div>
                )}
                {credits?.providers.map((c) => (
                  <div key={c.id} className="line credit-line">
                    <div style={{ minWidth: 0 }}>
                      <div>{c.name}</div>
                      <div className="small muted ellipsis">{c.source}</div>
                    </div>
                    <div className="small" style={{ minWidth: 0 }}>
                      {c.status === 'ok' ? (
                        <span className="muted">
                          {c.lines.filter(([, v]) => v !== null).map(([k, v]) => `${k} ${cash(v, c.currency)}`).join(' · ')}
                          {c.note ? ` · ${c.note}` : ''}
                        </span>
                      ) : c.status === 'error' ? (
                        <span className="crit-text">Could not read the balance: {c.error}</span>
                      ) : (
                        <span className="muted">{c.note || 'This provider has no balance API for ordinary keys.'}</span>
                      )}
                    </div>
                    <b className={`num-cell${c.status === 'ok' && c.balance !== null && c.balance < 1 ? ' crit-text' : ''}`}>{c.status === 'ok' ? cash(c.balance, c.currency) : ''}</b>
                    <span>
                      {c.billingUrl && (
                        <button className="linkish small" onClick={() => api.post('/api/open', { url: c.billingUrl })}>
                          Billing
                        </button>
                      )}
                    </span>
                  </div>
                ))}
                {credits && !credits.providers.length && <div className="line small muted">No connected providers.</div>}
              </div>
              <p className="small muted" style={{ margin: '8px 0 0' }}>
                Balances come straight from the providers that publish one (OpenRouter, DeepSeek, Moonshot, Vercel AI Gateway). The costs above are Pi's own estimate from the session files and can differ from what a provider bills.
              </p>
            </div>

            <div className="region">
              <div className="region-head"><span className="label grow">By model</span><span className="th">{models.length}</span></div>
              <div className="lines">
                {models.length ? (
                  models.map(([m, v]) => (
                    <div key={m} className="line usage-line">
                      <span className="ellipsis mono small">{m}</span>
                      <span className="share"><i style={{ width: `${t.cost ? (v.cost / t.cost) * 100 : 0}%` }} /></span>
                      <span className="th">{compact(v.tokens)} tok</span>
                      <b className="num-cell">{money(v.cost)}</b>
                    </div>
                  ))
                ) : (
                  <div className="line muted small">No usage in this range.</div>
                )}
              </div>
            </div>

            <div className="region">
              <div className="region-head">
                <span className="label grow">Top {groupBy === 'session' ? 'sessions' : 'folders'}</span>
                <button className={`chip${groupBy === 'session' ? ' active' : ''}`} onClick={() => setGroupBy('session')}>Sessions</button>
                <button className={`chip${groupBy === 'folder' ? ' active' : ''}`} onClick={() => setGroupBy('folder')}>Folders</button>
              </div>
              <div className="lines">
                {rows.slice(0, shown).map((r) => (
                  <div key={r.key} className="line usage-line">
                    <span className="ellipsis">
                      {r.id ? (
                        <button className="linkish" onClick={() => onOpenSession(r.id!)} title="Open this session">{r.label}</button>
                      ) : (
                        r.label
                      )}
                      {r.sub ? <span className="muted small"> · {r.sub}</span> : null}
                    </span>
                    <span className="share"><i style={{ width: `${t.cost ? (r.cost / t.cost) * 100 : 0}%` }} /></span>
                    <span className="th">{compact(r.tokens)} tok</span>
                    <b className="num-cell">{money(r.cost)}</b>
                  </div>
                ))}
                {!rows.length && <div className="line muted small">No usage in this range.</div>}
              </div>
              {rows.length > shown && (
                <div style={{ paddingTop: 10 }}>
                  <button className="linkish small" onClick={() => setShown(shown + 50)}>Show {Math.min(50, rows.length - shown)} more of {rows.length - shown}</button>
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
