import React from 'react';

interface ScreenHeaderProps {
  /** Optional short overline label (max ~14 chars). Rendered via .vf-label. */
  overline?: string;
  title: string;
  description?: string;
  /** Leading icon shown next to the title. Keep it neutral (text-content-muted). */
  icon?: React.ReactNode;
  /** Right-aligned actions (buttons). */
  actions?: React.ReactNode;
  className?: string;
}

/**
 * Standard region header used at the top of every top-level screen.
 * Compact instrument header: overline → title → purpose line, actions right.
 */
export const ScreenHeader: React.FC<ScreenHeaderProps> = ({
  overline,
  title,
  description,
  icon,
  actions,
  className = '',
}) => (
  <header className={`shrink-0 border-b border-line bg-surface px-4 sm:px-6 lg:px-8 py-3.5 ${className}`}>
    <div className="max-w-[1280px] mx-auto flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
      <div className="min-w-0">
        {overline && <div className="vf-label mb-0.5">{overline}</div>}
        <div className="flex items-center gap-2">
          {icon}
          <h1 className="text-lg font-semibold text-content tracking-tight leading-tight">{title}</h1>
        </div>
        {description && <p className="text-xs text-content-secondary mt-1">{description}</p>}
      </div>

      {actions && <div className="flex flex-wrap items-center gap-2 shrink-0">{actions}</div>}
    </div>
  </header>
);
