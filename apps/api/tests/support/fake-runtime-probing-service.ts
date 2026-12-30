import type {
  AgentCliStatus,
  RuntimeId,
  RuntimeStatus,
  VersionManagerId,
  VersionManagerStatus,
} from '@mangostudio/shared/environments';
import type { LibraryLocationStatus, LibraryTargetId } from '@mangostudio/shared/library';

import type {
  EnvironmentProbingService,
  ProbeOptions,
  ProbeScope,
} from '../../src/modules/environments/application/probing-service';

/** Answers `getRuntimeStatus` with a configurable installation list; every other member throws. */
export class FakeRuntimeProbingService implements EnvironmentProbingService {
  constructor(
    private readonly installedPaths: Partial<Record<RuntimeId, readonly string[]>>,
    private readonly beforeStatus?: () => Promise<void>
  ) {}

  async getRuntimeStatus(
    _scope: ProbeScope,
    id: RuntimeId,
    _options?: ProbeOptions
  ): Promise<RuntimeStatus | null> {
    await this.beforeStatus?.();
    const paths = this.installedPaths[id];
    if (!paths) return null;
    return {
      id,
      health: 'ok',
      installations: paths.map((path) => ({
        path,
        rawPath: path,
        version: null,
        origin: 'path',
        effective: true,
      })),
      findings: [],
      installable: true,
      probedAtMs: 1_700_000_000_000,
    };
  }

  listRuntimeStatuses(): Promise<RuntimeStatus[]> {
    throw new Error('not implemented');
  }
  listVersionManagerStatuses(): Promise<VersionManagerStatus[]> {
    throw new Error('not implemented');
  }
  getVersionManagerStatus(
    _scope: ProbeScope,
    _id: VersionManagerId
  ): Promise<VersionManagerStatus | null> {
    throw new Error('not implemented');
  }
  listAgentCliStatuses(): Promise<AgentCliStatus[]> {
    throw new Error('not implemented');
  }
  getAgentCliStatus(
    _scope: ProbeScope,
    _targetId: LibraryTargetId
  ): Promise<AgentCliStatus | null> {
    throw new Error('not implemented');
  }
  listLocationStatuses(): Promise<LibraryLocationStatus[]> {
    throw new Error('not implemented');
  }
  resetCache(): void {
    // No cache in this fake; nothing to drop.
  }
  resetLocationCache(): void {
    // No cache in this fake; nothing to drop.
  }
}
