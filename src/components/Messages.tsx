import { memo, useState } from 'react';
import type { AgentMessage, Block } from '../types';
import { compact } from '../api';
import { Icon, Markdown } from './ui';

export type ToolRun = { toolName: string; args: Record<string, unknown>; partialResult?: { content?: Block[] } };

function textOf(content: AgentMessage['content']): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((b): b is Extract<Block, { type: 'text' }> => b.type === 'text').map((b) => b.text).join('\n');
}
function imagesOf(content: AgentMessage['content']) {
  return Array.isArray(content) ? content.filter((b): b is Extract<Block, { type: 'image' }> => b.type === 'image') : [];
}

function argSummary(name: string, args: Record<string, unknown> | undefined, argsText?: string) {
  if (!args || !Object.keys(args).length) return argsText ? argsText.slice(0, 200) : '';
  const pick = (k: string) => (typeof args[k] === 'string' ? (args[k] as string) : null);
  const s = pick('command') || pick('path') || pick('file_path') || pick('filePath') || pick('url') || pick('query') || pick('pattern') || pick('code');
  if (s) return s.split('\n')[0].slice(0, 300);
  return JSON.stringify(args).slice(0, 300);
}

function resultText(content: Block[] | undefined) {
  if (!Array.isArray(content)) return '';
  return content.map((b) => (b.type === 'text' ? b.text : b.type === 'image' ? '[image]' : '')).join('\n');
}

const ToolBlock = memo(function ToolBlock({ name, args, argsText, result, running }: { name: string; args?: Record<string, unknown>; argsText?: string; result?: AgentMessage; running?: ToolRun }) {
  const [open, setOpen] = useState(false);
  const err = !!result?.isError;
  const out = result ? resultText(result.content as Block[]) : running?.partialResult ? resultText(running.partialResult.content) : '';
  const state = result ? (err ? 'error' : 'done') : running ? 'running' : 'waiting';
  return (
    <div className="tool">
      <div className="tool-head" onClick={() => setOpen(!open)}>
        <span className="tool-name">{name.replace(/^mcp__/, 'mcp · ').replace(/__/g, ' · ')}</span>
        <span className="tool-arg">{argSummary(name, args, argsText)}</span>
        {state === 'running' && <span className="spin" title="running" />}
        {state === 'error' && <span className="chip crit">error</span>}
        {state === 'waiting' && <span className="th">…</span>}
      </div>
      {open && (
        <div className="tool-body">
          {args && Object.keys(args).length > 0 && <pre className="mono">{JSON.stringify(args, null, 2)}</pre>}
          {out ? <pre className={`mono${err ? ' err' : ''}`}>{out.length > 60000 ? out.slice(0, 60000) + '\n…' : out}</pre> : <div className="muted small">{state === 'running' ? 'Running…' : 'No output yet.'}</div>}
        </div>
      )}
    </div>
  );
});

export const MessageView = memo(function MessageView({
  m,
  results,
  running,
  streaming,
  onFork,
}: {
  m: AgentMessage;
  results: Map<string, AgentMessage>;
  running?: Record<string, ToolRun>;
  streaming?: boolean;
  onFork?: () => void;
}) {
  if (m.role === 'user') {
    const imgs = imagesOf(m.content);
    return (
      <div className="msg user">
        <div className="inner">
          <div className="who">
            <span className="label">You</span>
            {onFork && (
              <span className="actions">
                <button className="btn ghost sm" onClick={onFork} title="Start a new session from this message">
                  <Icon.fork /> Fork from here
                </button>
              </span>
            )}
          </div>
          <div className="body">{textOf(m.content)}</div>
          {imgs.length > 0 && (
            <div className="attachments" style={{ marginTop: 8 }}>
              {imgs.map((b, i) => (
                <img key={i} src={`data:${b.mimeType};base64,${b.data}`} alt="" />
              ))}
            </div>
          )}
        </div>
      </div>
    );
  }
  if (m.role === 'assistant') {
    const blocks = Array.isArray(m.content) ? m.content : [];
    const lastText = blocks.map((b, i) => (b.type === 'text' ? i : -1)).filter((i) => i >= 0).pop();
    return (
      <div className="msg assistant">
        <div className="who">
          <span className="label">Pi</span>
          {m.model && <span className="th">{m.model}</span>}
          {!!m.usage?.totalTokens && !streaming && <span className="th">{compact(m.usage.totalTokens)} tok</span>}
        </div>
        {blocks.map((b, i) => {
          if (b.type === 'thinking')
            return b.thinking ? (
              <details key={i} className="thinking" open={streaming && i === blocks.length - 1}>
                <summary className="th">Thinking</summary>
                {b.thinking}
              </details>
            ) : null;
          if (b.type === 'text') return <Markdown key={i} text={b.text} streaming={streaming && i === lastText && i === blocks.length - 1} />;
          if (b.type === 'toolCall') return <ToolBlock key={b.id || i} name={b.name} args={b.arguments} argsText={b.argsText} result={results.get(b.id)} running={running?.[b.id]} />;
          return null;
        })}
        {streaming && !blocks.length && <span className="spin" />}
        {m.stopReason === 'error' && <div className="note crit small" style={{ marginTop: 8 }}>Error: {m.errorMessage || 'the model call failed'}</div>}
        {m.stopReason === 'aborted' && <div className="th" style={{ marginTop: 6 }}>Stopped</div>}
        {m.stopReason === 'length' && <div className="note warn small" style={{ marginTop: 8 }}>Cut off at the model's output limit.</div>}
      </div>
    );
  }
  if (m.role === 'bashExecution') {
    return (
      <div className="msg">
        <div className="who"><span className="label">Shell</span>{m.exitCode ? <span className="chip crit">exit {m.exitCode}</span> : null}</div>
        <ToolBlock name="bash" args={{ command: m.command }} result={{ role: 'toolResult', isError: !!m.exitCode, content: [{ type: 'text', text: m.output || '' }] }} />
      </div>
    );
  }
  if (m.role === 'compactionSummary' || m.role === 'branchSummary') {
    return (
      <div className="msg notice">
        <details>
          <summary style={{ cursor: 'pointer' }}>
            <span className="th">{m.role === 'compactionSummary' ? `Compacted${m.tokensBefore ? ` ${compact(m.tokensBefore)} tokens` : ''}` : 'Summary of another branch'}</span>
          </summary>
          <Markdown text={m.summary || ''} />
        </details>
      </div>
    );
  }
  if (m.role === 'custom') {
    return (
      <div className="msg notice">
        <span className="th">{m.customType}</span> {textOf(m.content).slice(0, 2000)}
      </div>
    );
  }
  if (m.role === 'notice') return <div className="msg notice">{m.text}</div>;
  return null;
});
