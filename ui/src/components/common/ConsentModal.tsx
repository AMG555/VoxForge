import React, { useEffect, useId, useRef, useState } from 'react';
import { X } from 'lucide-react';

interface ConsentModalProps {
  open: boolean;
  title: string;
  eyebrow?: string;
  icon?: React.ReactNode;
  children: React.ReactNode;
  checkboxLabel?: string;
  confirmLabel: string;
  cancelLabel?: string;
  busy?: boolean;
  confirmDisabled?: boolean;
  onConfirm: () => void;
  onClose: () => void;
  testId?: string;
}

/**
 * Confirmation dialog for explicit user consent (third-party licence terms,
 * cloud data egress). The confirm action stays disabled until the optional
 * acknowledgement checkbox is ticked, and Escape/backdrop closes only when the
 * caller is not busy.
 */
export const ConsentModal: React.FC<ConsentModalProps> = ({
  open,
  title,
  eyebrow,
  icon,
  children,
  checkboxLabel,
  confirmLabel,
  cancelLabel = 'Cancel',
  busy = false,
  confirmDisabled = false,
  onConfirm,
  onClose,
  testId = 'consent-modal',
}) => {
  const [checked, setChecked] = useState(false);
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setChecked(false);
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const timer = window.setTimeout(() => dialogRef.current?.focus(), 0);
    return () => {
      window.clearTimeout(timer);
      const previous = previousFocusRef.current;
      if (previous && document.contains(previous)) previous.focus();
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busy) {
        onClose();
        return;
      }
      if (event.key !== 'Tab') return;
      const root = dialogRef.current;
      if (!root) return;
      const focusable = Array.from(
        root.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])'
        )
      ).filter((element) => element.offsetParent !== null);
      if (focusable.length === 0) {
        event.preventDefault();
        root.focus();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;
      if (event.shiftKey) {
        if (active === first || active === root || !root.contains(active)) {
          event.preventDefault();
          last.focus();
        }
      } else if (active === last) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, busy, onClose]);

  if (!open) return null;

  const isConfirmDisabled = busy || confirmDisabled || (Boolean(checkboxLabel) && !checked);

  return (
    <div
      ref={dialogRef}
      tabIndex={-1}
      className="fixed inset-0 z-50 flex items-center justify-center bg-ink-1000/80 backdrop-blur-sm p-4 sm:p-6 overflow-y-auto animate-in fade-in duration-150 outline-none"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      data-testid={testId}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <div className="bg-surface border border-line-strong rounded-lg w-full max-w-lg shadow-elev2 overflow-hidden flex flex-col max-h-[calc(100dvh-2rem)] sm:max-h-[calc(100dvh-3rem)]">
        <div className="px-5 py-4 border-b border-line flex items-start justify-between gap-3 shrink-0">
          <div className="flex items-start gap-3 min-w-0">
            {icon && (
              <div className="w-9 h-9 rounded-md bg-elevated border border-line flex items-center justify-center text-caution shrink-0">
                {icon}
              </div>
            )}
            <div className="min-w-0">
              {eyebrow && (
                <div className="vf-label text-2xs text-content-muted mb-0.5">{eyebrow}</div>
              )}
              <h2 id={titleId} className="text-sm font-semibold text-content tracking-tight">
                {title}
              </h2>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            aria-label="Close dialog"
            className="vf-icon-btn h-8 w-8 shrink-0 text-content-muted hover:text-content disabled:opacity-40"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="px-5 py-4 space-y-3 text-xs text-content-secondary leading-relaxed overflow-y-auto min-h-0">
          {children}
          {checkboxLabel && (
            <label className="flex items-start gap-2.5 p-2.5 rounded-md bg-well border border-line text-2xs text-content-secondary cursor-pointer select-none">
              <input
                type="checkbox"
                checked={checked}
                onChange={(event) => setChecked(event.target.checked)}
                disabled={busy}
                className="mt-0.5 h-3.5 w-3.5 shrink-0"
                style={{ accentColor: 'var(--vf-amber)' }}
                data-testid={`${testId}-checkbox`}
              />
              <span>{checkboxLabel}</span>
            </label>
          )}
        </div>

        <div className="px-5 py-3.5 border-t border-line bg-well flex flex-wrap items-center justify-end gap-2 shrink-0">
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className="vf-btn h-8 text-xs"
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={isConfirmDisabled}
            className="vf-btn vf-btn-primary h-8 text-xs"
            data-testid={`${testId}-confirm`}
          >
            {busy ? 'Working…' : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
};
