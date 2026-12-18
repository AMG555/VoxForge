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
    card: 'bg-surface border-line-strong text-content',
    header: 'bg-well border-line text-content-secondary',
    accent: 'text-content-muted',
  },
  sky: {
    card: 'bg-surface border-line text-content',
    header: 'bg-well border-line text-content-secondary',
    accent: 'text-content-muted',
  },
  emerald: {
    card: 'bg-surface border-line text-content',
    header: 'bg-well border-line text-content-secondary',
    accent: 'text-content-muted',
  },
  purple: {
    card: 'bg-surface border-line text-content',
    header: 'bg-well border-line text-content-secondary',
    accent: 'text-content-muted',
  },
  rose: {
    card: 'bg-surface border-line text-content',
    header: 'bg-well border-line text-content-secondary',
    accent: 'text-content-muted',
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
      className={`absolute rounded-lg border shadow-lg select-none cursor-grab active:cursor-grabbing transition-all ${color.card}`}
      style={{
        ...style,
        width: `${note.width || 260}px`,
      }}
    >
      {/* Header */}
      <div
        className={`px-3 py-2 border-b rounded-t-lg flex items-center justify-between ${color.header}`}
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
              className="bg-well border border-line rounded px-1.5 py-0.5 text-xs text-content font-mono focus:outline-none w-36"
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
            className="p-1 rounded hover:bg-elevated text-content-muted hover:text-content transition-colors"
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
            className="p-1 rounded hover:bg-elevated text-content-muted hover:text-danger transition-colors"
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
          className="w-full bg-transparent border-0 text-xs font-sans text-content placeholder-content-muted focus:outline-none resize-none leading-relaxed"
        />
      </div>
    </div>
  );
};
