import React, { useState, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { Bot, Radio, CheckCircle, ExternalLink, X, Copy, Check } from 'lucide-react';
import { getApiBaseUrl, getHeaders } from '../../services/api';
import { useDialogFocus } from '../../hooks/useDialogFocus';

interface AgentBeaconProps {
  serverUrl?: string;
}

type McpSnippetMode = 'cli' | 'npx' | 'http';

interface FlyoutPosition {
  top: number;
  left: number;
  width: number;
  maxHeight: number;
}

/**
 * Anchor the portalled flyout to the trigger in viewport coordinates so it
 * escapes the header stacking context (timeline rulers/playheads paint above
 * the header's z-20 layer) and stays fully visible on short/narrow windows.
 */
function computeFlyoutPosition(trigger: HTMLElement | null): FlyoutPosition {
  const margin = 12;
  const gap = 8;
  const viewportWidth = typeof window !== 'undefined' ? window.innerWidth : 1280;
  const viewportHeight = typeof window !== 'undefined' ? window.innerHeight : 800;
  const width = Math.min(384, Math.max(220, viewportWidth - margin * 2));
  const rect = trigger?.getBoundingClientRect();
  const anchorRight = rect ? rect.right : viewportWidth - margin;
  const anchorBottom = rect ? rect.bottom : 44;
  const left = Math.min(
    Math.max(margin, anchorRight - width),
    Math.max(margin, viewportWidth - width - margin)
  );
  const top = Math.max(margin, anchorBottom + gap);
  return {
    top,
    left,
    width,
    maxHeight: Math.max(220, viewportHeight - top - margin),
  };
}

export const AgentBeacon: React.FC<AgentBeaconProps> = ({ serverUrl = '' }) => {
  const [isSpeaking, setIsSpeaking] = useState<boolean>(false);
  const [activeClient, setActiveClient] = useState<string>('Claude Desktop');
  const [showFlyout, setShowFlyout] = useState<boolean>(false);
  const [mcpHealth, setMcpHealth] = useState<'connected' | 'idle' | 'offline'>('idle');
  const [snippetMode, setSnippetMode] = useState<McpSnippetMode>('npx');
  const [copiedConfig, setCopiedConfig] = useState<boolean>(false);
  const [copyError, setCopyError] = useState<string>('');
  const [flyoutPos, setFlyoutPos] = useState<FlyoutPosition | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const flyoutRef = useDialogFocus<HTMLDivElement>(showFlyout);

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

  // Dismiss the flyout with Escape or an outside click, keep it anchored to the
  // trigger as the viewport changes, and move focus into it while open
  // (useDialogFocus traps Tab and restores the trigger on close).
  useEffect(() => {
    if (!showFlyout) return;
    const updatePosition = () => setFlyoutPos(computeFlyoutPosition(triggerRef.current));
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setShowFlyout(false);
    };
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node;
      const insideTrigger = containerRef.current?.contains(target) ?? false;
      const insideFlyout = flyoutRef.current?.contains(target) ?? false;
      if (!insideTrigger && !insideFlyout) {
        setShowFlyout(false);
      }
    };
    updatePosition();
    window.addEventListener('keydown', onKey);
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    document.addEventListener('pointerdown', onPointerDown);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
      document.removeEventListener('pointerdown', onPointerDown);
    };
  }, [showFlyout]);

  const toggleFlyout = () => {
    if (showFlyout) {
      setShowFlyout(false);
      return;
    }
    setFlyoutPos(computeFlyoutPosition(triggerRef.current));
    setShowFlyout(true);
  };

  return (
    <div ref={containerRef} className="relative">
      <button
        ref={triggerRef}
        type="button"
        onClick={toggleFlyout}
        aria-expanded={showFlyout}
        aria-haspopup="dialog"
        aria-controls="mcp-agent-bridge-flyout"
        className={`flex items-center gap-2 h-7 px-2.5 rounded-md text-xs font-medium whitespace-nowrap border transition-colors ${
          isSpeaking
          ? 'vf-tint-brand'
          : 'bg-elevated border-line text-content-secondary hover:text-content hover:border-line-strong'
        }`}
        title="MCP agent bridge (35 tools)"
      >
        <span className="relative flex h-2 w-2 shrink-0">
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

        {isSpeaking ? (
          <span className="flex items-center gap-1.5">
            <span>{activeClient}</span>
            <span className="inline-flex gap-0.5 items-end h-2.5" aria-hidden>
              <span className="w-0.5 h-2 rounded-sm bg-brand vf-eq-bar" />
              <span className="w-0.5 h-2 rounded-sm bg-brand vf-eq-bar" style={{ animationDelay: '0.18s' }} />
            </span>
          </span>
        ) : (
          <span className="hidden md:inline">Connect Apps</span>
        )}
      </button>

      {showFlyout &&
        flyoutPos &&
        createPortal(
          <div
            ref={flyoutRef}
            id="mcp-agent-bridge-flyout"
            tabIndex={-1}
            role="dialog"
            aria-label="MCP agent bridge"
            style={{
              position: 'fixed',
              top: flyoutPos.top,
              left: flyoutPos.left,
              width: flyoutPos.width,
              maxHeight: flyoutPos.maxHeight,
            }}
            className="z-[100] flex flex-col bg-surface border border-line-strong rounded-lg shadow-elev2 p-4 text-content outline-none overflow-y-auto overflow-x-hidden overscroll-contain vf-scroll"
          >
            <div className="flex items-center justify-between pb-3 border-b border-line">
            <div className="flex items-center space-x-2">
              <Radio className="w-4 h-4 text-content-muted" />
              <div>
                <span className="text-xs font-semibold block">MCP Agent Bridge</span>
                <span className="text-2xs font-mono text-content-muted">
                  35 Tools · 4 Resources · 2 Prompts
                </span>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setShowFlyout(false)}
              aria-label="Close MCP bridge panel"
              className="vf-icon-btn w-7 h-7"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="mt-3 space-y-3 text-xs">
            <div className="bg-well p-2.5 rounded-md border border-line">
              <div className="vf-label mb-1">Streamable HTTP / SSE Endpoint</div>
              <div className="font-mono text-content text-2xs select-all flex items-center justify-between gap-2">
                <span className="truncate">{`${origin}/mcp`}</span>
                <span className="vf-chip shrink-0">HTTP + SSE</span>
              </div>
            </div>

            <div className="bg-well p-2.5 rounded-md border border-line space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-2xs text-content-secondary font-mono">One-Click Client Config</span>
                <button
                  type="button"
                  onClick={handleCopyConfig}
                  className="inline-flex items-center space-x-1 text-2xs font-mono text-content-secondary hover:text-content"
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
                        ? 'bg-elevated border-line-strong text-content font-semibold'
                        : 'bg-surface border-line text-content-secondary hover:text-content'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>

                <pre className="text-2xs font-mono text-content-secondary bg-surface p-2 rounded border border-line overflow-x-auto select-all">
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

              <div className="pt-2 border-t border-line flex items-center justify-end">
              <a
                href={serverUrl ? `${serverUrl}/docs` : '/docs'}
                target="_blank"
                rel="noopener noreferrer"
                className="text-2xs text-content-secondary hover:text-content flex items-center space-x-1"
              >
                <span>API Docs</span>
                <ExternalLink className="w-3 h-3" />
              </a>
            </div>
          </div>
          </div>,
          document.body
        )}
    </div>
  );
};

