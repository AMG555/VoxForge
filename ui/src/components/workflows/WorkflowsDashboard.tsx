import React, { useState } from 'react';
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
  Mic,
  Clock,
  Radio,
  Film,
  X,
} from 'lucide-react';
import { StoredWorkflow, WorkflowStorage } from '../../services/workflowStorage';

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
  const [importJsonInput, setImportJsonInput] = useState('');
  const [notice, setNotice] = useState<{ text: string; type: 'info' | 'error' } | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const refreshList = () => {
    setWorkflows(WorkflowStorage.getWorkflows());
  };

  const categories = ['All', 'Dialogue', 'Podcast', 'Radio', 'Video Dubbing', 'General'];

  const filteredWorkflows = workflows.filter((w) => {
    const matchesSearch =
      w.name.toLowerCase().includes(searchQuery.toLowerCase()) ||
      (w.tags && w.tags.some((t) => t.toLowerCase().includes(searchQuery.toLowerCase()))) ||
      (w.description && w.description.toLowerCase().includes(searchQuery.toLowerCase()));

    const matchesCategory = selectedCategory === 'All' || w.category === selectedCategory;

    return matchesSearch && matchesCategory;
  });

  const handleDuplicate = (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    const duplicated = WorkflowStorage.duplicateWorkflow(id);
    refreshList();
    onOpenWorkflow(duplicated.id);
  };

  const handleDelete = (id: string, name: string, e: React.MouseEvent) => {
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
    WorkflowStorage.deleteWorkflow(id);
    setConfirmDeleteId(null);
    setNotice({ text: `Deleted "${name}".`, type: 'info' });
    refreshList();
  };

  const startEditing = (w: StoredWorkflow, e: React.MouseEvent) => {
    e.stopPropagation();
    setEditingId(w.id);
    setEditNameInput(w.name);
  };

  const saveEditing = (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    if (editNameInput.trim()) {
      WorkflowStorage.renameWorkflow(id, editNameInput.trim());
      refreshList();
    }
    setEditingId(null);
  };

  const handleExport = (w: StoredWorkflow, e: React.MouseEvent) => {
    e.stopPropagation();
    WorkflowStorage.exportWorkflowJson(w);
  };

  const handleImportJson = () => {
    try {
      const parsed = JSON.parse(importJsonInput.trim());
      if (parsed && Array.isArray(parsed.nodes)) {
        const freshId = `wf-${Date.now()}`;
        const imported: StoredWorkflow = {
          ...parsed,
          id: freshId,
          name: parsed.name ? `${parsed.name} (Imported)` : 'Imported Workflow',
          category: parsed.category || 'General',
          tags: parsed.tags || ['imported'],
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        };
        const list = WorkflowStorage.getWorkflows();
        list.unshift(imported);
        WorkflowStorage.saveWorkflows(list);
        WorkflowStorage.setActiveWorkflowId(freshId);
        refreshList();
        setShowImportModal(false);
        setImportJsonInput('');
        onOpenWorkflow(freshId);
      } else {
        setNotice({ text: 'Invalid workflow JSON structure. Must contain a "nodes" array.', type: 'error' });
      }
    } catch (e: any) {
      setNotice({ text: `Failed to parse JSON: ${e.message}`, type: 'error' });
    }
  };

  const TEMPLATES = [
    {
      id: 'template-dialogue',
      title: 'Narrative Dialogue Pipeline',
      description: 'Script ingestion, automatic multi-speaker parser, character voice allocation, neural synthesis, and master crossfade.',
      category: 'Dialogue',
      nodeCount: 6,
      icon: <Mic className="w-5 h-5 text-brand" />,
      action: () => {
        const found = workflows.find((w) => w.id === 'preset-narrative');
        if (found) {
          onOpenWorkflow(found.id);
        } else {
          onCreateWorkflow();
        }
      },
    },
    {
      id: 'template-podcast',
      title: 'Multi-Speaker Podcast',
      description: 'Host & guest conversational turn-taking, inter-speaker pauses, and high-fidelity DSP mastering filter.',
      category: 'Podcast',
      nodeCount: 6,
      icon: <Radio className="w-5 h-5 text-info" />,
      action: () => {
        const found = workflows.find((w) => w.id === 'preset-podcast');
        if (found) {
          onOpenWorkflow(found.id);
        } else {
          onCreateWorkflow();
        }
      },
    },
    {
      id: 'template-video',
      title: 'Video Dubbing & Audio Mux',
      description: 'Whisper ASR transcription, diarization, neural translation, time-stretching, and FFmpeg video muxing.',
      category: 'Video Dubbing',
      nodeCount: 7,
      icon: <Film className="w-5 h-5 text-danger" />,
      action: () => {
        const found = workflows.find((w) => w.id === 'preset-dubbing');
        if (found) {
          onOpenWorkflow(found.id);
        } else {
          onCreateWorkflow();
        }
      },
    },
  ];

  return (
    <div className="flex-1 flex flex-col h-full bg-app overflow-y-auto vf-scroll">
      {/* Region header */}
      <div className="border-b border-line bg-surface px-4 sm:px-6 lg:px-8 py-4 sm:py-5">
        <div className="max-w-[1200px] mx-auto flex flex-col md:flex-row md:items-center md:justify-between gap-4">
          <div>
            <div className="flex items-center gap-3">
              <h1 className="text-xl font-semibold text-content tracking-tight">Workflows</h1>
                <span className="vf-chip vf-tnum">{workflows.length} total</span>
            </div>
              <p className="text-sm text-content-secondary mt-1">
                Build, automate, and orchestrate multi-engine speech pipelines.
            </p>
          </div>

            <div className="flex items-center gap-2">
            <button
              onClick={() => setShowImportModal(true)}
              className="vf-btn"
              title="Import a workflow from JSON"
            >
            <Upload className="w-4 h-4" />
              <span>Import JSON</span>
            </button>

            <button
              onClick={onCreateWorkflow}
              className="vf-btn vf-btn-primary"
              title="Create a new workflow"
            >
            <Plus className="w-4 h-4" />
            <span>New workflow</span>
            </button>
          </div>
        </div>
      </div>

        <div className="max-w-[1200px] mx-auto w-full px-4 sm:px-6 lg:px-8 py-5 sm:py-8 space-y-8 flex-1">
        {notice && (
          <div
          role="status"
          className={`px-4 py-2.5 rounded-lg border text-sm flex items-center justify-between ${
            notice.type === 'error' ? 'vf-tint-danger' : 'vf-tint-brand'
            }`}
          >
            <span>{notice.text}</span>
              <button
              onClick={() => setNotice(null)}
              className="text-content-muted hover:text-content"
              aria-label="Dismiss"
              >
              <X className="w-4 h-4" />
            </button>
          </div>
        )}

        {/* Templates */}
        <section>
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-sm font-semibold text-content">Quick Start Templates</h2>
            <span className="text-2xs text-content-muted">Open a pre-wired pipeline graph</span>
          </div>

          <div className="vf-panel-flat grid grid-cols-1 md:grid-cols-3 divide-y md:divide-y-0 md:divide-x divide-line overflow-hidden">
            {TEMPLATES.map((tmpl) => (
              <button
                key={tmpl.id}
                type="button"
                onClick={tmpl.action}
                className="group p-4 text-left hover:bg-elevated/55 transition-colors flex flex-col justify-between"
              >
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="text-brand shrink-0">{tmpl.icon}</span>
                      <h3 className="text-sm font-semibold text-content group-hover:text-brand transition-colors truncate">
                        {tmpl.title}
                      </h3>
                    </div>
                    <span className="text-2xs font-mono vf-tnum text-content-muted shrink-0">
                      {tmpl.nodeCount} nodes
                    </span>
                  </div>
                  <p className="text-xs text-content-secondary line-clamp-2 leading-relaxed">
                    {tmpl.description}
                  </p>
                </div>

                <div className="pt-3 mt-2 flex items-center gap-1.5 text-xs font-medium text-brand">
                  <span>Open pipeline</span>
                  <ArrowRight className="w-3.5 h-3.5 transition-transform group-hover:translate-x-0.5" />
                </div>
              </button>
            ))}
          </div>
        </section>

            {/* Search & category filter */}
            <section className="space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="relative flex-1 max-w-md">
              <Search className="w-4 h-4 text-content-muted absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search workflows by name or tag"
                aria-label="Search workflows"
                className="vf-input pl-9"
              />
              {searchQuery && (
                <button
                  onClick={() => setSearchQuery('')}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-content-muted hover:text-content"
                  aria-label="Clear search"
                >
                <X className="w-4 h-4" />
                </button>
              )}
            </div>

              <div className="flex flex-wrap items-center gap-1.5">
              {categories.map((cat) => (
                <button
                  key={cat}
                  onClick={() => setSelectedCategory(cat)}
                  className={`px-3 h-7 rounded-lg text-xs font-medium whitespace-nowrap border transition-colors ${
                    selectedCategory === cat
                    ? 'bg-brand text-ink-1000 border-transparent font-semibold'
                    : 'bg-elevated text-content-secondary border-line hover:text-content hover:border-line-strong'
                  }`}
                >
                  {cat}
                </button>
              ))}
            </div>
          </div>

            {/* Workflow list */}
            <div className="vf-panel-flat overflow-hidden">
              <div className="grid grid-cols-12 gap-4 px-3 sm:px-5 h-10 items-center border-b border-line bg-ink-900 vf-label">
                <div className="col-span-7 sm:col-span-4">Workflow</div>
              <div className="col-span-3 sm:col-span-2 hidden sm:block">Category</div>
                <div className="hidden sm:block sm:col-span-2">Structure</div>
                  <div className="col-span-2 hidden lg:block">Updated</div>
              <div className="col-span-5 sm:col-span-4 lg:col-span-2 text-right">Actions</div>
            </div>

              <div className="divide-y divide-line">
              {filteredWorkflows.length === 0 ? (
                <div className="p-12 text-center text-sm text-content-muted">
                  No workflows match your search or filter.
                </div>
              ) : (
                filteredWorkflows.map((w) => (
                  <div
                    key={w.id}
                    onClick={() => onOpenWorkflow(w.id)}
                    className="group grid grid-cols-12 gap-4 px-3 sm:px-5 py-3 items-center hover:bg-elevated transition-colors cursor-pointer"
                  >
                    {/* Name & description */}
                    <div className="col-span-7 sm:col-span-4 flex items-center gap-3 min-w-0">
                      <div className="p-2 rounded-lg bg-elevated border border-line group-hover:border-brand transition-colors shrink-0">
                        <FolderOpen className="w-4 h-4 text-brand" />
                      </div>

                      <div className="min-w-0 flex-1">
                        {editingId === w.id ? (
                          <div
                          className="flex items-center gap-1"
                            onClick={(e) => e.stopPropagation()}
                          >
                            <input
                              type="text"
                              value={editNameInput}
                              onChange={(e) => setEditNameInput(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') saveEditing(w.id, e as any);
                                if (e.key === 'Escape') setEditingId(null);
                              }}
                              autoFocus
                              className="bg-ink-900 border border-brand rounded-md px-2 py-1 text-xs text-content focus:outline-none w-full"
                            />
                            <button
                              onClick={(e) => saveEditing(w.id, e)}
                              className="p-1 text-success hover:text-content"
                              aria-label="Save name"
                            >
                            <Check className="w-4 h-4" />
                            </button>
                          </div>
                        ) : (
                          <div className="flex items-center gap-1.5">
                            <span className="text-sm font-medium text-content group-hover:text-brand transition-colors truncate">
                              {w.name}
                            </span>
                            <button
                              onClick={(e) => startEditing(w, e)}
                              className="p-0.5 rounded text-content-muted hover:text-content opacity-0 group-hover:opacity-100 transition-opacity"
                              title="Rename workflow"
                            >
                            <Edit2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        )}
                        <p className="text-2xs text-content-muted truncate mt-0.5">
                          {w.description || `${w.nodes.length} stage audio processing network`}
                        </p>
                      </div>
                    </div>

                      {/* Category */}
                      <div className="col-span-3 sm:col-span-2 hidden sm:flex items-center gap-1.5">
                        <span className="text-xs text-content-secondary">{w.category || 'General'}</span>
                    </div>

                    {/* Nodes & structure */}
                    <div className="hidden sm:flex sm:col-span-2 items-center gap-1.5 text-xs text-content-secondary font-mono vf-tnum">
                      <span className="text-content font-medium whitespace-nowrap">
                        {w.nodes.length}n
                      </span>
                      <span className="text-content-muted whitespace-nowrap">· {w.edges.length} wires</span>
                    </div>

                    {/* Last updated */}
                    <div className="col-span-2 hidden lg:flex items-center gap-1.5 text-xs text-content-muted vf-tnum">
                      <Clock className="w-3.5 h-3.5" />
                      <span>{new Date(w.updated_at || w.created_at).toLocaleDateString()}</span>
                    </div>

                    {/* Actions */}
                    <div className="col-span-5 sm:col-span-4 lg:col-span-2 flex items-center justify-end gap-0.5">
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          onOpenWorkflow(w.id);
                        }}
                        className="px-2.5 h-7 rounded-md bg-elevated hover:bg-brand hover:text-ink-1000 text-content-secondary text-xs font-medium border border-line transition-colors"
                        title="Open in canvas"
                      >
                        Open
                      </button>

                      <button
                        onClick={(e) => handleDuplicate(w.id, e)}
                        className="hidden sm:inline-flex p-1.5 rounded-md hover:bg-elevated text-content-muted hover:text-brand transition-colors"
                        title="Duplicate workflow"
                      >
                      <Copy className="w-4 h-4" />
                      </button>

                      <button
                        onClick={(e) => handleExport(w, e)}
                        className="hidden sm:inline-flex p-1.5 rounded-md hover:bg-elevated text-content-muted hover:text-info transition-colors"
                        title="Export JSON"
                      >
                      <Download className="w-4 h-4" />
                      </button>

                      <button
                        onClick={(e) => handleDelete(w.id, w.name, e)}
                        className="p-1.5 rounded-md hover:bg-elevated text-content-muted hover:text-danger transition-colors"
                        title="Delete workflow"
                      >
                      <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
          </section>
      </div>

      {/* Import JSON Modal */}
      {showImportModal && (
        <div
          className="fixed inset-0 z-50 bg-ink-1000/70 backdrop-blur-sm flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Import workflow"
        >
          <div className="vf-panel w-full max-w-lg max-h-[90vh] flex flex-col overflow-hidden shadow-elev2 vf-enter">
            <div className="flex items-center justify-between border-b border-line px-5 h-14 shrink-0 bg-ink-900">
              <div className="flex items-center gap-2 text-content font-semibold text-sm">
                <Upload className="w-4 h-4 text-brand" />
                <span>Import workflow JSON</span>
              </div>
              <button
                onClick={() => setShowImportModal(false)}
                className="vf-icon-btn"
                aria-label="Close"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

              <div className="p-5 flex-1 overflow-y-auto vf-scroll space-y-3">
                <p className="text-xs text-content-secondary">
                  Paste exported workflow DAG JSON with node configurations and connections.
              </p>
              <textarea
                rows={9}
                value={importJsonInput}
                onChange={(e) => setImportJsonInput(e.target.value)}
                placeholder="Paste exported workflow JSON here..."
                className="vf-input font-mono text-xs resize-none leading-relaxed"
                autoFocus
              />
            </div>

              <div className="flex items-center justify-end gap-2 px-5 h-16 border-t border-line shrink-0 bg-ink-900">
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
