import { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import { Dialog, Icon, useAction } from './ui';

type ModelEntry = { id: string; name?: string; api?: string; contextWindow?: number; maxTokens?: number; reasoning?: boolean; input?: string[]; [k: string]: unknown };
type EndpointConfig = { name?: string; baseUrl?: string; api?: string; apiKey?: string; authHeader?: boolean; headers?: Record<string, string>; models?: ModelEntry[]; [k: string]: unknown };
type Endpoints = { file: string; apis: string[]; providers: { id: string; config: EndpointConfig }[] };

const PRESETS: { label: string; id: string; config: EndpointConfig; note: string }[] = [
  { label: 'Ollama', id: 'ollama', config: { name: 'Ollama', baseUrl: 'http://localhost:11434/v1', api: 'openai-completions', apiKey: 'ollama' }, note: 'Ollama ignores the key; Pi needs one to list the models.' },
  { label: 'LM Studio', id: 'lmstudio', config: { name: 'LM Studio', baseUrl: 'http://localhost:1234/v1', api: 'openai-completions', apiKey: 'lm-studio' }, note: 'Start the server in LM Studio (Developer tab) first.' },
  { label: 'vLLM', id: 'vllm', config: { name: 'vLLM', baseUrl: 'http://localhost:8000/v1', api: 'openai-completions', apiKey: 'none' }, note: 'Use the key you started vLLM with (--api-key), if any.' },
  { label: 'llama.cpp server', id: 'llamacpp', config: { name: 'llama.cpp', baseUrl: 'http://localhost:8080/v1', api: 'openai-completions', apiKey: 'none' }, note: "For the llama.cpp router, Pi's own /llama command is simpler." },
  { label: 'LiteLLM proxy', id: 'litellm', config: { name: 'LiteLLM', baseUrl: 'http://localhost:4000/v1', api: 'openai-completions', apiKey: '$LITELLM_API_KEY' }, note: 'The key comes from the LITELLM_API_KEY variable.' },
  { label: 'OpenAI-compatible', id: '', config: { api: 'openai-completions' }, note: 'Any server that speaks the OpenAI chat completions API.' },
  { label: 'Anthropic-compatible', id: '', config: { api: 'anthropic-messages' }, note: 'Any server that speaks the Anthropic Messages API.' },
];

type KeyMode = 'none' | 'literal' | 'env' | 'command';
const keyMode = (k: string | undefined): KeyMode => (!k ? 'none' : k.startsWith('!') ? 'command' : /^\$\{?[A-Za-z_]/.test(k) ? 'env' : 'literal');

export function EndpointsRegion({ onChanged, builtinIds = [] }: { onChanged: () => void; builtinIds?: string[] }) {
  const [data, setData] = useState<Endpoints | null>(null);
  const [edit, setEdit] = useState<{ id: string; originalId?: string; config: EndpointConfig; note?: string; builtin?: boolean } | null>(null);
  const run = useAction();
  const load = useCallback(() => api.get<Endpoints>('/api/endpoints').then(setData, () => {}), []);
  useEffect(() => {
    load();
  }, [load]);
  const done = () => {
    setEdit(null);
    load();
    onChanged();
  };
  return (
    <div className="region">
      <div className="region-head">
        <span className="label grow">Custom endpoints and proxies</span>
        <span className="th">{data?.providers.length ?? '…'}</span>
      </div>
      <p className="small muted" style={{ margin: '10px 0' }}>
        Local and self-hosted models (Ollama, LM Studio, vLLM), gateways, or a built-in provider routed through a proxy. Written to <span className="mono">{data?.file || 'models.json'}</span> with a backup first.
      </p>
      <div className="filters" style={{ marginBottom: 10 }}>
        {PRESETS.map((pr) => (
          <button key={pr.label} className="chip" onClick={() => setEdit({ id: pr.id, config: structuredClone(pr.config), note: pr.note })}>
            <Icon.plus /> {pr.label}
          </button>
        ))}
        {builtinIds.length > 0 && (
          <button className="chip" onClick={() => setEdit({ id: '', config: {}, builtin: true, note: "Only the base URL changes; the provider's models and sign-in stay as they are." })}>
            <Icon.plus /> Proxy for a built-in provider
          </button>
        )}
      </div>
      <div className="lines">
        {data?.providers.map((e) => (
          <div key={e.id} className="line" style={{ gridTemplateColumns: 'minmax(0,1fr) minmax(0,1.4fr) auto' }}>
            <div>
              <div className="title">{e.config.name || e.id}</div>
              <div className="small muted mono">{e.id}</div>
            </div>
            <div className="small" style={{ minWidth: 0 }}>
              <div className="mono ellipsis">{e.config.baseUrl || '(built-in URL)'}</div>
              <div className="muted ellipsis">
                {e.config.api || 'built-in API'} · {e.config.models?.length ? `${e.config.models.length} model${e.config.models.length === 1 ? '' : 's'}` : 'its own models'}
                {e.config.apiKey ? ` · key: ${keyMode(e.config.apiKey) === 'literal' ? 'stored' : e.config.apiKey}` : ''}
              </div>
            </div>
            <div style={{ display: 'flex', gap: 4 }}>
              <button className="btn ghost sm" onClick={() => setEdit({ id: e.id, originalId: e.id, config: structuredClone(e.config), builtin: builtinIds.includes(e.id) })}>Edit</button>
              <button className="icon-btn" aria-label={`Remove ${e.id}`} onClick={() => confirm(`Remove ${e.id} from models.json?`) && run(() => api.post('/api/endpoints/remove', { id: e.id }).then(done), 'Removed (backup kept)')}>
                <Icon.trash />
              </button>
            </div>
          </div>
        ))}
        {data && !data.providers.length && <div className="line muted small">None yet.</div>}
      </div>
      {edit && data && <EndpointDialog {...edit} apis={data.apis} builtinIds={builtinIds} onClose={() => setEdit(null)} onSaved={done} />}
    </div>
  );
}

function EndpointDialog({ id: id0, originalId, config: c0, note, builtin, apis, builtinIds, onClose, onSaved }: { id: string; originalId?: string; config: EndpointConfig; note?: string; builtin?: boolean; apis: string[]; builtinIds: string[]; onClose: () => void; onSaved: () => void }) {
  const [id, setId] = useState(id0);
  const [c, setC] = useState<EndpointConfig>(c0);
  const [mode, setMode] = useState<KeyMode>(keyMode(c0.apiKey));
  const [discovered, setDiscovered] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const run = useAction();
  const set = (patch: Partial<EndpointConfig>) => setC((x) => ({ ...x, ...patch }));
  const models = c.models || [];
  const setModels = (m: ModelEntry[]) => set({ models: m });
  const isBuiltin = builtin || builtinIds.includes(id);

  const discover = async () => {
    const r = await run(() => api.post<{ models: string[] }>('/api/endpoints/discover', { baseUrl: c.baseUrl, apiKey: c.apiKey, id: originalId }));
    if (r) setDiscovered(r.models);
  };
  const save = async () => {
    setBusy(true);
    const ok = await run(() => api.post('/api/endpoints/save', { id: id.trim(), originalId, config: c, builtin: isBuiltin }), 'Saved to models.json');
    setBusy(false);
    if (ok) onSaved();
  };

  return (
    <Dialog
      title={originalId ? `Edit ${originalId}` : builtin ? 'Proxy for a built-in provider' : 'New endpoint'}
      onClose={onClose}
      wide
      footer={
        <>
          <button className="btn ghost" onClick={onClose}>Cancel</button>
          <button className="btn" onClick={save} disabled={busy || !id.trim() || (!isBuiltin && (!c.baseUrl || !c.api))}>
            {busy ? <span className="spin" /> : null} Save
          </button>
        </>
      }
    >
      {note && <p className="muted" style={{ margin: 0 }}>{note}</p>}
      <div className="grid2">
        <label className="stack">
          <span className="label">Provider id</span>
          {builtin && !originalId ? (
            <select className="field" value={id} onChange={(e) => setId(e.target.value)}>
              <option value="">Choose…</option>
              {builtinIds.map((b) => (
                <option key={b} value={b}>{b}</option>
              ))}
            </select>
          ) : (
            <input className="field mono" value={id} onChange={(e) => setId(e.target.value)} placeholder="my-server" spellCheck={false} />
          )}
          <span className="small muted">Used in model names: {id || 'id'}/model</span>
        </label>
        {!isBuiltin && (
          <label className="stack">
            <span className="label">Display name</span>
            <input className="field" value={c.name || ''} onChange={(e) => set({ name: e.target.value })} />
          </label>
        )}
        <label className="stack">
          <span className="label">Base URL</span>
          <input className="field mono" value={c.baseUrl || ''} onChange={(e) => set({ baseUrl: e.target.value })} placeholder="http://localhost:11434/v1" spellCheck={false} />
        </label>
        {!isBuiltin && (
          <label className="stack">
            <span className="label">API</span>
            <select className="field" value={c.api || ''} onChange={(e) => set({ api: e.target.value })}>
              <option value="">Choose…</option>
              {apis.map((a) => (
                <option key={a} value={a}>{a}</option>
              ))}
            </select>
          </label>
        )}
      </div>

      {!isBuiltin && (
        <>
          <div className="stack">
            <span className="label">API key</span>
            <div className="filters">
              {(['none', 'literal', 'env', 'command'] as KeyMode[]).map((m) => (
                <button
                  key={m}
                  className={`chip${mode === m ? ' active' : ''}`}
                  onClick={() => {
                    setMode(m);
                    set({ apiKey: m === 'none' ? undefined : m === 'env' ? '$' : m === 'command' ? '!' : '' });
                  }}
                >
                  {m === 'none' ? 'none' : m === 'literal' ? 'the key itself' : m === 'env' ? 'environment variable' : 'command'}
                </button>
              ))}
            </div>
            {mode !== 'none' && (
              <input
                className="field mono"
                type={mode === 'literal' ? 'password' : 'text'}
                autoComplete="off"
                value={mode === 'env' ? (c.apiKey || '').replace(/^\$\{?|\}$/g, '') : mode === 'command' ? (c.apiKey || '').replace(/^!/, '') : c.apiKey || ''}
                onChange={(e) => set({ apiKey: mode === 'env' ? `$${e.target.value.trim()}` : mode === 'command' ? `!${e.target.value}` : e.target.value })}
                placeholder={mode === 'env' ? 'MY_SERVER_API_KEY' : mode === 'command' ? 'op read "op://Private/Server/key"' : 'sk-…'}
                spellCheck={false}
              />
            )}
            <label className="check">
              <input type="checkbox" checked={!!c.authHeader} onChange={(e) => set({ authHeader: e.target.checked || undefined })} /> Send the key as <span className="mono">Authorization: Bearer</span>
            </label>
          </div>

          <div className="region-head" style={{ marginTop: 4 }}>
            <span className="label grow">Models</span>
            <button className="btn ghost sm" onClick={discover} disabled={!c.baseUrl}>
              <Icon.refresh /> Ask the server
            </button>
            <button className="btn ghost sm" onClick={() => setModels([...models, { id: '' }])}>
              <Icon.plus /> Model
            </button>
          </div>
          {discovered && (
            <div className="filters">
              {discovered.length ? (
                discovered.map((m) => (
                  <button key={m} className={`chip${models.some((x) => x.id === m) ? ' active' : ''}`} onClick={() => (models.some((x) => x.id === m) ? setModels(models.filter((x) => x.id !== m)) : setModels([...models, { id: m }]))}>
                    {m}
                  </button>
                ))
              ) : (
                <span className="small muted">The server listed no models.</span>
              )}
            </div>
          )}
          <div className="lines">
            {models.map((m, i) => (
              <div key={i} className="line" style={{ gridTemplateColumns: 'minmax(0,1.6fr) 110px 100px auto auto auto', gap: 8, padding: '6px 0' }}>
                <input className="field sm mono" value={m.id} placeholder="model id" onChange={(e) => setModels(models.map((x, j) => (j === i ? { ...x, id: e.target.value } : x)))} />
                <input className="field sm" type="number" placeholder="context" title="Context window (tokens)" value={m.contextWindow ?? ''} onChange={(e) => setModels(models.map((x, j) => (j === i ? { ...x, contextWindow: e.target.value ? Number(e.target.value) : undefined } : x)))} />
                <input className="field sm" type="number" placeholder="max out" title="Maximum output tokens" value={m.maxTokens ?? ''} onChange={(e) => setModels(models.map((x, j) => (j === i ? { ...x, maxTokens: e.target.value ? Number(e.target.value) : undefined } : x)))} />
                <label className="check small" title="Supports thinking">
                  <input type="checkbox" checked={!!m.reasoning} onChange={(e) => setModels(models.map((x, j) => (j === i ? { ...x, reasoning: e.target.checked || undefined } : x)))} /> thinking
                </label>
                <label className="check small" title="Accepts images">
                  <input type="checkbox" checked={!!m.input?.includes('image')} onChange={(e) => setModels(models.map((x, j) => (j === i ? { ...x, input: e.target.checked ? ['text', 'image'] : undefined } : x)))} /> images
                </label>
                <button className="icon-btn sm" aria-label="Remove model" onClick={() => setModels(models.filter((_, j) => j !== i))}>
                  <Icon.close />
                </button>
              </div>
            ))}
            {!models.length && <div className="line small muted">Add the models to use, or ask the server for its list.</div>}
          </div>
        </>
      )}
    </Dialog>
  );
}
