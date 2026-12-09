import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  countRuns,
  createGoldenReplayFixture,
  type AgentEvent,
  type BootstrapResponse,
  type ClarifyRunRequest,
  type CompiledInstructionsManifest,
  type DiscoveredModels,
  type DrongoConfig,
  type InstructionTreeNode,
  type RoleKind,
  type RunDetailSnapshot,
  type RunMode,
  type TokenProfile,
} from '@drongo/protocol';
import {
  Archive,
  ArchiveRestore,
  BarChart3,
  ChevronDown,
  ChevronRight,
  FileCode2,
  FolderGit2,
  FolderPlus,
  Moon,
  PanelLeft,
  PanelRight,
  Pencil,
  Plus,
  SlidersHorizontal,
  Sparkles,
  Sun,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import { setCsrfToken, studioApi } from './api';
import { createTranslator, fmtTokens, type Locale } from './i18n';
import { ACTIVE_RUN_STATES, mergeRunSnapshot } from './runTrace';
import { StudioWorkspace } from './components/StudioWorkspace';
import { TeamRosterView } from './components/TeamRosterView';
import { InstructionsView } from './components/InstructionsView';
import { UsageQuotaView } from './components/UsageQuotaView';

type DrawerKind = null | 'team' | 'instructions' | 'usage';
type ThemeMode = 'dark' | 'light';
type UsagePlacement = 'hidden' | 'header' | 'sidebar' | 'inspector';

interface DesktopBridge {
  isDesktopApp: boolean;
  platform: string;
  pickFolder?: () => Promise<string | null>;
  setTheme?: (theme: ThemeMode) => void;
}

function getDesktopBridge(): DesktopBridge | undefined {
  return (window as unknown as { drongoDesktop?: DesktopBridge }).drongoDesktop;
}

function readPref<T extends string>(
  key: string,
  fallback: T,
  allowed: readonly T[]
): T {
  try {
    const val = localStorage.getItem(key) as T | null;
    if (val && allowed.includes(val)) return val;
  } catch {
    // ignore storage failures
  }
  return fallback;
}

export default function App() {
  const [locale, setLocale] = useState<Locale>(() =>
    readPref('drongo.locale', 'en', ['en', 'zh'] as const)
  );
  const [theme, setTheme] = useState<ThemeMode>(() =>
    readPref('drongo.theme', 'dark', ['dark', 'light'] as const)
  );
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [drawer, setDrawer] = useState<DrawerKind>(null);
  const [displayMenuOpen, setDisplayMenuOpen] = useState(false);
  const [usagePlacement, setUsagePlacement] = useState<UsagePlacement>(() =>
    readPref('drongo.usagePlacement', 'hidden', [
      'hidden',
      'header',
      'sidebar',
      'inspector',
    ] as const)
  );
  const [showContextStrip, setShowContextStrip] = useState<boolean>(() =>
    readPref('drongo.contextStrip', 'on', ['on', 'off'] as const) === 'on'
  );

  const [addingProject, setAddingProject] = useState(false);
  const [newProjPath, setNewProjPath] = useState('');
  const [newProjName, setNewProjName] = useState('');
  const [renamingProjectId, setRenamingProjectId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [showArchived, setShowArchived] = useState(false);

  const [data, setData] = useState<BootstrapResponse | null>(null);
  const [demoMode, setDemoMode] = useState(false);
  const [runMode, setRunMode] = useState<RunMode>('auto');
  const [tokenProfile, setTokenProfile] = useState<TokenProfile>('balanced');
  const [draftNumber, setDraftNumber] = useState(0);
  const sessionId = data?.activeRun?.run.id ?? `${data?.projectId}:draft:${draftNumber}`;
  const savedMode = data?.activeRun?.run.mode ?? 'auto';
  const savedProfile = data?.activeRun?.run.tokenProfile ?? data?.config.features.tokenProfile ?? 'balanced';
  useEffect(() => setRunMode(savedMode), [sessionId, savedMode]);
  useEffect(() => setTokenProfile(savedProfile), [sessionId, savedProfile]);
  const searchFiles = useCallback((q: string) => demoMode ? Promise.resolve([]) : studioApi.listFiles(q), [demoMode]);
  const replaySnapshot = useRef<RunDetailSnapshot | null>(null);
  const [busy, setBusy] = useState(false);
  const [verifyingKey, setVerifyingKey] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prefsHydratedRef = useRef(false);
  const lastSavedPrefsRef = useRef<string>('');
  const [models, setModels] = useState<DiscoveredModels | null>(null);
  const [loadingModels, setLoadingModels] = useState(false);

  const t = useMemo(() => createTranslator(locale), [locale]);
  const desktop = useMemo(() => getDesktopBridge(), []);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    desktop?.setTheme?.(theme);
    try {
      localStorage.setItem('drongo.theme', theme);
    } catch {}
  }, [theme, desktop]);

  useEffect(() => {
    document.documentElement.lang = locale === 'zh' ? 'zh-CN' : 'en';
    try {
      localStorage.setItem('drongo.locale', locale);
    } catch {}
  }, [locale]);

  useEffect(() => {
    try {
      localStorage.setItem('drongo.usagePlacement', usagePlacement);
    } catch {}
  }, [usagePlacement]);

  useEffect(() => {
    try {
      localStorage.setItem('drongo.contextStrip', showContextStrip ? 'on' : 'off');
    } catch {}
  }, [showContextStrip]);

  useEffect(() => {
    if (!prefsHydratedRef.current || demoMode) return;
    const payload = { theme, locale, usagePlacement, showContextStrip };
    const serialized = JSON.stringify(payload);
    if (serialized === lastSavedPrefsRef.current) return;
    lastSavedPrefsRef.current = serialized;
    void studioApi.savePreferences(payload).catch(() => {});
  }, [theme, locale, usagePlacement, showContextStrip, demoMode]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (displayMenuOpen) {
          setDisplayMenuOpen(false);
          return;
        }
        if (drawer) {
          setDrawer(null);
          return;
        }
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'b') {
        e.preventDefault();
        setSidebarOpen((v) => !v);
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'i') {
        e.preventDefault();
        setInspectorOpen((v) => !v);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [drawer, displayMenuOpen]);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, []);

  const showToast = (msg: string) => {
    setToast(msg);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => {
      toastTimerRef.current = null;
      setToast(null);
    }, 2600);
  };

  useEffect(() => {
    let active = true;
    studioApi
      .bootstrap()
      .then((res) => {
        if (!active) return;
        setCsrfToken(res.csrfToken);
        const p = res.preferences;
        const resolvedTheme = p?.theme ?? theme;
        const resolvedLocale = p?.locale ?? locale;
        const resolvedPlacement = p?.usagePlacement ?? usagePlacement;
        const resolvedStrip = p?.showContextStrip ?? showContextStrip;
        lastSavedPrefsRef.current = JSON.stringify({
          theme: resolvedTheme,
          locale: resolvedLocale,
          usagePlacement: resolvedPlacement,
          showContextStrip: resolvedStrip,
        });
        if (p?.theme) setTheme(p.theme);
        if (p?.locale) setLocale(p.locale);
        if (p?.usagePlacement) setUsagePlacement(p.usagePlacement);
        if (typeof p?.showContextStrip === 'boolean') setShowContextStrip(p.showContextStrip);
        prefsHydratedRef.current = true;
        setData(res);
        setDemoMode(false);
      })
      .catch(() => {
        if (!active) return;
        const golden = createGoldenReplayFixture();
        setData(golden.bootstrap);
        setDemoMode(true);
      });
    return () => {
      active = false;
    };
  }, []);

  const liveRunId = !demoMode && data?.activeRun !== replaySnapshot.current && data?.activeRun?.run.id;
  const projectId = data?.projectId;
  const preview = demoMode || data?.activeRun === replaySnapshot.current;
  useEffect(() => {
    if (drawer !== 'usage' || preview || !projectId) return;
    let current = true;
    void studioApi.bootstrap().then(fresh => {
      if (current && fresh.projectId === projectId) {
        setData(prev => prev?.projectId === projectId ? { ...prev, usageSummary: fresh.usageSummary, quotas: fresh.quotas } : prev);
      }
    }).catch(() => {});
    return () => { current = false; };
  }, [drawer, projectId, preview]);
  const updateRun = (snap: RunDetailSnapshot) => {
    setData(prev => {
      if (!prev) return prev;
      const activeRun = prev.activeRun?.run.id === snap.run.id
        ? mergeRunSnapshot(prev.activeRun, snap) : prev.activeRun;
      const runs = prev.runs.map(r => r.id === snap.run.id && r.version <= snap.run.version ? snap.run : r);
      return { ...prev, activeRun, runs };
    });
  };

  // Subscribe to SSE updates for active run (stream events immediately + refresh snapshot on structural changes)
  useEffect(() => {
    if (!liveRunId) return;
    const runId = liveRunId;
    let refreshTimer: ReturnType<typeof setTimeout> | null = null;
    const immediateRefresh = new Set([
      'state.changed',
      'decision.requested',
      'decision.resolved',
      'step.started',
      'step.finished',
      'gate.finished',
      'verdict.recorded',
      'delivery.ready',
      'message.final',
      'error',
    ]);
    const scheduleRefresh = (immediate: boolean) => {
      if (immediate) {
        if (refreshTimer) {
          clearTimeout(refreshTimer);
          refreshTimer = null;
        }
        void studioApi.getRun(runId).then(updateRun).catch(() => {});
        return;
      }
      if (refreshTimer) return;
      refreshTimer = setTimeout(() => {
        refreshTimer = null;
        void studioApi.getRun(runId).then(updateRun).catch(() => {});
      }, 450);
    };

    const es = new EventSource(`/api/runs/${encodeURIComponent(runId)}/events`);
    es.onmessage = (msg) => {
      let incoming: AgentEvent | undefined;
      try {
        incoming = JSON.parse(msg.data) as AgentEvent;
      } catch {
        // fallback to snapshot refresh
      }
      if (incoming && incoming.runId === runId && typeof incoming.seq === 'number') {
        const ev = incoming;
        setData((prev) => {
          if (!prev || prev.activeRun?.run.id !== runId) return prev;
          if (prev.activeRun.events.some((e) => e.seq === ev.seq)) return prev;
          return {
            ...prev,
            activeRun: {
              ...prev.activeRun,
              events: [...prev.activeRun.events, ev],
            },
          };
        });
        scheduleRefresh(immediateRefresh.has(ev.kind));
      } else {
        scheduleRefresh(true);
      }
    };
    return () => {
      if (refreshTimer) clearTimeout(refreshTimer);
      es.close();
    };
  }, [liveRunId]);

  const handleRefreshModels = useCallback(async (force = false) => {
    if (demoMode) return;
    setLoadingModels(true);
    try {
      const discovered = await studioApi.getModels(force);
      setModels(discovered);
    } catch {
      // keep existing model suggestions
    } finally {
      setLoadingModels(false);
    }
  }, [demoMode]);

  useEffect(() => {
    if (drawer === 'team' && !demoMode) {
      void handleRefreshModels(false);
    }
  }, [drawer, demoMode, handleRefreshModels]);

  if (!data) {
    return (
      <div
        className="desktop-shell"
        style={{ display: 'grid', placeItems: 'center', gridTemplateColumns: '1fr' }}
      >
        <span className="badge info">{t('connecting')}</span>
      </div>
    );
  }

  const verifiedCount = data.config.profiles.filter((p) =>
    Object.values(p.lastVerify ?? {}).some(
      (v) => v?.grade === 'pass' || v?.grade === 'degraded'
    )
  ).length;

  const totalTokens =
    data.usageSummary.totalInputTokens + data.usageSummary.totalOutputTokens;

  const handleRegisterProject = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newProjPath.trim()) return;
    if (demoMode) {
      showToast(t('toastProjectAdded'));
      setAddingProject(false);
      setNewProjPath('');
      setNewProjName('');
      return;
    }
    try {
      const fresh = await studioApi.registerProject({
        rootPath: newProjPath.trim(),
        name: newProjName.trim() || undefined,
      });
      setCsrfToken(fresh.csrfToken);
      setData(fresh);
      setAddingProject(false);
      setNewProjPath('');
      setNewProjName('');
      showToast(t('toastProjectAdded'));
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSwitchProject = async (projectId: string) => {
    if (projectId === data.projectId) return;
    if (demoMode) {
      setData((prev) =>
        prev
          ? {
              ...prev,
              projectId,
              projects: prev.projects.map((p) => ({
                ...p,
                active: p.id === projectId,
              })),
            }
          : prev
      );
      showToast(t('toastProjectSwitched'));
      return;
    }
    try {
      const fresh = await studioApi.activateProject(projectId);
      setCsrfToken(fresh.csrfToken);
      setData(fresh);
      showToast(t('toastProjectSwitched'));
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRenameProject = async (projectId: string) => {
    const trimmed = renameDraft.trim();
    setRenamingProjectId(null);
    if (!trimmed) return;
    if (demoMode) {
      setData((prev) =>
        prev
          ? {
              ...prev,
              projects: prev.projects.map((p) =>
                p.id === projectId ? { ...p, name: trimmed } : p
              ),
            }
          : prev
      );
      showToast(t('toastProjectRenamed'));
      return;
    }
    try {
      const fresh = await studioApi.renameProject(projectId, trimmed);
      setCsrfToken(fresh.csrfToken);
      setData(fresh);
      showToast(t('toastProjectRenamed'));
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRemoveProject = async (projectId: string, name: string) => {
    if (data.projects.length <= 1) return;
    if (!window.confirm(t('confirmRemoveProject', { name }))) return;
    if (demoMode) {
      setData((prev) => {
        if (!prev) return prev;
        const remaining = prev.projects.filter((p) => p.id !== projectId);
        return { ...prev, projects: remaining, projectId: remaining[0]?.id ?? prev.projectId };
      });
      showToast(t('toastProjectRemoved'));
      return;
    }
    try {
      const fresh = await studioApi.removeProject(projectId);
      setCsrfToken(fresh.csrfToken);
      setData(fresh);
      showToast(t('toastProjectRemoved'));
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  };

  const handleArchiveRun = async (runId: string, archived: boolean) => {
    if (demoMode) {
      setData((prev) =>
        prev
          ? {
              ...prev,
              runs: prev.runs.map((r) => (r.id === runId ? { ...r, archived } : r)),
            }
          : prev
      );
      showToast(archived ? t('toastTaskArchived') : t('toastTaskRestored'));
      return;
    }
    try {
      await studioApi.archiveRun(runId, archived);
      const fresh = await studioApi.bootstrap();
      setData(fresh);
      showToast(archived ? t('toastTaskArchived') : t('toastTaskRestored'));
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSaveConfig = async (next: DrongoConfig) => {
    setData((prev) => (prev ? { ...prev, config: next } : prev));
    if (demoMode) {
      showToast(t('toastConfigSaved'));
      return;
    }
    const saved = await studioApi.saveConfig(next);
    setData((prev) => (prev?.config === next ? { ...prev, config: saved } : prev));
    showToast(t('toastConfigSaved'));
  };

  const handleRefreshDoctor = async () => {
    if (demoMode) return;
    const [doctor] = await Promise.all([
      studioApi.refreshDoctor(),
      handleRefreshModels(true),
    ]);
    setData((prev) => (prev ? { ...prev, doctor } : prev));
    showToast(t('toastDoctorRefreshed'));
  };

  const handleRefreshQuotas = async () => {
    if (demoMode) return;
    const quotas = await studioApi.refreshQuotas();
    setData((prev) => (prev ? { ...prev, quotas } : prev));
  };

  const handleVerifyAgent = async (
    profileId: string,
    role: RoleKind,
    live: boolean
  ) => {
    const key = `${profileId}:${role}`;
    setVerifyingKey(key);
    try {
      if (demoMode) {
        await new Promise((r) => setTimeout(r, 380));
        showToast(`${profileId} (${role}): PASS`);
        return;
      }
      const res = await studioApi.verifyAgent(profileId, { role, live });
      setData((prev) => (prev ? { ...prev, config: res.config } : prev));
      showToast(`${role}: ${res.report.grade.toUpperCase()}`);
    } finally {
      setVerifyingKey(null);
    }
  };

  const handleSelectRun = async (runId: string) => {
    if (demoMode) return;
    const snap = await studioApi.getRun(runId);
    setData((prev) => (prev ? { ...prev, activeRun: snap } : prev));
  };

  const handleChangeTokenProfile = (next: TokenProfile) => {
    setTokenProfile(next);
    const config = { ...data.config, features: { ...data.config.features, tokenProfile: next } };
    setData(prev => prev ? { ...prev, config } : prev);
    if (!demoMode) void studioApi.saveConfig(config).catch(() => {});
  };

  const handleSubmitIntent = async (intent: string, opts?: { mode: RunMode; tokenProfile: TokenProfile; contextFiles: string[] }) => {
    if (busy || (data.activeRun && ACTIVE_RUN_STATES.has(data.activeRun.run.state))) return false;
    setBusy(true);
    try {
      if (demoMode || (data.activeRun && !liveRunId)) {
        showToast(t('toastDemoLoaded'));
        return false;
      }
      const options = {
        autoApprove: data.config.features.autoApprovePlan,
        mode: opts?.mode ?? runMode,
        tokenProfile: opts?.tokenProfile ?? tokenProfile,
        contextFiles: opts?.contextFiles?.length ? opts.contextFiles : undefined,
      };
      if (data.activeRun) {
        updateRun(await studioApi.continueRun(data.activeRun.run.id, { message: intent, ...options }));
      } else {
        const snap = await studioApi.createRun({ intent, ...options });
        setData(prev => prev?.projectId === data.projectId
          ? { ...prev, activeRun: prev.activeRun ?? snap, runs: [snap.run, ...prev.runs.filter(r => r.id !== snap.run.id)] }
          : prev);
      }
      return true;
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const handleEditLastPrompt = async (runId: string, prompt: string) => {
    setBusy(true);
    try {
      updateRun(await studioApi.editLastPrompt(runId, { prompt, autoApprove: data.config.features.autoApprovePlan }));
      showToast(t('promptResent'));
      return true;
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const handleApproveRun = async (runId: string) => {
    setBusy(true);
    try {
      updateRun(await studioApi.approveRun(runId));
      showToast(t('toastApproved'));
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleClarifyRun = async (runId: string, body: ClarifyRunRequest) => {
    setBusy(true);
    try {
      updateRun(await studioApi.clarifyRun(runId, body));
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleCancelRun = async (runId: string) => {
    try {
      updateRun(await studioApi.cancelRun(runId));
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  };

  const handleNewSession = () => {
    setDraftNumber(n => n + 1);
    setData(prev => prev ? { ...prev, activeRun: undefined, chatMessages: [] } : prev);
  };

  const handleDeliverRun = async (
    runId: string,
    action: 'merge' | 'keep-branch' | 'rework',
    feedback?: string
  ) => {
    setBusy(true);
    try {
      if (demoMode) {
        showToast(
          action === 'merge'
            ? t('toastMerged')
            : action === 'rework'
              ? t('toastRework')
              : t('toastKept')
        );
        return;
      }
      const snap = await studioApi.deliverRun(runId, { action, feedback });
      updateRun(snap);
      const fresh = await studioApi.bootstrap();
      setData(prev => prev?.projectId === fresh.projectId
        ? { ...prev, usageSummary: fresh.usageSummary, quotas: fresh.quotas } : prev);
      showToast(
        action === 'merge'
          ? t('toastMerged')
          : action === 'rework'
            ? t('toastRework')
            : t('toastKept')
      );
    } finally {
      setBusy(false);
    }
  };

  const handleLoadInstruction = async (node: InstructionTreeNode) => {
    if (demoMode) {
      return `# ${node.label}\n\n- Keep changes scoped to the Mandate\n- Never mutate native instruction files\n`;
    }
    const res = await studioApi.getInstructionFile(node.scope, node.key);
    return res.content;
  };

  const handleSaveInstruction = async (
    node: InstructionTreeNode,
    content: string
  ) => {
    if (demoMode) return;
    await studioApi.saveInstructionFile({
      scope: node.scope,
      key: node.key,
      content,
    });
    const fresh = await studioApi.bootstrap();
    setData(fresh);
  };

  const handlePreviewInstructions = async (
    profileId: string,
    role: RoleKind
  ): Promise<CompiledInstructionsManifest> => {
    if (demoMode) {
      return {
        profileId,
        role,
        compiledAt: new Date().toISOString(),
        combinedHash: 'demo9f8e7d6c5b4a',
        layers: [
          { id: 'l1', scope: 'global-default', label: 'Global Default', path: '~/.config/drongo/agent.md', exists: true, readOnly: false, content: '', injectionMode: 'stdin' },
          { id: 'l2', scope: 'project-shared', label: 'Project Shared', path: '.drongo/agent.md', exists: true, readOnly: false, content: '', injectionMode: 'stdin' },
          { id: 'l3', scope: 'native-project', label: 'Native AGENTS.md', path: 'AGENTS.md', exists: true, readOnly: true, content: '', injectionMode: 'native-cli' },
        ],
        effectivePrompt: `# Effective Instructions (${profileId} · ${role})\n\n[Global Default] Concise engineering output.\n[Project Shared] Strict TypeScript & tests.\n[Permission Guard] Scoped writes only.`,
        conflicts: [],
        permissionSummary: {
          allowedPaths: ['src/**', 'test/**'],
          forbiddenPaths: ['.env*', 'AGENTS.md', 'CLAUDE.md', 'GEMINI.md'],
          canWrite: role === 'worker',
          canRunCommands: role !== 'commander',
          localOnly: false,
        },
      };
    }
    const res = await studioApi.previewInstructions(profileId, role);
    return res.manifest;
  };

  const loadGoldenReplay = () => {
    const golden = createGoldenReplayFixture(data.projectRoot);
    replaySnapshot.current = golden.runSnapshot;
    setData((prev) =>
      prev
        ? {
            ...prev,
            activeRun: golden.runSnapshot,
            chatMessages: golden.bootstrap.chatMessages,
            quotas: golden.bootstrap.quotas,
            usageSummary: golden.bootstrap.usageSummary,
          }
        : prev
    );
    setDrawer(null);
    setInspectorOpen(true);
    showToast(t('toastDemoLoaded'));
  };

  const isMac = desktop?.platform === 'darwin' || /Mac/i.test(navigator.platform);
  const modKey = isMac ? '⌘' : 'Ctrl+';
  const activeRuns = data.runs.filter((r) => !r.archived);
  const archivedRuns = data.runs.filter((r) => r.archived);

  const desktopClass = desktop?.isDesktopApp
    ? desktop.platform === 'win32'
      ? 'is-desktop is-desktop-win'
      : desktop.platform === 'darwin'
        ? 'is-desktop is-desktop-mac'
        : 'is-desktop'
    : '';

  return (
    <div className={`desktop-shell ${desktopClass} ${sidebarOpen ? '' : 'sidebar-collapsed'}`}>
      {/* Left Desktop Sidebar: Isolated Projects -> Tasks Tree */}
      <aside className="sidebar">
        <div className="sidebar-brand">
          <div className="brand-lockup">
            <div className="brand-glyph">D</div>
            <span className="brand-name">{t('appName')}</span>
          </div>
          <button
            className="icon-btn"
            title={t('addProject')}
            onClick={() => setAddingProject((v) => !v)}
          >
            <FolderPlus size={15} />
          </button>
        </div>

        <div className="sidebar-body">
          {addingProject && (
            <form className="add-project-box" onSubmit={(e) => void handleRegisterProject(e)}>
              <div style={{ display: 'flex', gap: 5 }}>
                <input
                  className="input"
                  style={{ flex: 1, minWidth: 0 }}
                  placeholder={t('projectPathPlaceholder')}
                  value={newProjPath}
                  onChange={(e) => setNewProjPath(e.target.value)}
                  autoFocus
                />
                {desktop?.pickFolder && (
                  <button
                    type="button"
                    className="btn btn-xs"
                    style={{ height: 32 }}
                    onClick={async () => {
                      const picked = await desktop.pickFolder?.();
                      if (picked) setNewProjPath(picked);
                    }}
                  >
                    {t('browseFolder')}
                  </button>
                )}
              </div>
              <input
                className="input"
                placeholder={t('projectNamePlaceholder')}
                value={newProjName}
                onChange={(e) => setNewProjName(e.target.value)}
              />
              <div style={{ display: 'flex', gap: 6 }}>
                <button type="submit" className="btn btn-cta btn-xs" style={{ flex: 1 }}>
                  {t('addProjectConfirm')}
                </button>
                <button
                  type="button"
                  className="btn btn-xs"
                  onClick={() => setAddingProject(false)}
                >
                  {t('cancel')}
                </button>
              </div>
            </form>
          )}

          {/* Isolated Projects -> Tasks Tree */}
          <div className="sidebar-group">
            <div className="sidebar-section-label">{t('sectionProjects')}</div>
            {data.projects.map((proj) => {
              const isActive = proj.id === data.projectId;
              const counts = isActive && !demoMode ? countRuns(data.runs) : proj;
              const isRenaming = renamingProjectId === proj.id;
              return (
                <div key={proj.id} className="project-block">
                  <div
                    className={`project-row ${isActive ? 'active' : ''}`}
                    onClick={() => {
                      if (!isRenaming) void handleSwitchProject(proj.id);
                    }}
                    title={proj.rootPath}
                  >
                    <span className="sidebar-item-left" style={{ flex: 1 }}>
                      <FolderGit2 size={14} style={{ flexShrink: 0 }} />
                      {isRenaming ? (
                        <input
                          className="input"
                          style={{ height: 22, padding: '0 6px', fontSize: 12, width: '100%' }}
                          value={renameDraft}
                          autoFocus
                          onClick={(e) => e.stopPropagation()}
                          onChange={(e) => setRenameDraft(e.target.value)}
                          onBlur={() => void handleRenameProject(proj.id)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') void handleRenameProject(proj.id);
                            if (e.key === 'Escape') setRenamingProjectId(null);
                          }}
                        />
                      ) : (
                        <span className="sidebar-truncate">{proj.name}</span>
                      )}
                    </span>

                    {!isRenaming && (
                      <span className="mono" style={{ fontSize: 11, color: 'var(--ink-muted)', flexShrink: 0 }} title={t('projectCounts')}>
                        {counts.taskCount ?? '?'} / {counts.activeRunCount ?? '?'}
                      </span>
                    )}
                    {!isRenaming && (
                      <span className="row-actions" onClick={(e) => e.stopPropagation()}>
                        {isActive && (
                          <button
                            className="icon-btn"
                            style={{ width: 20, height: 20 }}
                            title={t('newTask')}
                            onClick={handleNewSession}
                          >
                            <Plus size={12} />
                          </button>
                        )}
                        <button
                          className="icon-btn"
                          style={{ width: 20, height: 20 }}
                          title={t('renameProject')}
                          onClick={() => {
                            setRenamingProjectId(proj.id);
                            setRenameDraft(proj.name);
                          }}
                        >
                          <Pencil size={11} />
                        </button>
                        {data.projects.length > 1 && (
                          <button
                            className="icon-btn"
                            style={{ width: 20, height: 20 }}
                            title={t('removeProject')}
                            onClick={() => void handleRemoveProject(proj.id, proj.name)}
                          >
                            <Trash2 size={11} />
                          </button>
                        )}
                      </span>
                    )}
                  </div>

                  {isActive && (
                    <div className="project-tasks">
                      {activeRuns.length === 0 && archivedRuns.length === 0 ? (
                        <div style={{ padding: '4px 8px', fontSize: 11.5, color: 'var(--ink-muted)' }}>
                          {t('noTasksInProject')}
                        </div>
                      ) : (
                        <>
                          {activeRuns.map((r) => (
                            <div
                              key={r.id}
                              className={`task-row ${data.activeRun?.run.id === r.id ? 'active' : ''}`}
                            >
                              <button
                                className="task-row-btn"
                                onClick={() => void handleSelectRun(r.id)}
                              >
                                <span
                                  className={`dot ${
                                    r.state === 'succeeded'
                                      ? 'pass'
                                      : r.state === 'failed'
                                        ? 'fail'
                                        : r.state === 'cancelled'
                                          ? ''
                                          : 'running'
                                  }`}
                                />
                                <span className="sidebar-truncate">{r.title}</span>
                              </button>
                              <span className="row-actions">
                                <button
                                  className="icon-btn"
                                  style={{ width: 20, height: 20 }}
                                  title={t('archiveTask')}
                                  onClick={() => void handleArchiveRun(r.id, true)}
                                >
                                  <Archive size={11} />
                                </button>
                              </span>
                            </div>
                          ))}

                          {archivedRuns.length > 0 && (
                            <>
                              <button
                                className="archived-toggle"
                                onClick={() => setShowArchived((v) => !v)}
                              >
                                {showArchived ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                                <span>{t('archivedSection', { count: archivedRuns.length })}</span>
                              </button>
                              {showArchived &&
                                archivedRuns.map((r) => (
                                  <div
                                    key={r.id}
                                    className={`task-row ${data.activeRun?.run.id === r.id ? 'active' : ''}`}
                                    style={{ opacity: 0.72 }}
                                  >
                                    <button
                                      className="task-row-btn"
                                      onClick={() => void handleSelectRun(r.id)}
                                    >
                                      <span className="dot" />
                                      <span className="sidebar-truncate">{r.title}</span>
                                    </button>
                                    <span className="row-actions">
                                      <button
                                        className="icon-btn"
                                        style={{ width: 20, height: 20 }}
                                        title={t('unarchiveTask')}
                                        onClick={() => void handleArchiveRun(r.id, false)}
                                      >
                                        <ArchiveRestore size={11} />
                                      </button>
                                    </span>
                                  </div>
                                ))}
                            </>
                          )}
                        </>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>

        {/* Footer Controls */}
        <div className="sidebar-footer">
          {data.config.features.quotaCockpit && usagePlacement === 'sidebar' && (
            <button
              className="hud-pill"
              style={{ width: '100%', justifyContent: 'space-between', borderRadius: 8 }}
              onClick={() => setDrawer(drawer === 'usage' ? null : 'usage')}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                <BarChart3 size={12} /> {fmtTokens(totalTokens)} tok
              </span>
              <span className="mono">${data.usageSummary.totalCostUsd.toFixed(4)}</span>
            </button>
          )}
          <div className="sidebar-controls">
            <div className="segmented" aria-label="Language">
              <button
                className={locale === 'en' ? 'active' : ''}
                onClick={() => setLocale('en')}
              >
                EN
              </button>
              <button
                className={locale === 'zh' ? 'active' : ''}
                onClick={() => setLocale('zh')}
              >
                中文
              </button>
            </div>

            <div className="segmented" aria-label="Theme">
              <button
                className={theme === 'dark' ? 'active' : ''}
                onClick={() => setTheme('dark')}
                title={t('darkTheme')}
              >
                <Moon size={12} />
              </button>
              <button
                className={theme === 'light' ? 'active' : ''}
                onClick={() => setTheme('light')}
                title={t('lightTheme')}
              >
                <Sun size={12} />
              </button>
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '0 2px' }}>
            <span className={`badge ${demoMode ? 'warning' : 'pass'}`}>
              <span className={`dot ${demoMode ? 'warning' : 'pass'}`} />
              {demoMode ? t('demoBadge') : t('liveBadge')}
            </span>
            <button className="btn btn-ghost btn-xs" onClick={loadGoldenReplay}>
              <Sparkles size={11} /> {t('loadGolden')}
            </button>
          </div>
        </div>
      </aside>

      {/* Main Single-Workspace Stage */}
      <div className="stage-shell">
        <header className="stage-header">
          <div className="stage-header-left">
            <button
              className="icon-btn"
              onClick={() => setSidebarOpen((v) => !v)}
              title={`Toggle Sidebar (${modKey}B)`}
            >
              <PanelLeft size={16} />
            </button>
            <span className="project-crumb mono">{data.projectRoot}</span>
          </div>

          <div className="stage-header-right">
            {/* Ambient Usage & Quota HUD (only shown here if user chooses Top Header placement) */}
            {data.config.features.quotaCockpit && usagePlacement === 'header' && (
              <button
                className="hud-pill"
                onClick={() => {
                  setDisplayMenuOpen(false);
                  setDrawer(drawer === 'usage' ? null : 'usage');
                }}
                title={t('hudUsage')}
              >
                <BarChart3 size={12} />
                <span className="mono">{fmtTokens(totalTokens)} tok</span>
                <span className="hud-sep" />
                <span className="mono">${data.usageSummary.totalCostUsd.toFixed(4)}</span>
                {data.quotas[0] && (
                  <>
                    <span className="hud-sep" />
                    <span>
                      {data.quotas[0].provider.split(' ')[0]}{' '}
                      {typeof data.quotas[0].remainingPct === 'number'
                        ? `${data.quotas[0].remainingPct}%`
                        : data.quotas[0].windowKind}
                    </span>
                  </>
                )}
              </button>
            )}

            {/* On-demand Tool Drawers (never leave your active workspace!) */}
            <button
              className={`btn btn-xs ${drawer === 'team' ? 'btn-cta' : ''}`}
              onClick={() => {
                setDisplayMenuOpen(false);
                setDrawer(drawer === 'team' ? null : 'team');
              }}
            >
              <Users size={12} /> {t('hudAgents')} ({verifiedCount}/{data.config.profiles.length})
            </button>

            <button
              className={`btn btn-xs ${drawer === 'instructions' ? 'btn-cta' : ''}`}
              onClick={() => {
                setDisplayMenuOpen(false);
                setDrawer(drawer === 'instructions' ? null : 'instructions');
              }}
            >
              <FileCode2 size={12} /> {t('hudInstructions')}
            </button>

            {/* Display & Placement Preferences Popover */}
            <div className="popover-anchor">
              <button
                className={`btn btn-xs ${displayMenuOpen ? 'btn-cta' : 'btn-ghost'}`}
                onClick={() => setDisplayMenuOpen((v) => !v)}
                title={t('hudDisplay')}
              >
                <SlidersHorizontal size={12} /> {t('hudDisplay')}
              </button>
              {displayMenuOpen && (
                <div className="popover-menu">
                  <div>
                    <div className="popover-group-label">{t('usagePlacementLabel')}</div>
                    <div className="placement-grid">
                      {(
                        [
                          ['hidden', t('placeHidden')],
                          ['header', t('placeHeader')],
                          ['sidebar', t('placeSidebar')],
                          ['inspector', t('placeInspector')],
                        ] as const
                      ).map(([id, label]) => (
                        <button
                          key={id}
                          className={`placement-opt ${usagePlacement === id ? 'active' : ''}`}
                          onClick={() => {
                            setUsagePlacement(id);
                            if (id === 'inspector') setInspectorOpen(true);
                          }}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <label
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      fontSize: 12,
                      color: 'var(--ink-secondary)',
                      cursor: 'pointer',
                    }}
                  >
                    <span>{t('contextStripToggle')}</span>
                    <input
                      type="checkbox"
                      checked={showContextStrip}
                      onChange={(e) => setShowContextStrip(e.target.checked)}
                    />
                  </label>

                  {data.config.features.quotaCockpit && (
                    <button
                      className="btn btn-xs"
                      style={{ width: '100%' }}
                      onClick={() => {
                        setDisplayMenuOpen(false);
                        setDrawer('usage');
                      }}
                    >
                      <BarChart3 size={12} /> {t('openUsageDetail')}
                    </button>
                  )}
                </div>
              )}
            </div>

            <button
              className={`btn btn-xs ${inspectorOpen ? '' : 'btn-ghost'}`}
              onClick={() => setInspectorOpen((v) => !v)}
              title={`Toggle Inspector (${modKey}I)`}
            >
              <PanelRight size={13} /> {t('toggleInspector')}
            </button>
          </div>
        </header>

        <main className="stage-body">
          <StudioWorkspace
            key={sessionId}
            messages={data.activeRun?.messages ?? []}
            activeRun={data.activeRun}
            usageSummary={data.usageSummary}
            quotas={data.quotas}
            showUsageInInspector={
              data.config.features.quotaCockpit && usagePlacement === 'inspector'
            }
            showContextStrip={showContextStrip}
            inspectorOpen={inspectorOpen}
            onOpenInspector={() => setInspectorOpen(true)}
            runMode={runMode}
            tokenProfile={tokenProfile}
            onChangeRunMode={setRunMode}
            onChangeTokenProfile={handleChangeTokenProfile}
            onSearchFiles={searchFiles}
            onOpenTeamDrawer={() => setDrawer('team')}
            leadAgentName={(data.config.profiles.find(p => p.id === data.config.defaultCommanderId)
              ?? data.config.profiles.find(p => p.enabled))?.name}
            autoApprovePlan={data.config.features.autoApprovePlan}
            onToggleAutoApprove={(next) =>
              void handleSaveConfig({
                ...data.config,
                features: { ...data.config.features, autoApprovePlan: next },
              })
            }
            onOpenUsageDrawer={() => setDrawer('usage')}
            onSubmitIntent={handleSubmitIntent}
            onEditLastPrompt={liveRunId ? handleEditLastPrompt : undefined}
            onApproveRun={handleApproveRun}
            onCancelRun={handleCancelRun}
            onClarifyRun={handleClarifyRun}
            onNewSession={handleNewSession}
            onDeliverRun={handleDeliverRun}
            busy={busy}
            t={t}
          />
        </main>
      </div>

      {/* On-Demand Slide-Over Drawer for Agents / agent.md / Usage & Quotas */}
      {drawer && (
        <div
          className="drawer-backdrop"
          onClick={(e) => {
            if (e.target === e.currentTarget) setDrawer(null);
          }}
        >
          <div className="drawer-panel">
            <div className="drawer-header">
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <span style={{ fontWeight: 650, fontSize: 14 }}>
                  {drawer === 'team'
                    ? t('teamTitle')
                    : drawer === 'instructions'
                      ? t('instTitle')
                      : t('usageTitle')}
                </span>
                <span className="badge mono">{t('drawerCloseHint')}</span>
              </div>
              <button className="icon-btn" onClick={() => setDrawer(null)}>
                <X size={16} />
              </button>
            </div>
            <div className="drawer-body">
              {drawer === 'team' && (
                <TeamRosterView
                  config={data.config}
                  doctor={data.doctor}
                  models={models}
                  loadingModels={loadingModels}
                  verifyingKey={verifyingKey}
                  onRefreshDoctor={handleRefreshDoctor}
                  onSaveConfig={handleSaveConfig}
                  onVerifyAgent={handleVerifyAgent}
                  t={t}
                />
              )}
              {drawer === 'instructions' && (
                <InstructionsView
                  tree={data.instructionsTree}
                  profiles={data.config.profiles}
                  onLoadFile={handleLoadInstruction}
                  onSaveFile={handleSaveInstruction}
                  onPreview={handlePreviewInstructions}
                  t={t}
                />
              )}
              {drawer === 'usage' && (
                <UsageQuotaView
                  usage={data.usageSummary}
                  quotas={data.quotas}
                  onRefreshQuotas={handleRefreshQuotas}
                  t={t}
                />
              )}
            </div>
          </div>
        </div>
      )}

      {toast && <div className="toast-float">{toast}</div>}
    </div>
  );
}
