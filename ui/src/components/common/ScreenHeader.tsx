import React from 'react';

interface ScreenHeaderProps {
  /** Optional short overline label (max ~14 chars). Rendered via .vf-label. */
  overline?: string;
  title: string;
  description?: string;
  /** Leading icon shown next to the title. */
  icon?: React.ReactNode;
  /** Right-aligned actions (buttons). */
  actions?: React.ReactNode;
  className?: string;
}

/**
 * Standard region header used at the top of every top-level screen.
 * Keep it consistent across screens: overline → title (+ icon) → purpose line, actions right.
 */
export const ScreenHeader: React.FC<ScreenHeaderProps> = ({
  overline,
  title,
  description,
  icon,
  actions,
  className = '',
}) => (
  <header className={`shrink-0 border-b border-line bg-surface px-4 sm:px-6 lg:px-8 py-4 sm:py-5 ${className}`}>
    <div className="max-w-[1200px] mx-auto flex flex-col gap-4 md:flex-row md:items-center md:justify-between">
      <div className="min-w-0">
        {overline && <div className="vf-label mb-1.5">{overline}</div>}
        <div className="flex items-center gap-2.5">
          {icon}
          <h1 className="text-xl font-semibold text-content tracking-tight">{title}</h1>
        </div>
        {description && <p className="text-sm text-content-secondary mt-1">{description}</p>}
      </div>

      {actions && <div className="flex flex-wrap items-center gap-2 shrink-0">{actions}</div>}
    </div>
  </header>
);
