import type {
  BootstrapResponse,
  ClarifyRunRequest,
  ContinueRunRequest,
  CreateRunRequest,
  DeliverRunRequest,
  DiscoveredModels,
  DrongoConfig,
  EditPromptRequest,
  InstructionFileResponse,
  InstructionScope,
  PreviewInstructionsResponse,
  RegisterProjectRequest,
  RoleKind,
  RunDetailSnapshot,
  SaveInstructionRequest,
  UiPreferences,
  VerifyAgentRequest,
  VerifyAgentResponse,
} from '@drongo/protocol';

let csrfToken = '';

export function setCsrfToken(token: string) {
  csrfToken = token;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(csrfToken ? { 'x-drongo-csrf': csrfToken } : {}),
  };
  const res = await fetch(path, {
    ...init,
    headers: {
      ...headers,
      ...(init?.headers as Record<string, string> | undefined),
    },
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(text || `HTTP ${res.status}`);
  }
  return (await res.json()) as T;
}

export const studioApi = {
  bootstrap: () => request<BootstrapResponse>('/api/bootstrap'),
  listFiles: (q = '') => request<string[]>('/api/files' + (q ? '?q=' + encodeURIComponent(q) : '')),
  savePreferences: (prefs: UiPreferences) =>
    request<UiPreferences>('/api/preferences', {
      method: 'PUT',
      body: JSON.stringify(prefs),
    }),
  getModels: (refresh = false) =>
    request<DiscoveredModels>(refresh ? '/api/models?refresh=1' : '/api/models'),
  registerProject: (body: RegisterProjectRequest) =>
    request<BootstrapResponse>('/api/projects', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  activateProject: (projectId: string) =>
    request<BootstrapResponse>(
      `/api/projects/${encodeURIComponent(projectId)}/activate`,
      { method: 'POST' }
    ),
  renameProject: (projectId: string, name: string) =>
    request<BootstrapResponse>(
      `/api/projects/${encodeURIComponent(projectId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify({ name }),
      }
    ),
  removeProject: (projectId: string) =>
    request<BootstrapResponse>(
      `/api/projects/${encodeURIComponent(projectId)}`,
      { method: 'DELETE' }
    ),
  refreshDoctor: () =>
    request<BootstrapResponse['doctor']>('/api/doctor/refresh', {
      method: 'POST',
    }),
  refreshQuotas: () =>
    request<BootstrapResponse['quotas']>('/api/quotas/refresh', {
      method: 'POST',
    }),
  saveConfig: (config: DrongoConfig) =>
    request<DrongoConfig>('/api/config', {
      method: 'PUT',
      body: JSON.stringify(config),
    }),
  verifyAgent: (profileId: string, body: VerifyAgentRequest) =>
    request<VerifyAgentResponse>(
      `/api/agents/${encodeURIComponent(profileId)}/verify`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      }
    ),
  createRun: (body: CreateRunRequest) =>
    request<RunDetailSnapshot>('/api/runs', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  getRun: (runId: string) =>
    request<RunDetailSnapshot>(`/api/runs/${encodeURIComponent(runId)}`),
  clarifyRun: (runId: string, body: ClarifyRunRequest) =>
    request<RunDetailSnapshot>(`/api/runs/${encodeURIComponent(runId)}/clarify`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  continueRun: (runId: string, body: ContinueRunRequest) =>
    request<RunDetailSnapshot>(`/api/runs/${encodeURIComponent(runId)}/messages`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  editLastPrompt: (runId: string, req: EditPromptRequest) =>
    request<RunDetailSnapshot>(`/api/runs/${encodeURIComponent(runId)}/edit-prompt`, {
      method: 'POST',
      body: JSON.stringify(req),
    }),
  approveRun: (runId: string) =>
    request<RunDetailSnapshot>(
      `/api/runs/${encodeURIComponent(runId)}/approve`,
      { method: 'POST' }
    ),
  cancelRun: (runId: string) =>
    request<RunDetailSnapshot>(
      `/api/runs/${encodeURIComponent(runId)}/cancel`,
      { method: 'POST' }
    ),
  deliverRun: (runId: string, body: DeliverRunRequest) =>
    request<RunDetailSnapshot>(
      `/api/runs/${encodeURIComponent(runId)}/deliver`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      }
    ),
  archiveRun: (runId: string, archived: boolean) =>
    request<RunDetailSnapshot>(
      `/api/runs/${encodeURIComponent(runId)}/archive`,
      {
        method: 'POST',
        body: JSON.stringify({ archived }),
      }
    ),
  getInstructionFile: (scope: InstructionScope, key?: string) => {
    const params = new URLSearchParams({ scope });
    if (key) params.set('key', key);
    return request<InstructionFileResponse>(
      `/api/instructions/file?${params.toString()}`
    );
  },
  saveInstructionFile: (body: SaveInstructionRequest) =>
    request<InstructionFileResponse>('/api/instructions/file', {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  previewInstructions: (profileId: string, role: RoleKind) => {
    const params = new URLSearchParams({ profileId, role });
    return request<PreviewInstructionsResponse>(
      `/api/instructions/preview?${params.toString()}`
    );
  },
};
