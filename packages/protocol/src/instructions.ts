import type { RoleKind } from './agents.js';

export type InstructionScope =
  | 'global-default'
  | 'global-agent'
  | 'project-shared'
  | 'project-memory'
  | 'project-role'
  | 'project-agent'
  | 'native-project'
  | 'runtime-mandate';

export type InjectionMode =
  | 'native-cli'
  | 'append-file'
  | 'stdin'
  | 'system-prompt';

export interface InstructionLayer {
  id: string;
  scope: InstructionScope;
  label: string;
  path: string;
  exists: boolean;
  readOnly: boolean;
  sha256?: string;
  content: string;
  injectionMode: InjectionMode;
  warnings?: string[];
}

export interface PermissionSummary {
  allowedPaths: string[];
  forbiddenPaths: string[];
  canWrite: boolean;
  canRunCommands: boolean;
  localOnly: boolean;
}

export interface CompiledInstructionsManifest {
  profileId: string;
  role: RoleKind;
  compiledAt: string;
  combinedHash: string;
  layers: InstructionLayer[];
  effectivePrompt: string;
  conflicts: string[];
  permissionSummary: PermissionSummary;
}

export interface InstructionTreeNode {
  id: string;
  scope: InstructionScope;
  key?: string;
  label: string;
  path: string;
  exists: boolean;
  readOnly: boolean;
  byteLength: number;
}
