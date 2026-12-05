// Prepaid credit balances, read from the providers that publish one for an ordinary API key.
// Keys are resolved through Pi's SDK (the same key Pi would use) and only ever sent to that provider.
import { createRuntime } from './providers.mjs';

const TIMEOUT = 10_000;

async function getJson(url, key, extraHeaders = {}) {
  const res = await fetch(url, { headers: { Authorization: `Bearer ${key}`, Accept: 'application/json', ...extraHeaders }, signal: AbortSignal.timeout(TIMEOUT) });
  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {}
  if (!res.ok) throw new Error(`${res.status} ${body?.error?.message || body?.message || text.slice(0, 160)}`.trim());
  return body;
}

const num = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));

/** providerId -> reader. Each returns { balance, currency, lines: [label, value][] }. */
const READERS = {
  openrouter: async (key) => {
    const [credits, info] = await Promise.all([getJson('https://openrouter.ai/api/v1/credits', key).catch((e) => ({ error: e.message })), getJson('https://openrouter.ai/api/v1/key', key).catch(() => null)]);
    const lines = [];
    const k = info?.data;
    if (k) {
      if (num(k.usage) !== null) lines.push(['This key, all time', num(k.usage)]);
      if (num(k.usage_monthly) !== null) lines.push(['This key, this month', num(k.usage_monthly)]);
      if (num(k.usage_daily) !== null) lines.push(['This key, today', num(k.usage_daily)]);
      if (num(k.limit_remaining) !== null) lines.push(['Key limit left', num(k.limit_remaining)]);
    }
    if (credits?.data) {
      const total = num(credits.data.total_credits);
      const used = num(credits.data.total_usage);
      lines.unshift(['Bought', total], ['Used', used]);
      return { balance: total !== null && used !== null ? total - used : null, currency: 'USD', lines };
    }
    // keys without account access still report their own limit
    if (k && num(k.limit_remaining) !== null) return { balance: num(k.limit_remaining), currency: 'USD', lines, note: 'remaining limit of this key' };
    throw new Error(credits?.error || 'no balance returned');
  },
  deepseek: async (key) => {
    const b = await getJson('https://api.deepseek.com/user/balance', key);
    const infos = Array.isArray(b?.balance_infos) ? b.balance_infos : [];
    const main = infos.find((i) => i.currency === 'USD') || infos[0];
    if (!main) throw new Error('no balance returned');
    return {
      balance: num(main.total_balance),
      currency: main.currency || 'USD',
      lines: infos.flatMap((i) => [[`Topped up (${i.currency})`, num(i.topped_up_balance)], [`Granted (${i.currency})`, num(i.granted_balance)]]),
      note: b.is_available === false ? 'balance too low to make requests' : undefined,
    };
  },
  moonshotai: async (key) => moonshot('https://api.moonshot.ai/v1/users/me/balance', key, 'USD'),
  'moonshotai-cn': async (key) => moonshot('https://api.moonshot.cn/v1/users/me/balance', key, 'CNY'),
  'vercel-ai-gateway': async (key) => {
    const b = await getJson('https://ai-gateway.vercel.sh/v1/credits', key);
    return { balance: num(b?.balance), currency: 'USD', lines: [['Used', num(b?.total_used)]] };
  },
};

async function moonshot(url, key, currency) {
  const b = await getJson(url, key);
  const d = b?.data || {};
  return { balance: num(d.available_balance), currency, lines: [['Cash', num(d.cash_balance)], ['Vouchers', num(d.voucher_balance)]] };
}

/** Where to see credits and spending for providers without a balance API. */
const BILLING = {
  anthropic: 'https://console.anthropic.com/settings/billing',
  openai: 'https://platform.openai.com/settings/organization/billing/overview',
  openrouter: 'https://openrouter.ai/settings/credits',
  deepseek: 'https://platform.deepseek.com/usage',
  groq: 'https://console.groq.com/settings/billing',
  xai: 'https://console.x.ai',
  together: 'https://api.together.ai/settings/billing',
  fireworks: 'https://fireworks.ai/account/billing',
  mistral: 'https://admin.mistral.ai/organization/usage',
  google: 'https://aistudio.google.com/usage',
  moonshotai: 'https://platform.moonshot.ai/console/account',
  'vercel-ai-gateway': 'https://vercel.com/dashboard',
};

let cache = null;

/** Balances for every connected provider; cached a minute unless refresh is asked for. */
export async function listCredits({ refresh = false } = {}) {
  if (!refresh && cache && Date.now() - cache.at < 60_000) return cache.data;
  const rt = await createRuntime();
  const out = [];
  await Promise.all(
    rt.getProviders().map(async (p) => {
      let check;
      try {
        check = await rt.checkAuth(p.id);
      } catch {}
      if (!check) return;
      const row = { id: p.id, name: p.name, source: check.source || null, billingUrl: BILLING[p.id] || null, status: 'unsupported', balance: null, currency: null, lines: [], note: null, error: null };
      if (check.type === 'oauth') {
        row.note = 'signed in with an account: limits are on the provider site';
      } else if (READERS[p.id]) {
        try {
          const auth = await rt.getAuth(p.id);
          const key = auth?.auth?.apiKey;
          if (!key) throw new Error('no API key to ask with');
          Object.assign(row, await READERS[p.id](key), { status: 'ok' });
        } catch (e) {
          row.status = 'error';
          row.error = String(e?.message || e).slice(0, 300);
        }
      }
      out.push(row);
    }),
  );
  const rank = { ok: 0, error: 1, unsupported: 2 };
  out.sort((a, b) => rank[a.status] - rank[b.status] || a.name.localeCompare(b.name));
  const data = { checkedAt: new Date().toISOString(), providers: out };
  cache = { at: Date.now(), data };
  return data;
}
