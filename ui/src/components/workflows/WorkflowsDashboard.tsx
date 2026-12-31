import React, { useCallback, useEffect, useState } from 'react';
import {
  Search,
  Plus,
  Copy,
  Trash2,
  Edit2,
  Check,
  Download,
  Upload,
  ArrowRight,
  FolderOpen,
  Clock,
  X,
  RefreshCw,
} from 'lucide-react';
import { StoredWorkflow, WorkflowStorage } from '../../services/workflowStorage';
import {
  buildImportedWorkflow,
  parsePipelineClipboardJson,
} from '../../utils/pipelineImport';
import { useDialogFocus } from '../../hooks/useDialogFocus';

interface WorkflowsDashboardProps {
  onOpenWorkflow: (id: string) => void;
  onCreateWorkflow: () => void;
}

export const WorkflowsDashboard: React.FC<WorkflowsDashboardProps> = ({
  onOpenWorkflow,
  onCreateWorkflow,
}) => {
  const [workflows, setWorkflows] = useState<StoredWorkflow[]>(() => WorkflowStorage.getWorkflows());
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedCategory, setSelectedCategory] = useState<string>('All');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editNameInput, setEditNameInput] = useState('');
  const [showImportModal, setShowImportModal] = useState(false);
  const importDialogRef = useDialogFocus<HTMLDivElement>(showImportModal, {
    onClose: () => setShowImportModal(false),
  });
  const [importJsonInput, setImportJsonInput] = useState('');
  const [importError, setImportError] = useState<string | null>(null);
  const importFileInputRef = React.useRef<HTMLInputElement | null>(null);
  const [notice, setNotice] = useState<{ text: string; type: 'info' | 'error' } | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [syncStatus, setSyncStatus] = useState<'idle' | 'syncing' | 'synced' | 'offline'>('idle');
  const [syncError, setSyncError] = useState<string | null>(null);

  const refreshList = () => {
    setWorkflows(WorkflowStorage.getWorkflows());
  };

  const runServerSync = useCallback(async (announce: boolean) => {
    setSyncStatus('syncing');
    setSyncError(null);
    const result = await WorkflowStorage.syncFromServer();
    setWorkflows(WorkflowStorage.getWorkflows());
    if (result.error) {
      setSyncStatus('offline');
      setSyncError(result.error);
      if (announce) {
        setNotice({ text: `Server library sync failed: ${result.error}`, type: 'error' });
      }
      return;
    }
    setSyncStatus('synced');
    if (announce || result.synced > 0 || result.pushed > 0) {
      setNotice({
        text:
          result.synced === 0 && result.pushed === 0
            ? 'Server library is up to date.'
            : `Server sync complete: ${result.synced} pulled, ${result.pushed} pushed.`,
        type: 'info',
      });
    }
  }, []);

  useEffect(() => {
    void runServerSync(false);
  }, [runServerSync]);

  const categories = ['All', 'Dialogue', 'Podcast', 'Comms', 'Video Dubbing', 'General'];

  const filteredWorkflows = workflows.filter((w) => {
    const matchesSearch =
      w.name.toLowerCase().includes(searchQuery.toLowerCase()) ||
      (w.tags && w.tags.some((t) => t.toLowerCase().includes(searchQuery.toLowerCase()))) ||
      (w.description && w.description.toLowerCase().includes(searchQuery.toLowerCase()));

    const matchesCategory = selectedCategory === 'All' || w.category === selectedCategory;

    return matchesSearch && matchesCategory;
  });

  const handleDuplicate = async (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    const duplicated = WorkflowStorage.duplicateWorkflow(id);
    const result = await WorkflowStorage.pushWorkflow(duplicated);
    refreshList();
    if (result.synced) {
      setNotice({ text: `Duplicated "${duplicated.name}" and saved to the server library.`, type: 'info' });
    } else {
      setNotice({
        text: `Duplicated locally; server sync failed: ${result.error || 'server unreachable'}.`,
        type: 'error',
      });
    }
    onOpenWorkflow(duplicated.id);
  };

  const handleDelete = async (id: string, name: string, e: React.MouseEvent) => {
    e.stopPropagation();
    if (workflows.length <= 1) {
      setNotice({ text: 'Cannot delete the last remaining workflow.', type: 'error' });
      return;
    }
    if (confirmDeleteId !== id) {
      setConfirmDeleteId(id);
      setNotice({ text: `Click delete again on "${name}" to confirm removal.`, type: 'info' });
      return;
    }
    const result = await WorkflowStorage.deleteWorkflowSynced(id);
    if (!result.deleted) {
      setNotice({ text: `Could not delete "${name}": ${result.error || 'delete failed'}`, type: 'error' });
      return;
    }
    setConfirmDeleteId(null);
    setNotice({
      text: result.error
        ? `Deleted "${name}" locally; server delete failed: ${result.error}. The server copy remains.`
        : `Deleted "${name}".`,
      type: result.error ? 'error' : 'info',
    });
    refreshList();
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
      refreshList();
      if (updated?.server_id) {
        const result = await WorkflowStorage.pushWorkflow(updated);
        if (!result.synced) {
          setNotice({
            text: `Renamed locally; server sync failed: ${result.error || 'server unreachable'}.`,
            type: 'error',
          });
        }
      }
    }
    setEditingId(null);
  };

  const handleExport = (w: StoredWorkflow, e: React.MouseEvent) => {
    e.stopPropagation();
    WorkflowStorage.exportWorkflowJson(w);
  };

  const handleImportJson = async () => {
    setImportError(null);
    if (!importJsonInput.trim()) {
      setImportError('Paste workflow JSON or upload a .json file first.');
      return;
    }
    try {
      const payload = parsePipelineClipboardJson(importJsonInput.trim());
      if (payload.kind !== 'workflow' || !payload.workflow) {
        setImportError('Invalid workflow JSON structure: expected a top-level "nodes" array.');
        return;
      }
      const imported = buildImportedWorkflow(
        { ...payload.workflow, name: payload.workflow.name ? `${String(payload.workflow.name).slice(0, 100)} (Imported)` : 'Imported Workflow' },
        'Imported Workflow'
      );
      const list = WorkflowStorage.getWorkflows();
      list.unshift(imported);
      WorkflowStorage.saveWorkflows(list);
      WorkflowStorage.setActiveWorkflowId(imported.id);
      const result = await WorkflowStorage.pushWorkflow(imported);
      refreshList();
      setShowImportModal(false);
      setImportJsonInput('');
      setImportError(null);
      if (!result.synced) {
        setNotice({
          text: `Imported locally; server sync failed: ${result.error || 'server unreachable'}.`,
          type: 'error',
        });
      }
      onOpenWorkflow(imported.id);
    } catch (e: any) {
      setImportError(`Failed to import workflow: ${e?.message || 'invalid JSON'}`);
    }
  };

  const handleImportFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const content = await file.text();
      setImportJsonInput(content);
      setImportError(null);
    } catch (err: any) {
      setImportError(`Failed reading file: ${err?.message || 'unknown error'}`);
    } finally {
      e.target.value = '';
    }
  };

  const TEMPLATES = [
    {
      index: '01',
      id: 'template-dialogue',
      title: 'Narrative Dialogue',
      description: 'Script ingestion, multi-speaker parser, character voice allocation, neural synthesis, and final pause-based segment merge.',
      nodeCount: 6,
      action: () => {
        const found = workflows.find((w) => w.id === 'preset-narrative');
        if (found) onOpenWorkflow(found.id);
        else onCreateWorkflow();
      },
    },
    {
      index: '02',
      id: 'template-podcast',
      title: 'Multi-Speaker Podcast',
      description: 'Host & guest turn-taking, inter-speaker pauses, and DSP mastering.',
      nodeCount: 7,
      action: () => {
        const found = workflows.find((w) => w.id === 'preset-podcast');
        if (found) onOpenWorkflow(found.id);
        else onCreateWorkflow();
      },
    },
    {
      index: '03',
      id: 'template-video',
      title: 'Dubbing & Audio Mixing',
      description: 'Whisper ASR, speaker label rotation, time-stretch, and background audio mixing.',
      nodeCount: 8,
      action: () => {
        const found = workflows.find((w) => w.id === 'preset-dubbing');
        if (found) onOpenWorkflow(found.id);
        else onCreateWorkflow();
      },
    },
  ];

  return (
    <div className="flex-1 flex flex-col h-full bg-app overflow-y-auto vf-scroll">
      {/* Region header */}
      <div className="shrink-0 border-b border-line bg-surface px-4 sm:px-6 lg:px-8 py-3.5">
        <div className="max-w-[1280px] mx-auto flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
          <div className="min-w-0">
            <div className="flex items-baseline gap-2">
              <h1 className="text-lg font-semibold text-content tracking-tight leading-tight">Workflows</h1>
              <span className="text-2xs font-mono vf-tnum text-content-muted">{workflows.length} total</span>
            </div>
            <p className="text-xs text-content-secondary mt-1">
              Turn scripts into finished multi-speaker audio automatically.
            </p>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => void runServerSync(true)}
              disabled={syncStatus === 'syncing'}
              className="vf-btn h-8"
              title="Pull workflows saved in /v1/pipelines and push newer local edits"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${syncStatus === 'syncing' ? 'animate-spin' : ''}`} />
              <span>{syncStatus === 'syncing' ? 'Syncing…' : 'Sync'}</span>
            </button>

            <button
              type="button"
              onClick={() => {
                setImportError(null);
                setShowImportModal(true);
              }}
              className="vf-btn h-8"
              title="Import a workflow from JSON"
            >
              <Upload className="w-3.5 h-3.5" />
              <span>Import JSON</span>
            </button>

            <button
              onClick={onCreateWorkflow}
              className="vf-btn vf-btn-primary h-8"
              title="Create a new workflow"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>New workflow</span>
            </button>
          </div>
        </div>
      </div>

      <div className="max-w-[1280px] mx-auto w-full px-4 sm:px-6 lg:px-8 py-5 space-y-5 flex-1">
        {notice && (
          <div
            role="status"
            className={`px-3 py-2 rounded-md border text-xs flex items-center justify-between gap-3 ${
              notice.type === 'error'
                ? 'vf-tint-danger'
                : 'bg-elevated border-line text-content-secondary'
            }`}
          >
            <span>{notice.text}</span>
            <button
              onClick={() => setNotice(null)}
              className="text-content-muted hover:text-content shrink-0"
              aria-label="Dismiss"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* Templates — a preset strip, not a marketing card grid */}
        <section className="vf-panel overflow-hidden">
          <div className="vf-panel-header">
            <span>Templates</span>
            <span className="text-2xs font-normal font-mono text-content-muted">Pre-wired pipeline graphs</span>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-3 divide-y md:divide-y-0 md:divide-x divide-line">
            {TEMPLATES.map((tmpl) => (
              <button
                key={tmpl.id}
                type="button"
                onClick={tmpl.action}
                className="group p-3.5 text-left hover:bg-elevated/50 transition-colors flex flex-col gap-2 min-w-0"
              >
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-xs font-semibold text-content truncate">{tmpl.title}</h3>
                  <span className="text-2xs font-mono vf-tnum text-content-muted shrink-0">
                    {tmpl.nodeCount}n
                  </span>
                </div>
                <p className="text-xs text-content-secondary line-clamp-2 leading-relaxed">
                  {tmpl.description}
                </p>
                <span className="mt-auto pt-1 inline-flex items-center gap-1 text-2xs font-medium text-content-muted group-hover:text-content transition-colors">
                  <span>Open graph</span>
                  <ArrowRight className="w-3 h-3 transition-transform group-hover:translate-x-0.5" />
                </span>
              </button>
            ))}
          </div>
        </section>

        {/* Library: filter bar + table */}
        <section className="space-y-3">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-center gap-4 h-8 overflow-x-auto vf-scroll shrink-0" role="tablist" aria-label="Workflow category">
              {categories.map((cat) => (
                <button
                  key={cat}
                  type="button"
                  role="tab"
                  aria-selected={selectedCategory === cat}
                  onClick={() => setSelectedCategory(cat)}
                  className={`vf-tab whitespace-nowrap shrink-0 ${selectedCategory === cat ? 'is-active' : ''}`}
                >
                  {cat}
                </button>
              ))}
            </div>

            <div className="relative w-full sm:w-64">
              <Search className="w-3.5 h-3.5 text-content-muted absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search workflows…"
                aria-label="Search workflows"
                className="vf-input h-8 pl-8 pr-8 text-xs"
              />
              {searchQuery && (
                <button
                  onClick={() => setSearchQuery('')}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-content-muted hover:text-content"
                  aria-label="Clear search"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          </div>

          <div className="vf-panel-flat overflow-hidden">
            <div className="grid grid-cols-12 gap-3 px-4 h-9 items-center border-b border-line bg-ink-900 vf-label">
              <div className="col-span-7 sm:col-span-5 lg:col-span-4">Workflow</div>
              <div className="col-span-3 sm:col-span-2 hidden sm:block">Category</div>
              <div className="hidden sm:block sm:col-span-2">Structure</div>
              <div className="hidden lg:block lg:col-span-2">Updated</div>
              <div className="col-span-5 sm:col-span-3 lg:col-span-2 text-right">Actions</div>
            </div>

            <div className="divide-y divide-line">
              {filteredWorkflows.length === 0 ? (
                <div className="px-4 py-10 text-center text-xs text-content-muted">
                  No workflows match your search or filter.
                </div>
              ) : (
                filteredWorkflows.map((w) => (
                  <div
                    key={w.id}
                    className="group grid grid-cols-12 gap-3 px-4 py-2.5 items-center hover:bg-elevated/50 transition-colors"
                  >
                    {/* Name & description */}
                    <div className="col-span-7 sm:col-span-5 lg:col-span-4 flex items-center gap-2.5 min-w-0">
                      <FolderOpen className="w-4 h-4 text-content-muted group-hover:text-content transition-colors shrink-0" strokeWidth={1.75} />

                      <div className="min-w-0 flex-1">
                        {editingId === w.id ? (
                          <div className="flex items-center gap-1">
                            <input
                              type="text"
                              aria-label="Rename workflow"
                              value={editNameInput}
                              onChange={(e) => setEditNameInput(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') saveEditing(w.id, e as any);
                                if (e.key === 'Escape') setEditingId(null);
                              }}
                              autoFocus
                              className="vf-input w-full h-7 px-2 text-xs"
                            />
                            <button
                              type="button"
                              onClick={(e) => saveEditing(w.id, e)}
                              className="p-1 text-content-secondary hover:text-content"
                              aria-label="Save name"
                            >
                              <Check className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        ) : (
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => onOpenWorkflow(w.id)}
                              className="text-xs font-medium text-content hover:text-brand transition-colors truncate text-left"
                            >
                              {w.name}
                            </button>
                            <button
                              type="button"
                              onClick={(e) => startEditing(w, e)}
                              className="p-0.5 rounded text-content-muted hover:text-content transition-colors shrink-0"
                              title="Rename workflow"
                              aria-label={`Rename ${w.name}`}
                            >
                              <Edit2 className="w-3 h-3" />
                            </button>
                          </div>
                        )}
                        <div className="flex items-center gap-1.5 mt-0.5 overflow-hidden">
                          <span className="text-2xs font-mono text-content-muted truncate">
                            {w.nodes.slice(0, 3).map((n) => n.name).join(' -> ')}
                            {w.nodes.length > 3 ? ` +${w.nodes.length - 3}` : ''}
                          </span>
                        </div>
                      </div>
                    </div>

                    {/* Category */}
                    <div className="col-span-3 sm:col-span-2 hidden sm:flex items-center">
                      <span className="text-xs text-content-secondary truncate">
                        {(w.category as string) === 'Radio' ? 'Comms' : w.category || 'General'}
                      </span>
                    </div>

                    {/* Nodes & structure */}
                    <div className="hidden sm:flex sm:col-span-2 items-center gap-1.5 text-xs font-mono vf-tnum">
                      <span className="text-content whitespace-nowrap">{w.nodes.length}n</span>
                      <span className="text-content-muted whitespace-nowrap">· {w.edges.length}w</span>
                    </div>

                    {/* Last updated */}
                    <div className="hidden lg:flex lg:col-span-2 items-center gap-1.5 text-2xs font-mono text-content-muted vf-tnum whitespace-nowrap">
                      <Clock className="w-3 h-3 shrink-0" />
                      <span>
                        {new Date(w.updated_at || w.created_at).toLocaleDateString(undefined, {
                          month: 'short',
                          day: 'numeric',
                          year: 'numeric',
                        })}
                      </span>
                    </div>

                    {/* Actions */}
                    <div className="col-span-5 sm:col-span-3 lg:col-span-2 flex items-center justify-end gap-0.5">
                      <button
                        type="button"
                        onClick={() => onOpenWorkflow(w.id)}
                        className="vf-btn h-7 px-2.5 text-2xs"
                        title="Open in canvas"
                      >
                        Open
                      </button>

                      <button
                        type="button"
                        onClick={(e) => handleDuplicate(w.id, e)}
                        className="p-1.5 rounded-md hover:bg-elevated text-content-muted hover:text-content transition-colors"
                        title="Duplicate workflow"
                        aria-label={`Duplicate ${w.name}`}
                      >
                        <Copy className="w-3.5 h-3.5" />
                      </button>

                      <button
                        type="button"
                        onClick={(e) => handleExport(w, e)}
                        className="p-1.5 rounded-md hover:bg-elevated text-content-muted hover:text-content transition-colors"
                        title="Export JSON"
                        aria-label={`Export ${w.name}`}
                      >
                        <Download className="w-3.5 h-3.5" />
                      </button>

                      <button
                        type="button"
                        onClick={(e) => handleDelete(w.id, w.name, e)}
                        className={`p-1.5 rounded-md hover:bg-elevated transition-colors ${
                          confirmDeleteId === w.id
                            ? 'vf-tint-danger'
                            : 'text-content-muted hover:text-danger'
                        }`}
                        title={confirmDeleteId === w.id ? 'Click again to confirm deletion' : 'Delete workflow'}
                        aria-label={`Delete ${w.name}`}
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
          <p className="text-2xs text-content-muted">
            {syncStatus === 'offline'
              ? `Server library unavailable${syncError ? ` (${syncError})` : ''}; changes stay in localStorage.`
              : syncStatus === 'synced'
              ? 'Workflows are stored in this browser profile and synced with the server library (/v1/pipelines).'
              : syncStatus === 'syncing'
              ? 'Syncing workflows with the server library…'
              : 'Workflows are stored locally in this browser profile. Export JSON to move a graph to another machine.'}
          </p>
        </section>
      </div>

      {/* Import JSON Modal */}
      {showImportModal && (
        <div
          ref={importDialogRef}
          tabIndex={-1}
          className="fixed inset-0 z-50 bg-ink-1000/70 backdrop-blur-sm flex items-center justify-center p-4 outline-none"
          role="dialog"
          aria-modal="true"
          aria-label="Import workflow"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setShowImportModal(false);
          }}
        >
          <div className="vf-panel w-full max-w-lg max-h-[90vh] flex flex-col overflow-hidden shadow-elev2 vf-enter">
            <div className="flex items-center justify-between border-b border-line px-4 h-12 shrink-0 bg-ink-900">
              <div className="flex items-center gap-2 text-content font-semibold text-xs">
                <Upload className="w-3.5 h-3.5 text-content-muted" />
                <span>Import workflow JSON</span>
              </div>
              <button
                onClick={() => setShowImportModal(false)}
                className="vf-icon-btn w-7 h-7"
                aria-label="Close"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>

            <div className="p-4 flex-1 overflow-y-auto vf-scroll space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs text-content-secondary">
                  Paste workflow pipeline JSON or upload an exported <code className="text-content">.json</code> file.
                </p>
                <input
                  ref={importFileInputRef}
                  type="file"
                  accept=".json,application/json"
                  onChange={handleImportFileUpload}
                  className="hidden"
                />
                <button
                  type="button"
                  onClick={() => importFileInputRef.current?.click()}
                  className="vf-btn h-7 px-2.5 text-2xs"
                >
                  <Upload className="w-3 h-3" />
                  <span>Choose file</span>
                </button>
              </div>
              <textarea
                rows={9}
                aria-label="Workflow JSON input"
                value={importJsonInput}
                onChange={(e) => {
                  setImportJsonInput(e.target.value);
                  if (importError) setImportError(null);
                }}
                placeholder="Paste exported workflow JSON here..."
                className="vf-input font-mono text-xs resize-none leading-relaxed"
                data-autofocus
              />
              {importError && (
                <div role="alert" className="p-2.5 rounded vf-tint-danger text-xs font-mono">
                  {importError}
                </div>
              )}
            </div>

            <div className="flex items-center justify-end gap-2 px-4 h-14 border-t border-line shrink-0 bg-ink-900">
              <button onClick={() => setShowImportModal(false)} className="vf-btn">
                Cancel
              </button>
              <button onClick={handleImportJson} className="vf-btn vf-btn-primary">
                Import &amp; open
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
