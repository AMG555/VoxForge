import React, { useState } from 'react';
import { Trash2, Palette, StickyNote } from 'lucide-react';
import { StickyNoteData } from '../../services/workflowStorage';

interface StickyNoteCardProps {
  note: StickyNoteData;
  onUpdate: (note: StickyNoteData) => void;
  onDelete: (id: string) => void;
  onPointerDown?: (e: React.PointerEvent, id: string) => void;
  style?: React.CSSProperties;
}

const colorStyles = {
  amber: {
    card: 'bg-brand/30 border-brand/40 text-brand',
    header: 'bg-brand/30 border-brand/30 text-brand',
    accent: 'text-brand',
  },
  sky: {
    card: 'bg-surface border-line-strong text-content',
    header: 'bg-app border-line text-content-secondary',
    accent: 'text-brand',
  },
  emerald: {
    card: 'bg-success/30 border-success/40 text-success',
    header: 'bg-success/30 border-success/30 text-success',
    accent: 'text-success',
  },
  purple: {
    card: 'bg-brand/30 border-brand/40 text-brand',
    header: 'bg-brand/30 border-brand/30 text-brand',
    accent: 'text-brand',
  },
  rose: {
    card: 'bg-danger/30 border-danger/40 text-danger',
    header: 'bg-danger/30 border-danger/30 text-danger',
    accent: 'text-danger',
  },
};

export const StickyNoteCard: React.FC<StickyNoteCardProps> = ({
  note,
  onUpdate,
  onDelete,
  onPointerDown,
  style,
}) => {
  const [isEditing, setIsEditing] = useState(false);
  const color = colorStyles[note.color] || colorStyles.amber;

  const handleNextColor = (e: React.MouseEvent) => {
    e.stopPropagation();
    const colors: Array<StickyNoteData['color']> = ['amber', 'sky', 'emerald', 'purple', 'rose'];
    const curIdx = colors.indexOf(note.color);
    const nextColor = colors[(curIdx + 1) % colors.length];
    onUpdate({ ...note, color: nextColor });
  };

  return (
    <div
      onPointerDown={(e) => onPointerDown?.(e, note.id)}
      className={`absolute rounded-xl border backdrop-blur-md shadow-xl select-none cursor-grab active:cursor-grabbing transition-all ${color.card}`}
      style={{
        ...style,
        width: `${note.width || 260}px`,
      }}
    >
      {/* Header */}
      <div
        className={`px-3 py-2 border-b rounded-t-xl flex items-center justify-between ${color.header}`}
      >
        <div className="flex items-center space-x-1.5 min-w-0">
          <StickyNote className={`w-3.5 h-3.5 ${color.accent}`} />
          {isEditing ? (
            <input
              type="text"
              value={note.title}
              onChange={(e) => onUpdate({ ...note, title: e.target.value })}
              onBlur={() => setIsEditing(false)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') setIsEditing(false);
              }}
              autoFocus
              className="bg-ink-1000/40 border border-line-strong/20 rounded px-1.5 py-0.5 text-xs text-content font-mono focus:outline-none w-36"
            />
          ) : (
            <span
              onClick={() => setIsEditing(true)}
              className="text-xs font-semibold font-mono truncate cursor-pointer hover:underline"
            >
              {note.title || 'Note'}
            </span>
          )}
        </div>

        <div className="flex items-center space-x-1">
          <button
            type="button"
            onClick={handleNextColor}
            className="p-1 rounded hover:bg-content/10 text-content/70 hover:text-content transition-colors"
            title="Cycle note color"
          >
            <Palette className="w-3 h-3" />
          </button>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onDelete(note.id);
            }}
            className="p-1 rounded hover:bg-danger/20 text-content/60 hover:text-danger transition-colors"
            title="Delete note"
          >
            <Trash2 className="w-3 h-3" />
          </button>
        </div>
      </div>

      {/* Body */}
      <div className="p-3">
        <textarea
          aria-label="Sticky note"
          rows={3}
          value={note.content}
          onChange={(e) => onUpdate({ ...note, content: e.target.value })}
          placeholder="Write documentation, stage notes, or comments..."
          className="w-full bg-transparent border-0 text-xs font-sans text-content/90 placeholder-white/40 focus:outline-none resize-none leading-relaxed"
        />
      </div>
    </div>
  );
};
