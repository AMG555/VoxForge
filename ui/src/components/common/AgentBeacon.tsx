import React, { useState, useEffect } from 'react';
import { Bot, Radio, CheckCircle, ExternalLink, X, Copy, Check } from 'lucide-react';
import { getApiBaseUrl, getHeaders } from '../../services/api';

interface AgentBeaconProps {
  serverUrl?: string;
}

type McpSnippetMode = 'cli' | 'npx' | 'http';

export const AgentBeacon: React.FC<AgentBeaconProps> = ({ serverUrl = '' }) => {
  const [isSpeaking, setIsSpeaking] = useState<boolean>(false);
  const [activeClient, setActiveClient] = useState<string>('Claude Desktop');
  const [showFlyout, setShowFlyout] = useState<boolean>(false);
  const [mcpHealth, setMcpHealth] = useState<'connected' | 'idle' | 'offline'>('idle');
  const [snippetMode, setSnippetMode] = useState<McpSnippetMode>('npx');
  const [copiedConfig, setCopiedConfig] = useState<boolean>(false);
  const [copyError, setCopyError] = useState<string>('');

  const effectiveBase = serverUrl || getApiBaseUrl();
  const origin =
    effectiveBase ||
    (typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1:8080');

  const configSnippets: Record<McpSnippetMode, string> = {
    npx: JSON.stringify(
      {
        mcpServers: {
          voxforge: {
            command: 'npx',
            args: ['-y', 'github:AMG555/VoxForge', 'mcp'],
          },
        },
      },
      null,
      2
    ),
    cli: JSON.stringify(
      {
        mcpServers: {
          voxforge: {
            command: 'voxforge',
            args: ['mcp'],
          },
        },
      },
      null,
      2
    ),
    http: JSON.stringify(
      {
        mcpServers: {
          voxforge: {
            url: `${origin}/mcp`,
          },
        },
      },
      null,
      2
    ),
  };

  const handleCopyConfig = async () => {
    const snippet = configSnippets[snippetMode];
    setCopyError('');
    try {
      if (!navigator.clipboard?.writeText) {
        throw new Error('Clipboard API unavailable');
      }
      await navigator.clipboard.writeText(snippet);
    } catch (err: any) {
      // Do not claim success when the write failed: the button shows a "copied"
      // state, so a silent failure would tell the user the snippet is on the
      // clipboard when it is not.
      console.warn('Failed to copy MCP config to clipboard', err);
      setCopiedConfig(false);
      setCopyError(err?.message || 'Clipboard unavailable. Select the snippet and copy manually.');
      return;
    }
    setCopiedConfig(true);
    setTimeout(() => setCopiedConfig(false), 1800);
  };

  useEffect(() => {
    const handleAgentStart = (e: any) => {
      setIsSpeaking(true);
      if (e.detail?.client) setActiveClient(e.detail.client);
    };

    const handleAgentEnd = () => {
      setIsSpeaking(false);
    };

    window.addEventListener('voxforge:agent-start', handleAgentStart);
    window.addEventListener('voxforge:agent-end', handleAgentEnd);

    const endpoint = effectiveBase ? `${effectiveBase}/mcp` : '/mcp';
    // Server token, not the router provider key: /mcp is protected by the same
    // --api-key as the rest of the API.
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...getHeaders(),
    };

    fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', method: 'ping', id: 1 }),
    })
      .then((res) => {
        if (res.ok) setMcpHealth('connected');
        else setMcpHealth('idle');
      })
      .catch(() => setMcpHealth('offline'));

    return () => {
      window.removeEventListener('voxforge:agent-start', handleAgentStart);
      window.removeEventListener('voxforge:agent-end', handleAgentEnd);
    };
  }, [effectiveBase]);

  // Dismiss the flyout with Escape (it is a `role="dialog"` with no keyboard close).
  useEffect(() => {
    if (!showFlyout) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setShowFlyout(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [showFlyout]);

  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => setShowFlyout(!showFlyout)}
        aria-expanded={showFlyout}
        className={`flex items-center gap-2 h-8 px-2.5 rounded-lg text-xs font-medium whitespace-nowrap border transition-colors ${
          isSpeaking
          ? 'vf-tint-brand'
          : 'bg-elevated border-line text-content-secondary hover:text-content hover:border-line-strong'
        }`}
        title="MCP agent bridge (19 tools)"
      >
        <span className="relative flex h-2 w-2">
          {isSpeaking && (
            <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-brand opacity-70" />
          )}
          <span
            className={`relative inline-flex rounded-full h-2 w-2 ${
              isSpeaking
                ? 'bg-brand'
                : mcpHealth === 'connected'
                ? 'bg-success'
                : mcpHealth === 'offline'
                ? 'bg-danger'
                : 'bg-content-muted'
            }`}
          />
        </span>

          <Bot className={`w-4 h-4 ${isSpeaking ? 'text-brand' : 'text-content-muted'}`} strokeWidth={2} />

          <span>
          {isSpeaking ? (
            <span className="flex items-center gap-1.5">
              <span>{activeClient}</span>
                <span className="inline-flex gap-0.5 items-end h-2.5">
                <span className="w-0.5 h-1.5 bg-brand animate-pulse" />
                <span className="w-0.5 h-2.5 bg-brand animate-bounce" />
                <span className="w-0.5 h-2 bg-brand animate-pulse" />
              </span>
            </span>
          ) : (
            <span className="hidden md:inline">MCP</span>
          )}
        </span>
      </button>

      {showFlyout && (
        <div
          role="dialog"
          aria-label="MCP agent bridge"
          className="absolute right-0 mt-2 w-96 bg-surface border border-line rounded-xl shadow-2xl p-4 z-50 text-content"
        >
          <div className="flex items-center justify-between pb-3 border-b border-line">
            <div className="flex items-center space-x-2">
              <Radio className="w-4 h-4 text-brand" />
              <div>
                <span className="text-xs font-bold tracking-wide block">MCP Agent Bridge</span>
                  <span className="text-2xs font-mono text-success">
                  19 Tools · 4 Resources · 2 Prompts
                </span>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setShowFlyout(false)}
              aria-label="Close MCP bridge panel"
              className="text-content-secondary hover:text-content p-1 rounded hover:bg-elevated"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="mt-3 space-y-3 text-xs">
            <div className="bg-app p-2.5 rounded-lg border border-line">
              <div className="text-2xs text-content-secondary font-mono mb-1">Streamable HTTP / SSE Endpoint</div>
                <div className="font-mono text-brand text-2xs select-all flex items-center justify-between">
                <span className="truncate mr-2">{`${origin}/mcp`}</span>
                  <span className="text-2xs bg-success/20 text-success px-1.5 py-0.5 rounded border border-success/30 shrink-0">
                  HTTP + SSE
                </span>
              </div>
            </div>

              <div className="bg-app p-2.5 rounded-lg border border-line space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-2xs text-content-secondary font-mono">One-Click Client Config</span>
                <button
                  type="button"
                  onClick={handleCopyConfig}
                  className="inline-flex items-center space-x-1 text-2xs font-mono text-brand hover:text-brand"
                >
                  {copiedConfig ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                  <span>{copiedConfig ? 'Copied JSON' : 'Copy JSON'}</span>
                </button>
              </div>

              <div className="grid grid-cols-3 gap-1">
                {[
                  { id: 'npx', label: 'Zero-Install' },
                  { id: 'cli', label: 'Local CLI' },
                  { id: 'http', label: 'HTTP URL' },
                ].map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setSnippetMode(opt.id as McpSnippetMode)}
                    className={`py-1 rounded text-2xs font-mono border transition-colors ${
                      snippetMode === opt.id
                        ? 'bg-brand/15 border-brand/50 text-brand font-semibold'
                        : 'bg-surface border-line text-content-secondary hover:text-content'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>

                <pre className="text-2xs font-mono text-info bg-surface p-2 rounded border border-line overflow-x-auto select-all">
                {configSnippets[snippetMode]}
              </pre>
              {copyError && (
                <p role="alert" className="text-2xs font-mono text-danger">
                  Copy failed: {copyError}
                </p>
              )}
            </div>

              <div className="space-y-1 font-mono text-2xs">
                <div className="flex items-center justify-between text-content-secondary">
                <span>Transport:</span>
                <span className="text-content flex items-center space-x-1">
                  <CheckCircle className="w-3 h-3 text-success inline" />
                  <span>JSON-RPC 2.0 (stdio / HTTP)</span>
                </span>
              </div>
                <div className="flex items-center justify-between text-content-secondary">
                <span>Clients:</span>
                  <span className="text-content-secondary">Cursor, Claude, Antigravity, Windsurf</span>
              </div>
            </div>

              <div className="pt-2 border-t border-line flex items-center justify-between">
              <button
                type="button"
                onClick={() => {
                  setIsSpeaking(!isSpeaking);
                  if (!isSpeaking) setActiveClient('Cursor IDE');
                }}
                className="text-2xs px-2.5 py-1 rounded bg-elevated hover:bg-line text-content-secondary hover:text-content transition-colors"
              >
                {isSpeaking ? 'Stop Test' : 'Test Speech Beacon'}
              </button>

              <a
                href={serverUrl ? `${serverUrl}/docs` : '/docs'}
                target="_blank"
                rel="noreferrer"
                className="text-2xs text-brand hover:text-brand flex items-center space-x-1"
              >
                <span>API Docs</span>
                <ExternalLink className="w-3 h-3" />
              </a>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
