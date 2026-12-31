import React, { useEffect, useState } from 'react';
import {
  X,
  Search,
  Plus,
  Copy,
  Trash2,
  Edit2,
  Check,
  Download,
  Upload,
  Calendar,
  Layers,
  Info,
  ArrowRight,
  FolderOpen,
} from 'lucide-react';
import { StoredWorkflow, WorkflowStorage } from '../../services/workflowStorage';
import { buildImportedWorkflow, parsePipelineClipboardJson } from '../../utils/pipelineImport';
import { useDialogFocus } from '../../hooks/useDialogFocus';

interface WorkflowManagerModalProps {
  isOpen: boolean;
  onClose: () => void;
  activeWorkflowId: string;
  onSelectWorkflow: (id: string) => void;
  onWorkflowListChange: () => void;
  onNotify?: (text: string, type?: 'info' | 'error') => void;
}

export const WorkflowManagerModal: React.FC<WorkflowManagerModalProps> = ({
  isOpen,
  onClose,
  activeWorkflowId,
  onSelectWorkflow,
  onWorkflowListChange,
  onNotify,
}) => {
  const [workflows, setWorkflows] = useState<StoredWorkflow[]>(() =>
    isOpen ? WorkflowStorage.getWorkflows() : []
  );
  const [syncStatus, setSyncStatus] = useState<'idle' | 'syncing' | 'synced' | 'offline'>('idle');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedCategory, setSelectedCategory] = useState<string>('All');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editNameInput, setEditNameInput] = useState('');
  const [modalNotice, setModalNotice] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const dialogRef = useDialogFocus<HTMLDivElement>(isOpen);

  const refreshWorkflows = () => {
    setWorkflows(WorkflowStorage.getWorkflows());
    onWorkflowListChange();
  };

  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    // Parse localStorage only when the modal actually opens, not on Canvas mount.
    setWorkflows(WorkflowStorage.getWorkflows());
    setSyncStatus('syncing');
    void WorkflowStorage.syncFromServer().then((result) => {
      if (cancelled) return;
      setWorkflows(WorkflowStorage.getWorkflows());
      onWorkflowListChange();
      if (result.error) {
        setSyncStatus('offline');
        setModalNotice(`Showing local workflows; server library sync failed: ${result.error}`);
      } else {
        setSyncStatus('synced');
        if (result.synced > 0 || result.pushed > 0) {
          setModalNotice(
            `Server sync complete: ${result.synced} pulled, ${result.pushed} pushed.`
          );
        }
      }
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const categories = ['All', 'Dialogue', 'Podcast', 'Comms', 'Video Dubbing', 'General'];

  const filteredWorkflows = workflows.filter((w) => {
    const matchesSearch =
      w.name.toLowerCase().includes(searchQuery.toLowerCase()) ||
      (w.tags && w.tags.some((t) => t.toLowerCase().includes(searchQuery.toLowerCase()))) ||
      (w.description && w.description.toLowerCase().includes(searchQuery.toLowerCase()));

    const matchesCategory = selectedCategory === 'All' || w.category === selectedCategory;

    return matchesSearch && matchesCategory;
  });

  const handleCreateNew = () => {
    const newWorkflow = WorkflowStorage.createWorkflow('Untitled Studio Workflow');
    onWorkflowListChange();
    onSelectWorkflow(newWorkflow.id);
    onClose();
  };

  const handleDuplicate = async (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    const duplicated = WorkflowStorage.duplicateWorkflow(id);
    // Push before opening the copy so the Canvas loads the server_id and later
    // saves update the same server record instead of creating a duplicate.
    const result = await WorkflowStorage.pushWorkflow(duplicated);
    refreshWorkflows();
    if (result.synced) {
      onNotify?.(`Duplicated "${duplicated.name}" and saved to the server library.`, 'info');
    } else {
      onNotify?.(
        `Duplicated locally; server sync failed: ${result.error || 'server unreachable'}.`,
        'error'
      );
    }
    onSelectWorkflow(duplicated.id);
    onClose();
  };

  const handleDelete = async (id: string, name: string, e: React.MouseEvent) => {
    e.stopPropagation();
    if (workflows.length <= 1) {
      setModalNotice('Cannot delete the last remaining workflow.');
      return;
    }
    if (confirmDeleteId !== id) {
      setConfirmDeleteId(id);
      setModalNotice(`Click delete again on "${name}" to permanently delete.`);
      return;
    }
    const result = await WorkflowStorage.deleteWorkflowSynced(id);
    if (!result.deleted) {
      setModalNotice(`Could not delete "${name}": ${result.error || 'delete failed'}`);
      return;
    }
    setConfirmDeleteId(null);
    if (result.error) {
      setModalNotice(
        `Deleted "${name}" locally; server delete failed: ${result.error}. The server copy will remain.`
      );
      onNotify?.(
        `Deleted "${name}" locally, but the server library copy could not be removed.`,
        'error'
      );
    } else {
      setModalNotice(null);
    }
    refreshWorkflows();
  };

  const startEditing = (w: StoredWorkflow, e: React.MouseEvent) => {
    e.stopPropagation();
    setEditingId(w.id);
    setEditNameInput(w.name);
  };

  const saveEditing = async (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    if (editNameInput.trim()) {
      const updated = WorkflowStorage.renameWorkflow(id, editNameInput.trim());
      refreshWorkflows();
      if (updated?.server_id) {
        const result = await WorkflowStorage.pushWorkflow(updated);
        if (!result.synced) {
          setModalNotice(
            `Renamed locally; server sync failed: ${result.error || 'server unreachable'}`
          );
        }
      }
    }
    setEditingId(null);
  };

  const handleExport = (w: StoredWorkflow, e: React.MouseEvent) => {
    e.stopPropagation();
    WorkflowStorage.exportWorkflowJson(w);
  };

  const handleImport = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    if (file.size > 10 * 1024 * 1024) {
      setModalNotice('Workflow file exceeds 10MB limit.');
      if (e.target) e.target.value = '';
      return;
    }

    const reader = new FileReader();
    reader.onload = async (event) => {
      try {
        const text = event.target?.result;
        if (typeof text !== 'string') {
          setModalNotice('Could not read the workflow file as text.');
          return;
        }
        const payload = parsePipelineClipboardJson(text);
        if (payload.kind !== 'workflow' || !payload.workflow) {
          setModalNotice('Invalid pipeline JSON: expected a workflow object with a nodes array.');
          return;
        }
        const imported = buildImportedWorkflow(
          {
            ...payload.workflow,
            name: payload.workflow.name
              ? `${String(payload.workflow.name).slice(0, 100)} (Imported)`
              : 'Imported Workflow',
          },
          'Imported Workflow'
        );
        const list = WorkflowStorage.getWorkflows();
        list.unshift(imported);
        WorkflowStorage.saveWorkflows(list);
        const result = await WorkflowStorage.pushWorkflow(imported);
        refreshWorkflows();
        if (result.synced) {
          onNotify?.(`Imported "${imported.name}" and saved to the server library.`, 'info');
        } else {
          onNotify?.(
            `Imported locally; server sync failed: ${result.error || 'server unreachable'}.`,
            'error'
          );
        }
        onSelectWorkflow(imported.id);
        onClose();
      } catch (err: any) {
        setModalNotice(`Failed to import workflow: ${err?.message || 'invalid JSON'}`);
      }
    };
    reader.onerror = () => setModalNotice('Could not read the selected workflow file.');
    reader.onabort = () => setModalNotice('Workflow file import was cancelled.');
    reader.readAsText(file);
    if (e.target) e.target.value = '';
  };

  return (
    <div
      ref={dialogRef}
      tabIndex={-1}
      className="fixed inset-0 z-50 bg-ink-1000/80 backdrop-blur-sm flex items-center justify-center p-4 outline-none"
      role="dialog"
      aria-modal="true"
      aria-label="Workflow manager"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="bg-surface border border-line-strong rounded-lg shadow-elev2 w-full max-w-4xl max-h-[85vh] flex flex-col overflow-hidden vf-modal-enter">
        {/* Header */}
        <div className="px-5 py-3.5 border-b border-line bg-ink-900 flex items-center justify-between shrink-0">
          <div className="flex items-center gap-3">
            <div className="p-1.5 rounded-md bg-elevated border border-line text-content-secondary">
              <FolderOpen className="w-4 h-4" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-content">
                Workflow projects
              </h2>
              <p className="text-xs text-content-muted mt-0.5">
                Organize, switch, and manage separate production pipelines
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <label className="vf-btn h-8 text-xs cursor-pointer">
              <Upload className="w-3.5 h-3.5" />
              <span>Import JSON</span>
              <input
                type="file"
                accept=".json"
                onChange={handleImport}
                className="hidden"
              />
            </label>

            <button
              type="button"
              onClick={handleCreateNew}
              className="vf-btn vf-btn-primary h-7 px-3 font-mono"
            >
              <Plus className="w-4 h-4" />
              <span>New Workflow</span>
            </button>

            <button
              type="button"
              onClick={onClose}
              aria-label="Close workflow manager"
              className="p-1.5 rounded-lg text-content-muted hover:text-content hover:bg-elevated transition-colors"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Toolbar Filter */}
        <div className="px-6 py-3 border-b border-line bg-surface flex flex-wrap items-center justify-between gap-3 shrink-0">
          {modalNotice && (
            <div className="w-full text-xs font-mono text-content-secondary bg-well border border-line px-3 py-1.5 rounded flex items-center justify-between" role="status">
              <span>{modalNotice}</span>
                <button type="button" onClick={() => setModalNotice(null)} aria-label="Dismiss notice" className="text-content-secondary hover:text-content">
                <X className="w-3 h-3" />
              </button>
            </div>
          )}
          <div className="relative flex-1 max-w-sm">
            <Search className="w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2 text-content-muted" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              aria-label="Search workflows"
              placeholder="Search workflows, tags, categories..."
              className="vf-input h-8 pl-8 pr-3 text-xs font-mono"
            />
          </div>

          <div className="flex items-center space-x-1.5 overflow-x-auto">
            {categories.map((cat) => (
              <button
                key={cat}
                type="button"
                aria-pressed={selectedCategory === cat}
                onClick={() => setSelectedCategory(cat)}
                className={`px-2.5 py-1 rounded-md text-2xs font-mono transition-colors ${
                  selectedCategory === cat
                    ? 'bg-elevated border border-line-strong text-content font-semibold'
                    : 'bg-app border border-line text-content-secondary hover:text-content hover:border-line-strong'
                }`}
              >
                {cat}
              </button>
            ))}
          </div>
        </div>

        {/* Workflow Grid */}
        <div className="p-6 overflow-y-auto flex-1 grid grid-cols-1 md:grid-cols-2 gap-4">
          {filteredWorkflows.length === 0 && (
            <div className="col-span-full py-12 text-center space-y-3 border border-dashed border-line rounded-lg bg-well">
              <p className="text-xs font-mono text-content-secondary">
                No workflows match the current search or category filter.
              </p>
              <button
                type="button"
                onClick={() => {
                  setSearchQuery('');
                  setSelectedCategory('All');
                }}
                className="vf-btn h-7 px-3 text-xs"
              >
                Clear filters
              </button>
            </div>
          )}
          {filteredWorkflows.map((w) => {
            const isActive = w.id === activeWorkflowId;
            const isEditingThis = editingId === w.id;
            const isConfirmingDelete = confirmDeleteId === w.id;

            return (
              <div
                key={w.id}
                onClick={() => {
                  if (isEditingThis) return;
                  onSelectWorkflow(w.id);
                  onClose();
                }}
                className={`group relative rounded-lg border p-4 bg-well hover:bg-surface cursor-pointer transition-all ${
                  isActive
                    ? 'border-brand bg-surface'
                    : 'border-line hover:border-line-strong'
                }`}
              >
                {/* Active Indicator Pin */}
                {isActive && (
                  <div className="absolute top-3 right-3 flex items-center space-x-1 px-2 py-0.5 rounded bg-elevated border border-line text-content-secondary text-2xs font-mono font-semibold">
                    <Check className="w-3 h-3" />
                    <span>Active on Canvas</span>
                  </div>
                )}

                {/* Workflow Title */}
                <div className="pr-24">
                  {isEditingThis ? (
                    <div
                      className="flex items-center space-x-1.5"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <input
                        type="text"
                        value={editNameInput}
                        aria-label="Workflow name"
                        onChange={(e) => setEditNameInput(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') saveEditing(w.id, e as any);
                          if (e.key === 'Escape') setEditingId(null);
                        }}
                        autoFocus
                        className="vf-input h-7 px-2 text-xs font-mono"
                      />
                      <button
                        type="button"
                        aria-label="Save workflow name"
                        onClick={(e) => saveEditing(w.id, e)}
                        className="p-1 text-content-secondary hover:text-content"
                      >
                        <Check className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        aria-label="Cancel rename"
                        onClick={(e) => {
                          e.stopPropagation();
                          setEditingId(null);
                        }}
                        className="p-1 text-content-muted hover:text-content"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  ) : (
                    <div className="flex items-center space-x-2">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onSelectWorkflow(w.id);
                          onClose();
                        }}
                        className="font-semibold text-content text-sm truncate text-left hover:underline focus-visible:underline"
                      >
                        {w.name}
                      </button>
                      <button
                        type="button"
                        onClick={(e) => startEditing(w, e)}
                        aria-label={`Rename ${w.name}`}
                        className="opacity-100 md:opacity-0 md:group-hover:opacity-100 md:group-focus-within:opacity-100 focus:opacity-100 p-1 rounded text-content-muted hover:text-content transition-opacity shrink-0"
                        title="Rename"
                      >
                        <Edit2 className="w-3 h-3" />
                      </button>
                    </div>
                  )}

                  <div className="flex items-center space-x-2 mt-1.5 text-2xs font-mono text-content-muted">
                    <span className="px-1.5 py-0.5 rounded bg-elevated text-content-secondary border border-line">
                      {w.category || 'General'}
                    </span>
                    <span>•</span>
                    <span className="flex items-center space-x-1">
                      <Layers className="w-3 h-3" />
                      <span>{w.nodes?.length || 0} nodes</span>
                    </span>
                    <span>•</span>
                    <span>{w.edges?.length || 0} wires</span>
                  </div>
                </div>

                {/* Tags */}
                {w.tags && w.tags.length > 0 && (
                  <div className="flex items-center flex-wrap gap-1 mt-3">
                    {w.tags.map((t) => (
                      <span
                        key={t}
                        className="text-2xs font-mono px-1.5 py-0.5 rounded bg-elevated text-content-secondary"
                      >
                        #{t}
                      </span>
                    ))}
                  </div>
                )}

                {/* Footer Controls */}
                <div className="mt-4 pt-3 border-t border-line flex items-center justify-between text-xs font-mono text-content-muted">
                  <div className="flex items-center space-x-1">
                    <Calendar className="w-3 h-3" />
                    <span>
                      {new Date(w.updated_at || w.created_at).toLocaleDateString()}
                    </span>
                  </div>

                  <div className="flex items-center space-x-1">
                    <button
                      type="button"
                      onClick={(e) => handleDuplicate(w.id, e)}
                      aria-label={`Duplicate ${w.name}`}
                      className="p-1 rounded hover:bg-elevated text-content-secondary hover:text-content transition-colors"
                      title="Duplicate workflow"
                    >
                      <Copy className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={(e) => handleExport(w, e)}
                      aria-label={`Export ${w.name} as JSON`}
                      className="p-1 rounded hover:bg-elevated text-content-secondary hover:text-content transition-colors"
                      title="Export JSON"
                    >
                      <Download className="w-3.5 h-3.5" />
                    </button>
                    {workflows.length > 1 && (
                      <button
                        type="button"
                        onClick={(e) => handleDelete(w.id, w.name, e)}
                        aria-label={isConfirmingDelete ? `Confirm delete ${w.name}` : `Delete ${w.name}`}
                        className={`px-1.5 py-1 rounded flex items-center gap-1 transition-colors ${
                          isConfirmingDelete
                            ? 'bg-danger/15 text-danger border border-danger/40 text-2xs font-semibold'
                            : 'hover:bg-danger/10 text-content-muted hover:text-danger'
                        }`}
                        title={isConfirmingDelete ? 'Click again to confirm deletion' : 'Delete workflow'}
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        {isConfirmingDelete && <span>Confirm</span>}
                      </button>
                    )}
                    <div className="w-px h-3 bg-line mx-1" />
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onSelectWorkflow(w.id);
                        onClose();
                      }}
                      className="flex items-center space-x-1 px-2 py-1 rounded bg-elevated group-hover:bg-line text-content text-2xs font-semibold transition-colors"
                    >
                      <span>Open</span>
                      <ArrowRight className="w-3 h-3" />
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>

        {/* Footer Note */}
        <div className="px-6 py-3 border-t border-line bg-app flex items-center justify-between text-xs font-mono text-content-muted">
          <div className="flex items-center space-x-2">
            <Info className="w-3.5 h-3.5 text-content-muted" />
            <span>
              {syncStatus === 'syncing'
                ? 'Syncing with server library…'
                : syncStatus === 'synced'
                ? 'Auto-persisted in browser localStorage and synced to /v1/pipelines'
                : syncStatus === 'offline'
                ? 'Working locally; server library unavailable'
                : 'Auto-persisted in browser localStorage; server sync on open'}
            </span>
          </div>
          <span>{workflows.length} total projects</span>
        </div>
      </div>
    </div>
  );
};
