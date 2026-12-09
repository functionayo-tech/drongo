import React, { useEffect, useState } from 'react';
import type {
  AgentProfile,
  CompiledInstructionsManifest,
  InstructionTreeNode,
  RoleKind,
} from '@drongo/protocol';
import { Eye, FileCode2, Lock, Save, ShieldCheck } from 'lucide-react';
import type { MessageKey } from '../i18n';

interface InstructionsViewProps {
  tree: InstructionTreeNode[];
  profiles: AgentProfile[];
  onLoadFile: (node: InstructionTreeNode) => Promise<string>;
  onSaveFile: (node: InstructionTreeNode, content: string) => Promise<void>;
  onPreview: (
    profileId: string,
    role: RoleKind
  ) => Promise<CompiledInstructionsManifest>;
  t: (key: MessageKey, vars?: Record<string, string | number>) => string;
}

export const InstructionsView: React.FC<InstructionsViewProps> = ({
  tree,
  profiles,
  onLoadFile,
  onSaveFile,
  onPreview,
  t,
}) => {
  const [selectedId, setSelectedId] = useState<string>(tree[0]?.id ?? '');
  const [file, setFile] = useState<{ path: string; content: string } | null>(null);
  const [mode, setMode] = useState<'edit' | 'inspector'>('edit');
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);

  const [previewProfileId, setPreviewProfileId] = useState<string>(
    profiles[0]?.id ?? ''
  );
  const [previewRole, setPreviewRole] = useState<RoleKind>('worker');
  const [manifest, setManifest] = useState<CompiledInstructionsManifest | null>(null);

  const selectedNode = tree.find((n) => n.id === selectedId) ?? tree[0];
  const loaded = file && file.path === selectedNode?.path;
  const nodeLabel = (node: InstructionTreeNode) => node.scope === 'project-memory' ? t('projectMemory') : node.label;

  useEffect(() => {
    if (!selectedNode) return;
    let active = true;
    void onLoadFile(selectedNode).then((text) => {
      if (active) setFile({ path: selectedNode.path, content: text });
    });
    return () => {
      active = false;
    };
  }, [selectedNode?.id, selectedNode?.path]);

  useEffect(() => {
    if (mode !== 'inspector' || !previewProfileId) return;
    let active = true;
    void onPreview(previewProfileId, previewRole).then((m) => {
      if (active) setManifest(m);
    });
    return () => {
      active = false;
    };
  }, [mode, previewProfileId, previewRole]);

  useEffect(() => {
    if (!savedNotice) return;
    const timer = setTimeout(() => setSavedNotice(false), 1800);
    return () => clearTimeout(timer);
  }, [savedNotice]);

  const handleSave = async () => {
    if (!selectedNode || selectedNode.readOnly || !loaded) return;
    setSaving(true);
    setSavedNotice(false);
    try {
      await onSaveFile(selectedNode, file.content);
      setSavedNotice(true);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="inst-split">
      {/* Left Hierarchy Rail */}
      <aside className="inst-rail">
        <div className="sidebar-section-label">{t('instTreeTitle')}</div>
        {tree.map((node) => (
          <button
            key={node.id}
            className={`sidebar-item ${selectedNode?.id === node.id ? 'active' : ''}`}
            style={{ flexDirection: 'column', alignItems: 'stretch', gap: 2, padding: '8px 10px' }}
            onClick={() => {
              setSelectedId(node.id);
              setMode('edit');
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
              <span className="sidebar-truncate" style={{ fontSize: 12.5 }}>
                {nodeLabel(node)}
              </span>
              {node.readOnly && <Lock size={11} color="var(--ink-muted)" />}
            </div>
            <div className="mono sidebar-truncate" style={{ fontSize: 10.5, color: 'var(--ink-muted)' }}>
              {node.path}
            </div>
          </button>
        ))}
      </aside>

      {/* Right Editor & Inspector */}
      <section className="inst-editor-pane">
        <div className="aux-tabs" style={{ padding: '0 20px' }}>
          <div className="aux-tab-list">
            <button
              className={`aux-tab ${mode === 'edit' ? 'active' : ''}`}
              onClick={() => setMode('edit')}
            >
              <FileCode2 size={13} /> {t('tabEdit')}
            </button>
            <button
              className={`aux-tab ${mode === 'inspector' ? 'active' : ''}`}
              onClick={() => setMode('inspector')}
            >
              <Eye size={13} /> {t('tabEffective')}
            </button>
          </div>

          {mode === 'edit' && selectedNode && !selectedNode.readOnly && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              {savedNotice && <span className="badge pass">{t('savedBadge')}</span>}
              <button
                className="btn btn-cta btn-xs"
                disabled={saving || !loaded}
                onClick={() => void handleSave()}
              >
                <Save size={12} /> {saving ? t('savingBtn') : t('saveBtn')}
              </button>
            </div>
          )}
        </div>

        {mode === 'edit' ? (
          <div style={{ flex: 1, padding: '18px 20px', display: 'flex', flexDirection: 'column', gap: 12, minHeight: 0 }}>
            {selectedNode && (
              <>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                  <div>
                    <div style={{ fontWeight: 600 }}>{nodeLabel(selectedNode)}</div>
                    <div className="mono" style={{ fontSize: 11.5, color: 'var(--ink-muted)' }}>
                      {selectedNode.path}
                    </div>
                  </div>
                  {selectedNode.scope !== 'project-memory' && <span className={`badge ${selectedNode.readOnly ? 'warning' : ''}`}>
                    {selectedNode.readOnly ? t('readOnlyNative') : selectedNode.scope}
                  </span>}
                </div>
                {selectedNode.scope === 'project-memory' && (
                  <div id="project-memory-hint" className="metric-sub">{t('projectMemoryHint')}</div>
                )}
                <textarea
                  className="inst-editor-area"
                  aria-label={nodeLabel(selectedNode)}
                  aria-describedby={selectedNode.scope === 'project-memory' ? 'project-memory-hint' : undefined}
                  readOnly={selectedNode.readOnly || !loaded}
                  value={loaded ? file.content : ''}
                  onChange={(e) => setFile({ path: selectedNode.path, content: e.target.value })}
                  placeholder={t('instPlaceholder')}
                />
              </>
            )}
          </div>
        ) : (
          <div style={{ flex: 1, overflowY: 'auto', padding: '18px 20px', display: 'flex', flexDirection: 'column', gap: 14 }}>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
              <select
                className="input"
                value={previewProfileId}
                onChange={(e) => setPreviewProfileId(e.target.value)}
              >
                {profiles.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} ({p.adapter})
                  </option>
                ))}
              </select>
              <select
                className="input"
                value={previewRole}
                onChange={(e) => setPreviewRole(e.target.value as RoleKind)}
              >
                <option value="commander">commander</option>
                <option value="worker">worker</option>
                <option value="verifier">verifier</option>
              </select>
              {manifest && (
                <span className="badge pass mono">
                  <ShieldCheck size={11} /> sha256:{manifest.combinedHash.slice(0, 10)}
                </span>
              )}
            </div>

            {manifest && (
              <>
                <div className="sheet" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <div style={{ fontWeight: 600, fontSize: 12.5 }}>{t('layerChainTitle')}</div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                    {manifest.layers.map((layer) => (
                      <span
                        key={layer.id}
                        className={`badge ${layer.exists ? 'info' : ''}`}
                        style={{ opacity: layer.exists ? 1 : 0.45 }}
                      >
                        {layer.label} · {layer.injectionMode}
                      </span>
                    ))}
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--ink-secondary)' }}>
                    {t('permIntersection')}: {t('permWrite')}=
                    <strong>{manifest.permissionSummary.canWrite ? t('yes') : t('no')}</strong> ·{' '}
                    {t('permExec')}=
                    <strong>{manifest.permissionSummary.canRunCommands ? t('yes') : t('no')}</strong> ·{' '}
                    {t('permLocal')}=
                    <strong>{manifest.permissionSummary.localOnly ? t('on') : t('off')}</strong>
                  </div>
                </div>
                <div className="code-surface" style={{ whiteSpace: 'pre-wrap' }}>
                  {manifest.effectivePrompt}
                </div>
              </>
            )}
          </div>
        )}
      </section>
    </div>
  );
};
