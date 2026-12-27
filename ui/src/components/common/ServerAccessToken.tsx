import React, { useEffect, useRef, useState } from 'react';
import { KeyRound, X } from 'lucide-react';
import { getServerToken, setServerToken } from '../../services/api';
import { StudioSwitch } from './StudioControls';
import { useDialogFocus } from '../../hooks/useDialogFocus';

interface ServerAccessTokenProps {
  isOpen: boolean;
  onClose: () => void;
}

/**
 * Appears when the server answers 401. Without it a deployment started with
 * `--api-key` is unusable from the browser: the only key the UI ever stored was
 * the router provider's, which is a different secret entirely.
 */
export const ServerAccessToken: React.FC<ServerAccessTokenProps> = ({ isOpen, onClose }) => {
  const [value, setValue] = useState('');
  const [reveal, setReveal] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const dialogRef = useDialogFocus<HTMLDivElement>(isOpen, { initialFocusRef: inputRef });

  useEffect(() => {
    if (!isOpen) return;
    setValue(getServerToken());
    setReveal(false);
    const timer = window.setTimeout(() => inputRef.current?.focus(), 30);
    return () => window.clearTimeout(timer);
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const save = () => {
    setServerToken(value);
    // A full reload is deliberate: every request made so far was rejected, so the
    // whole app needs to refetch with the new header.
    window.location.reload();
  };

  return (
    <div
      ref={dialogRef}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-label="Server access token"
      className="fixed inset-x-0 top-0 z-[70] flex justify-center p-3 outline-none"
    >
      <div className="w-full max-w-xl rounded-lg border border-line-strong bg-surface shadow-xl p-4 space-y-3">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-start gap-2.5 min-w-0">
            <div className="p-1.5 rounded-md bg-elevated border border-line text-content-secondary shrink-0">
              <KeyRound className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <div className="text-xs font-bold text-content font-mono tracking-wider">
                This server requires an access token
              </div>
              <p className="text-2xs text-content-secondary mt-1">
                The API rejected the request with 401. Paste the key the server was started
                with (<span className="font-mono">--api-key</span> or{' '}
                <span className="font-mono">VOXFORGE_API_KEY</span>). It is stored in this
                browser only and sent as a Bearer token.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Dismiss access token prompt"
            className="p-1 rounded text-content-muted hover:text-content transition-colors shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            save();
          }}
        >
          <input
            ref={inputRef}
            type={reveal ? 'text' : 'password'}
            value={value}
            onChange={(event) => setValue(event.target.value)}
            aria-label="Server access token"
            autoComplete="off"
            spellCheck={false}
            placeholder="Server access token"
            className="vf-input flex-1 min-w-0 h-8 px-2.5 text-xs font-mono"
          />
          <StudioSwitch
            size="sm"
            checked={reveal}
            onChange={setReveal}
            label="Show"
            aria-label="Show token"
          />
          <button type="submit" className="vf-btn vf-btn-primary h-8 text-2xs">
            Save and reload
          </button>
          <button
            type="button"
            onClick={() => {
              setServerToken('');
              window.location.reload();
            }}
            className="vf-btn h-8 text-2xs"
          >
            Clear
          </button>
        </form>
      </div>
    </div>
  );
};
