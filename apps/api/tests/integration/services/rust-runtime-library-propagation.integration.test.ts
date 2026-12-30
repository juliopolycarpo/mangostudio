/**
 * The Hub's propagation apply and undo, driven through the production
 * protocol path against the compiled Rust runtime.
 *
 * These cases used to run the TypeScript write engine inside the Hub process
 * (`writeEngine: 'in-process'`) against a temp home. Here every write, backup,
 * verification and rollback is done by a real `serve` binary rooted at a
 * scratch home, and every preview is the Hub's production scan of that home.
 * Failure cases use `tamperingApply`: the Hub's own batch goes to the real
 * runtime with one operation's expected hash rewritten, so the runtime writes
 * that destination, fails its verification, and has to put every earlier
 * destination back — the assertions check the disk it left behind.
 *
 * | Former in-process case (`library-propagation-apply.integration.test.ts`) | Replacement here | Fault seam |
 * | --- | --- | --- |
 * | creates, overwrites, and leaves an in-sync destination alone | same name | none |
 * | reports the hash it re-read from disk, not the one it intended to write | same name | none |
 * | backs up the exact bytes it replaced | same name | none |
 * | records the flow that wrote the set, and what each entry holds | same name | none |
 * | reports a pure-overwrite apply as propagation, not as the removal it looks like | same name | none |
 * | writes a propagation_applied row per resource that reached disk | same name | none |
 * | writes no row when every destination is already in sync | same name | none |
 * | restores every destination when a later write fails | restores every destination when a later operation fails | last operation's expected hash tampered |
 * | leaves no partially written skill directory behind | same name | last operation's expected hash tampered |
 * | treats a post-write hash mismatch as a failure and rolls back | same name | sole operation's expected hash tampered |
 * | propagation undo (three cases) | same names | none; the 404 is an unknown set id |
 * | file-backed: instruction, MDC adaptation, subagent TOML, edited bytes | same names | none |
 * | commands: same-format destination stays in sync | same name | none |
 * | honours a skipped destination | same name | none |
 * | takes four diverging locations to uniform | same name | none |
 * | across machines (four cases) | same names | none; two boxes, or two runtime processes on one home |
 */

import { afterEach, describe, expect, it } from 'bun:test';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

import type {
  LibraryLocationId,
  LibraryResource,
  PropagationApply,
  PropagationDecision,
  PropagationPreview,
  PropagationPreviewEntry,
  PropagationPreviewRequest,
} from '@mangostudio/shared/library';

import { getDb } from '../../../src/db/database';
import { listDivergenceAcks } from '../../../src/modules/library/application/conflict-resolution';
import { environmentLibraryService } from '../../../src/modules/library/application/environment-library-service';
import {
  applyLibraryPropagation,
  type PropagationApplyDeps,
  undoLibraryPropagation,
} from '../../../src/modules/library/application/propagation-apply';
import { previewLibraryPropagation } from '../../../src/modules/library/application/propagation-preview';
import { previewLibraryRemoval } from '../../../src/modules/library/application/removal-preview';
import { readBackupManifest } from '../../support/library-backup-reader';
import {
  type LibraryBox,
  type LibraryFleet,
  openLibraryFleet,
  tamperingApply,
} from '../../support/rust-library-boxes';
import { resolveRustRuntimeBinary } from '../../support/rust-runtime-binary';

const binary = resolveRustRuntimeBinary();
const TIMEOUT_MS = 60_000;
const USER = {
  id: 'rust-library-propagation-user',
  name: 'Rust Library Propagation User',
  email: 'rust-library-propagation@mangostudio.test',
};
const BOX = 'rust-propagation-box';

const SKILL_LOCATIONS: readonly LibraryLocationId[] = [
  'mango-skills',
  'agents-skills',
  'claude-skills',
  'cursor-skills',
];
const INSTRUCTION_LOCATIONS: readonly LibraryLocationId[] = [
  'mango-instructions',
  'claude-instructions',
  'codex-instructions',
];
const INSTRUCTION_AND_RULE_LOCATIONS: readonly LibraryLocationId[] = [
  ...INSTRUCTION_LOCATIONS,
  'cursor-rules',
];
const ALL_LOCATIONS: readonly LibraryLocationId[] = [
  ...SKILL_LOCATIONS,
  ...INSTRUCTION_AND_RULE_LOCATIONS,
  'claude-agents',
  'codex-agents',
  'claude-commands',
  'codex-prompts',
];
const SKILL_DIRECTORIES: Record<string, readonly string[]> = {
  'mango-skills': ['.mango', 'skills'],
  'agents-skills': ['.agents', 'skills'],
  'claude-skills': ['.claude', 'skills'],
  'cursor-skills': ['.cursor', 'skills'],
};
const FILES: Record<string, readonly string[]> = {
  'mango-instructions': ['.mango', 'AGENTS.md'],
  'claude-instructions': ['.claude', 'CLAUDE.md'],
  'codex-instructions': ['.codex', 'AGENTS.md'],
  'cursor-rules': ['.cursor', 'rules', 'global.mdc'],
  'claude-agents': ['.claude', 'agents', 'reviewer.md'],
  'codex-agents': ['.codex', 'agents', 'reviewer.toml'],
  'claude-commands': ['.claude', 'commands', 'deploy.md'],
  'codex-prompts': ['.codex', 'prompts', 'deploy.md'],
};

let fleet: LibraryFleet | undefined;

afterEach(async () => {
  await fleet?.dispose();
  fleet = undefined;
});

/** One box registered as `BOX`, every library location enabled. */
async function openBox(): Promise<{ fleet: LibraryFleet; box: LibraryBox }> {
  fleet = await openLibraryFleet(binary, USER);
  const box = await fleet.addBox(BOX);
  fleet.enableHomeLocations(ALL_LOCATIONS);
  return { fleet, box };
}

function skillDir(box: LibraryBox, locationId: LibraryLocationId): string {
  return join(box.home, ...(SKILL_DIRECTORIES[locationId] ?? []), 'gh');
}

function writeSkill(box: LibraryBox, locationId: LibraryLocationId, body: string): void {
  mkdirSync(skillDir(box, locationId), { recursive: true });
  writeFileSync(
    join(skillDir(box, locationId), 'SKILL.md'),
    `---\nname: gh\ndescription: GitHub\n---\n${body}`
  );
}

/** The skill body, or `<absent>` so a missing copy reads as a value, not a throw. */
function skillBody(box: LibraryBox, locationId: LibraryLocationId): string {
  const path = join(skillDir(box, locationId), 'SKILL.md');
  return existsSync(path) ? (readFileSync(path, 'utf8').split('---\n')[2] ?? '') : '<absent>';
}

function makeDirectories(box: LibraryBox, ...locationIds: LibraryLocationId[]): void {
  for (const id of locationIds) {
    mkdirSync(join(box.home, ...(SKILL_DIRECTORIES[id] ?? [])), { recursive: true });
  }
}

function filePath(box: LibraryBox, locationId: LibraryLocationId): string {
  return join(box.home, ...(FILES[locationId] ?? []));
}

function writeAt(box: LibraryBox, locationId: LibraryLocationId, body: string): void {
  mkdirSync(dirname(filePath(box, locationId)), { recursive: true });
  writeFileSync(filePath(box, locationId), body);
}

/** Backup sets left in a box's store (a rolled-back apply must leave none). */
function storedSets(box: LibraryBox): string[] {
  return existsSync(box.backupRoot) ? readdirSync(box.backupRoot) : [];
}

function onlyEntry(taken: PropagationPreview): PropagationPreviewEntry {
  const entry = taken.entries[0];
  if (!entry) throw new Error('expected one preview entry | received none');
  return entry;
}

function winnerFrom(entry: PropagationPreviewEntry, locationId: LibraryLocationId): string {
  const group = entry.sourceGroups.find((candidate) =>
    candidate.placements.some((placed) => placed.locationId === locationId)
  );
  if (!group) throw new Error(`expected a source group holding ${locationId} | received none`);
  return group.contentHash;
}

function adoptAll(
  entry: PropagationPreviewEntry,
  winnerContentHash: string,
  options: {
    readonly skip?: readonly LibraryLocationId[];
    readonly only?: (environmentId: string, locationId: string) => boolean;
    readonly strategy?: 'mechanical';
  } = {}
): PropagationDecision {
  return {
    resourceKey: entry.resourceKey,
    resolution: 'adopt-group',
    winnerContentHash,
    destinations: entry.destinations.map((destination) => {
      const skipped =
        options.skip?.includes(destination.locationId) ||
        (options.only && !options.only(destination.environmentId, destination.locationId));
      return {
        environmentId: destination.environmentId,
        locationId: destination.locationId,
        action: skipped ? ('skip' as const) : ('apply' as const),
        ...(options.strategy && { strategy: options.strategy }),
      };
    }),
  };
}

interface Taken {
  readonly taken: PropagationPreview;
  readonly request: PropagationPreviewRequest;
  readonly entry: PropagationPreviewEntry;
}

async function previewOf(
  resourceKey: string,
  targetLocationIds: readonly LibraryLocationId[],
  environmentIds: readonly string[] = [BOX]
): Promise<Taken> {
  const request: PropagationPreviewRequest = {
    resourceKeys: [resourceKey],
    targetLocationIds: [...targetLocationIds],
    environmentIds: [...environmentIds],
  };
  const taken = await previewLibraryPropagation(USER.id, request);
  return { taken, request, entry: onlyEntry(taken) };
}

function previewSkill(environmentIds?: readonly string[]): Promise<Taken> {
  return previewOf('skill:gh', SKILL_LOCATIONS, environmentIds);
}

function apply(
  { taken, request }: Taken,
  decisions: PropagationDecision[],
  deps: Partial<PropagationApplyDeps> = {}
): Promise<PropagationApply> {
  return applyLibraryPropagation(
    USER.id,
    { previewToken: taken.previewToken, stateHash: taken.stateHash, request, decisions },
    deps
  );
}

function undo(backupId: string | undefined, environmentId = BOX) {
  return undoLibraryPropagation(backupId ?? '', { environmentId }, USER.id);
}

/** Fails verification of the last operation the runtime is sent. */
function failingLast(target: LibraryFleet): Partial<PropagationApplyDeps> {
  return {
    runtimeApply: tamperingApply(target, (operation, index, all) =>
      index === all.length - 1 ? { ...operation, expectedContentHash: 'tampered' } : operation
    ),
  };
}

describe('Rust runtime propagation — writing and verifying', () => {
  it.skipIf(!binary.available)(
    'creates, overwrites, and leaves an in-sync destination alone',
    async () => {
      const { box } = await openBox();
      writeSkill(box, 'mango-skills', 'winner\n');
      writeSkill(box, 'agents-skills', 'winner\n');
      writeSkill(box, 'claude-skills', 'stale\n');
      makeDirectories(box, 'cursor-skills');

      const taken = await previewSkill();
      const result = await apply(taken, [
        adoptAll(taken.entry, winnerFrom(taken.entry, 'mango-skills')),
      ]);

      expect({ partial: result.partial, failed: result.failed }).toEqual({
        partial: false,
        failed: [],
      });
      expect(result.applied.map((item) => `${item.locationId}:${item.operation}`).sort()).toEqual([
        'claude-skills:overwrite',
        'cursor-skills:create',
      ]);
      expect(result.skipped.map((item) => item.reason).sort()).toEqual([
        'already-in-sync',
        'already-in-sync',
      ]);
      expect(SKILL_LOCATIONS.map((id) => [id, skillBody(box, id)])).toEqual(
        SKILL_LOCATIONS.map((id) => [id, 'winner\n'])
      );
    },
    TIMEOUT_MS
  );

  it.skipIf(!binary.available)(
    'reports the hash it re-read from disk, not the one it intended to write',
    async () => {
      const { box } = await openBox();
      writeSkill(box, 'mango-skills', 'source\n');
      makeDirectories(box, 'claude-skills');

      const taken = await previewSkill();
      const winner = winnerFrom(taken.entry, 'mango-skills');
      const result = await apply(taken, [adoptAll(taken.entry, winner)]);

      expect(result.applied.length).toBeGreaterThan(0);
      expect(result.applied.map((item) => item.contentHash)).toEqual(
        result.applied.map(() => winner)
      );
    },
    TIMEOUT_MS
  );

  it.skipIf(!binary.available)(
    'backs up the exact bytes it replaced',
    async () => {
      const { box } = await openBox();
      writeSkill(box, 'mango-skills', 'new\n');
      writeSkill(box, 'claude-skills', 'original\n');

      const taken = await previewSkill();
      const result = await apply(taken, [
        adoptAll(taken.entry, winnerFrom(taken.entry, 'mango-skills')),
      ]);

      const backupPath = join(
        box.backupRoot,
        result.backupId ?? '<no backup id>',
        'claude-skills',
        'gh',
        'SKILL.md'
      );
      expect(readFileSync(backupPath, 'utf8')).toContain('original\n');
    },
    TIMEOUT_MS
  );

  it.skipIf(!binary.available)(
    'records the flow that wrote the set, and what each entry holds',
    async () => {
      const { box } = await openBox();
      writeSkill(box, 'mango-skills', 'winner\n');
      makeDirectories(box, 'claude-skills');

      const taken = await previewSkill();
      const result = await apply(taken, [
        adoptAll(taken.entry, winnerFrom(taken.entry, 'mango-skills')),
      ]);

      const manifest = await readBackupManifest(result.backupId ?? '', {
        backupRoot: box.backupRoot,
      });
      expect(manifest?.operation).toBe('propagation');
      expect(manifest?.entries.length).toBeGreaterThan(0);
      expect(manifest?.entries.map((backed) => backed.resourceKey)).toEqual(
        manifest?.entries.map(() => 'skill:gh')
      );
    },
    TIMEOUT_MS
  );

  it.skipIf(!binary.available)(
    'reports a pure-overwrite apply as propagation, not as the removal it looks like',
    async () => {
      const { box } = await openBox();
      writeSkill(box, 'mango-skills', 'winner\n');
      writeSkill(box, 'agents-skills', 'stale-a\n');
      writeSkill(box, 'claude-skills', 'stale-b\n');
      writeSkill(box, 'cursor-skills', 'stale-c\n');

      const taken = await previewSkill();
      const result = await apply(taken, [
        adoptAll(taken.entry, winnerFrom(taken.entry, 'mango-skills')),
      ]);

      const manifest = await readBackupManifest(result.backupId ?? '', {
        backupRoot: box.backupRoot,
      });
      expect(result.applied.map((item) => item.operation)).toEqual([
        'overwrite',
        'overwrite',
        'overwrite',
      ]);
      expect(manifest?.entries.length).toBeGreaterThan(0);
      expect(manifest?.entries.filter((backed) => backed.backupPath === undefined)).toEqual([]);
      expect(manifest?.operation).toBe('propagation');
    },
    TIMEOUT_MS
  );
});

describe('Rust runtime propagation — activity emission', () => {
  /** Fire-and-forget from `runApply`; one macrotask turn settles bun:sqlite. */
  const flushActivity = () => new Promise((resolve) => setTimeout(resolve, 0));

  const appliedRows = () =>
    getDb()
      .selectFrom('activity_events')
      .selectAll()
      .where('userId', '=', USER.id)
      .where('kind', '=', 'propagation_applied')
      .execute();

  it.skipIf(!binary.available)(
    'writes a propagation_applied row per resource that reached disk',
    async () => {
      const { box } = await openBox();
      writeSkill(box, 'mango-skills', 'winner\n');
      makeDirectories(box, 'claude-skills');

      const taken = await previewSkill();
      const result = await apply(taken, [
        adoptAll(taken.entry, winnerFrom(taken.entry, 'mango-skills')),
      ]);
      expect(result.applied.length).toBeGreaterThan(0);
      await flushActivity();

      const rows = await appliedRows();
      expect(rows).toHaveLength(1);
      const payload = JSON.parse(rows[0]?.payloadJson ?? '{}');
      expect(payload).toMatchObject({ resourceKind: 'skill', resourceName: 'gh' });
      expect(payload.targets.length).toBeGreaterThan(0);
    },
    TIMEOUT_MS
  );

  it.skipIf(!binary.available)(
    'writes no row when every destination is already in sync',
    async () => {
      const { box } = await openBox();
      for (const locationId of SKILL_LOCATIONS) writeSkill(box, locationId, 'winner\n');

      const taken = await previewSkill();
      const result = await apply(taken, [
        adoptAll(taken.entry, winnerFrom(taken.entry, 'mango-skills')),
      ]);
      expect(result.applied).toEqual([]);
      await flushActivity();

      expect(await appliedRows()).toEqual([]);
    },
    TIMEOUT_MS
  );
});

describe('Rust runtime propagation — all-or-nothing', () => {
  it.skipIf(!binary.available)(
    'restores every destination when a later operation fails',
    async () => {
      const { fleet: target, box } = await openBox();
      writeSkill(box, 'mango-skills', 'winner\n');
      writeSkill(box, 'agents-skills', 'first-original\n');
      writeSkill(box, 'claude-skills', 'second-original\n');
      makeDirectories(box, 'cursor-skills');

      const taken = await previewSkill();
      const result = await apply(
        taken,
        [adoptAll(taken.entry, winnerFrom(taken.entry, 'mango-skills'))],
        failingLast(target)
      );

      expect({ partial: result.partial, applied: result.applied }).toEqual({
        partial: false,
        applied: [],
      });
      expect(result.failed).toMatchObject([
        { locationId: 'cursor-skills', reason: 'verification-failed' },
      ]);
      // Both overwrites landed before the failing operation; the runtime put
      // them back, removed its own create, and kept no backup set.
      expect(SKILL_LOCATIONS.map((id) => [id, skillBody(box, id)])).toEqual([
        ['mango-skills', 'winner\n'],
        ['agents-skills', 'first-original\n'],
        ['claude-skills', 'second-original\n'],
        ['cursor-skills', '<absent>'],
      ]);
      expect({ backups: result.backups, storedSets: storedSets(box) }).toEqual({
        backups: [],
        storedSets: [],
      });
    },
    TIMEOUT_MS
  );

  it.skipIf(!binary.available)(
    'leaves no partially written skill directory behind',
    async () => {
      const { fleet: target, box } = await openBox();
      writeSkill(box, 'mango-skills', 'winner\n');
      makeDirectories(box, 'claude-skills', 'cursor-skills');

      const taken = await previewSkill();
      const result = await apply(
        taken,
        [adoptAll(taken.entry, winnerFrom(taken.entry, 'mango-skills'))],
        failingLast(target)
      );

      expect(result.partial).toBe(false);
      // The claude create succeeded and was compensated by removal.
      expect({
        claudeSkill: existsSync(skillDir(box, 'claude-skills')),
        cursorSkill: existsSync(skillDir(box, 'cursor-skills')),
        claudeRootEntries: readdirSync(join(box.home, '.claude', 'skills')),
      }).toEqual({ claudeSkill: false, cursorSkill: false, claudeRootEntries: [] });
    },
    TIMEOUT_MS
  );

  it.skipIf(!binary.available)(
    'treats a post-write hash mismatch as a failure and rolls back',
    async () => {
      const { fleet: target, box } = await openBox();
      writeSkill(box, 'mango-skills', 'winner\n');
      writeSkill(box, 'claude-skills', 'original\n');
      writeSkill(box, 'agents-skills', 'winner\n');
      writeSkill(box, 'cursor-skills', 'winner\n');

      const taken = await previewSkill();
      const result = await apply(
        taken,
        [adoptAll(taken.entry, winnerFrom(taken.entry, 'mango-skills'))],
        failingLast(target)
      );

      expect(result.applied).toEqual([]);
      expect(result.failed).toMatchObject([
        { locationId: 'claude-skills', reason: 'verification-failed' },
      ]);
      expect(result.partial).toBe(false);
      expect(skillBody(box, 'claude-skills')).toBe('original\n');
    },
    TIMEOUT_MS
  );
});

describe('Rust runtime propagation — undo', () => {
  it.skipIf(!binary.available)(
    'restores overwritten content and removes what the apply created',
    async () => {
      const { box } = await openBox();
      writeSkill(box, 'mango-skills', 'winner\n');
      writeSkill(box, 'claude-skills', 'original\n');
      makeDirectories(box, 'cursor-skills');

      const taken = await previewSkill();
      const applied = await apply(taken, [
        adoptAll(taken.entry, winnerFrom(taken.entry, 'mango-skills')),
      ]);
      expect(applied.backupId).toBeDefined();

      const undone = await undo(applied.backupId);

      expect(undone.restored.map((item) => item.locationId)).toEqual(['claude-skills']);
      expect(undone.removed.map((item) => item.locationId).sort()).toEqual([
        'agents-skills',
        'cursor-skills',
      ]);
      expect([skillBody(box, 'claude-skills'), skillBody(box, 'cursor-skills')]).toEqual([
        'original\n',
        '<absent>',
      ]);
    },
    TIMEOUT_MS
  );

  it.skipIf(!binary.available)(
    'leaves a destination alone when it changed after the apply',
    async () => {
      const { box } = await openBox();
      writeSkill(box, 'mango-skills', 'winner\n');
      writeSkill(box, 'claude-skills', 'original\n');

      const taken = await previewSkill();
      const applied = await apply(taken, [
        adoptAll(taken.entry, winnerFrom(taken.entry, 'mango-skills'), {
          skip: ['agents-skills', 'cursor-skills'],
        }),
      ]);

      writeSkill(box, 'claude-skills', 'edited after the apply\n');
      const undone = await undo(applied.backupId);

      expect(undone.restored).toEqual([]);
      expect(undone.skipped).toMatchObject([{ reason: 'changed-since-apply' }]);
      expect(skillBody(box, 'claude-skills')).toBe('edited after the apply\n');
    },
    TIMEOUT_MS
  );

  it.skipIf(!binary.available)(
    'reports a backup that retention has already discarded',
    async () => {
      await openBox();
      await expect(undo('2020-01-01T00-00-00.000Z-deadbeef')).rejects.toMatchObject({
        status: 404,
      });
    },
    TIMEOUT_MS
  );
});

describe('Rust runtime propagation — file-backed resources', () => {
  it.skipIf(!binary.available)(
    'propagates a single-file instruction to its peers',
    async () => {
      const { box } = await openBox();
      writeAt(box, 'claude-instructions', '# House rules\n');
      mkdirSync(join(box.home, '.mango'), { recursive: true });
      mkdirSync(join(box.home, '.codex'), { recursive: true });

      const taken = await previewOf('instruction:global', INSTRUCTION_LOCATIONS);
      const result = await apply(taken, [
        adoptAll(taken.entry, winnerFrom(taken.entry, 'claude-instructions')),
      ]);

      expect(result.failed).toEqual([]);
      expect([
        readFileSync(filePath(box, 'mango-instructions'), 'utf8'),
        readFileSync(filePath(box, 'codex-instructions'), 'utf8'),
      ]).toEqual(['# House rules\n', '# House rules\n']);
    },
    TIMEOUT_MS
  );

  it.skipIf(!binary.available)(
    'mechanically adapts plain instructions to MDC before the atomic write',
    async () => {
      const { box } = await openBox();
      writeAt(box, 'claude-instructions', '﻿# House rules\r\n\r\nKeep changes focused.\r\n');
      mkdirSync(join(box.home, '.cursor', 'rules'), { recursive: true });

      const taken = await previewOf('instruction:global', ['cursor-rules']);
      const decision = adoptAll(taken.entry, winnerFrom(taken.entry, 'claude-instructions'), {
        strategy: 'mechanical',
      });
      // `cursor-rules`, the only MDC location, resolves on Linux alone: both
      // registries (`cursorLinuxOnlyPath`, `cursor_linux_only_path`) give it
      // no path elsewhere, because Cursor documents no home rules path there.
      // Off Linux the destination must be offered as blocked and refused.
      if (process.platform !== 'linux') {
        expect(taken.entry.destinations.map((d) => [d.locationId, d.blockedReason])).toEqual([
          ['cursor-rules', 'unsupported-location'],
        ]);
        await expect(apply(taken, [decision])).rejects.toMatchObject({ status: 422 });
        expect({ cursorRule: existsSync(filePath(box, 'cursor-rules')) }).toEqual({
          cursorRule: false,
        });
        return;
      }
      const result = await apply(taken, [decision]);

      expect(result.failed).toEqual([]);
      expect(readFileSync(filePath(box, 'cursor-rules'), 'utf8')).toBe(
        '---\ndescription: "House rules"\nalwaysApply: true\n---\n\n﻿# House rules\r\n\r\nKeep changes focused.\r\n'
      );
      expect(result.applied[0]?.adaptation).toMatchObject({
        strategy: 'mechanical',
        lossy: false,
        requiresReview: false,
        notes: [
          { code: 'metadata-added', field: 'description' },
          { code: 'metadata-added', field: 'alwaysApply' },
        ],
      });
    },
    TIMEOUT_MS
  );

  it.skipIf(!binary.available)(
    'normalizes a Claude subagent into Codex TOML through propagation',
    async () => {
      const { box } = await openBox();
      writeAt(
        box,
        'claude-agents',
        '---\nname: "reviewer"\ndescription: "Reviews changes"\ntools:\n  - "Read"\n---\n\nReview carefully.\n'
      );
      mkdirSync(join(box.home, '.codex', 'agents'), { recursive: true });

      const taken = await previewOf('subagent:reviewer', ['codex-agents']);
      const result = await apply(taken, [
        adoptAll(taken.entry, winnerFrom(taken.entry, 'claude-agents'), {
          strategy: 'mechanical',
        }),
      ]);

      expect(result.failed).toEqual([]);
      expect(readFileSync(filePath(box, 'codex-agents'), 'utf8')).toBe(
        'name = "reviewer"\ndescription = "Reviews changes"\ndeveloper_instructions = "Review carefully.\\n"\n'
      );
      expect(result.applied[0]?.adaptation).toMatchObject({
        strategy: 'mechanical',
        lossy: true,
        notes: [{ code: 'field-dropped', field: 'tools' }],
      });
    },
    TIMEOUT_MS
  );

  it.skipIf(!binary.available)(
    'adopts edited bytes that exist in no location yet',
    async () => {
      const { box } = await openBox();
      writeAt(box, 'claude-instructions', '# Original\n');
      writeAt(box, 'codex-instructions', '# Different\n');
      mkdirSync(join(box.home, '.mango'), { recursive: true });

      const taken = await previewOf('instruction:global', INSTRUCTION_LOCATIONS);
      const result = await apply(taken, [
        {
          resourceKey: taken.entry.resourceKey,
          resolution: 'edit-then-adopt',
          editedContent: '# Merged by hand\n',
          destinations: taken.entry.destinations.map((destination) => ({
            environmentId: destination.environmentId,
            locationId: destination.locationId,
            action: 'apply' as const,
          })),
        },
      ]);

      expect(result.failed).toEqual([]);
      expect(
        INSTRUCTION_LOCATIONS.map((id) => [id, readFileSync(filePath(box, id), 'utf8')])
      ).toEqual(INSTRUCTION_LOCATIONS.map((id) => [id, '# Merged by hand\n']));
      expect(new Set(result.applied.map((item) => item.contentHash)).size).toBe(1);
    },
    TIMEOUT_MS
  );

  it.skipIf(!binary.available)(
    'offers a same-format command destination with no adapter conversion, then stays in sync after apply',
    async () => {
      const { box } = await openBox();
      writeAt(box, 'claude-commands', '---\ndescription: Deploy the app\n---\nDeploy steps.\n');
      mkdirSync(join(box.home, '.codex', 'prompts'), { recursive: true });

      const taken = await previewOf('command:deploy', ['codex-prompts']);
      const winner = winnerFrom(taken.entry, 'claude-commands');
      const destination = taken.entry.destinations.find((d) => d.locationId === 'codex-prompts');
      const outcome = destination?.outcomes.find(
        (candidate) => candidate.winnerContentHash === winner
      );
      expect({
        blockedReason: destination?.blockedReason,
        toFormat: destination?.toFormat,
        operation: outcome?.operation,
        adaptation: outcome?.adaptation,
      }).toEqual({
        blockedReason: undefined,
        toFormat: 'markdown-frontmatter',
        operation: 'create',
        adaptation: undefined,
      });

      const result = await apply(taken, [adoptAll(taken.entry, winner)]);

      expect(result.failed).toEqual([]);
      expect(readFileSync(filePath(box, 'codex-prompts'), 'utf8')).toBe(
        readFileSync(filePath(box, 'claude-commands'), 'utf8')
      );
      expect(result.applied[0]).toMatchObject({
        locationId: 'codex-prompts',
        operation: 'create',
        contentHash: winner,
      });
      const rescan = await previewOf('command:deploy', ['codex-prompts']);
      expect(rescan.entry.divergence).toBe('uniform');
    },
    TIMEOUT_MS
  );
});

describe('Rust runtime propagation — decisions and end to end', () => {
  it.skipIf(!binary.available)(
    'honours a skipped destination',
    async () => {
      const { box } = await openBox();
      writeSkill(box, 'mango-skills', 'winner\n');
      makeDirectories(box, 'claude-skills', 'cursor-skills');

      const taken = await previewSkill();
      const result = await apply(taken, [
        adoptAll(taken.entry, winnerFrom(taken.entry, 'mango-skills'), {
          skip: ['cursor-skills'],
        }),
      ]);

      expect(result.skipped).toContainEqual({
        resourceKey: 'skill:gh',
        environmentId: BOX,
        locationId: 'cursor-skills',
        reason: 'user-skipped',
      });
      expect([skillBody(box, 'cursor-skills'), skillBody(box, 'claude-skills')]).toEqual([
        '<absent>',
        'winner\n',
      ]);
    },
    TIMEOUT_MS
  );

  it.skipIf(!binary.available)(
    'takes four diverging locations to uniform through preview, decide, apply',
    async () => {
      const { box } = await openBox();
      writeSkill(box, 'mango-skills', 'a\n');
      writeSkill(box, 'agents-skills', 'b\n');
      writeSkill(box, 'claude-skills', 'c\n');
      makeDirectories(box, 'cursor-skills');

      const before = await previewSkill();
      expect(before.entry.divergence).toBe('divergent');
      const applied = await apply(before, [
        adoptAll(before.entry, winnerFrom(before.entry, 'agents-skills')),
      ]);
      expect(applied.failed).toEqual([]);

      const after = await previewSkill();
      expect({
        divergence: after.entry.divergence,
        groups: after.entry.sourceGroups.map((group) => group.instanceCount),
      }).toEqual({ divergence: 'uniform', groups: [4] });
      expect(await listDivergenceAcks(USER.id)).toEqual([]);
    },
    TIMEOUT_MS
  );
});

/*
  Two machines, two homes, one Hub — each a real `serve` binary. A write
  landing in the wrong home, a backup on the wrong disk, or a second write to
  the same physical home clobbering the first is only visible through the
  Hub's per-machine dispatch, which is what runs here.
*/
describe('Rust runtime propagation — across machines', () => {
  const REMOTE = 'rust-propagation-remote';
  const TWIN = 'rust-propagation-twin';

  it.skipIf(!binary.available)(
    'copies a skill from one machine into another, leaving the source untouched',
    async () => {
      const { fleet: target, box } = await openBox();
      const remote = await target.addBox(REMOTE);
      writeSkill(box, 'mango-skills', 'winner\n');
      makeDirectories(remote, 'claude-skills');

      const taken = await previewSkill([BOX, REMOTE]);
      const destination = taken.entry.destinations.find(
        (d) => d.environmentId === REMOTE && d.locationId === 'claude-skills'
      );
      expect(destination?.blockedReason).toBeUndefined();
      const result = await apply(taken, [
        adoptAll(taken.entry, winnerFrom(taken.entry, 'mango-skills'), {
          only: (environmentId, locationId) =>
            environmentId === REMOTE && locationId === 'claude-skills',
        }),
      ]);

      expect(result.failed).toEqual([]);
      expect(result.applied.map((row) => `${row.environmentId}:${row.locationId}`)).toEqual([
        `${REMOTE}:claude-skills`,
      ]);
      expect(skillBody(remote, 'claude-skills')).toBe('winner\n');
      expect({ sourceMachineClaude: existsSync(skillDir(box, 'claude-skills')) }).toEqual({
        sourceMachineClaude: false,
      });
    },
    TIMEOUT_MS
  );

  it.skipIf(!binary.available || process.platform === 'win32')(
    'keeps the scripts of a skill executable on the other machine, and nothing else',
    async () => {
      const { fleet: target, box } = await openBox();
      const remote = await target.addBox(REMOTE);
      writeSkill(box, 'mango-skills', 'winner\n');
      writeFileSync(join(skillDir(box, 'mango-skills'), 'run.sh'), '#!/bin/sh\necho ran\n', {
        mode: 0o755,
      });
      makeDirectories(remote, 'claude-skills');

      const taken = await previewSkill([BOX, REMOTE]);
      const result = await apply(taken, [
        adoptAll(taken.entry, winnerFrom(taken.entry, 'mango-skills'), {
          only: (environmentId, locationId) =>
            environmentId === REMOTE && locationId === 'claude-skills',
        }),
      ]);

      expect(result.failed).toEqual([]);
      const copied = skillDir(remote, 'claude-skills');
      const executable = async (name: string) =>
        ((await Bun.file(join(copied, name)).stat()).mode & 0o100) !== 0;
      expect({
        'run.sh': await executable('run.sh'),
        'SKILL.md': await executable('SKILL.md'),
      }).toEqual({
        'run.sh': true,
        'SKILL.md': false,
      });
    },
    TIMEOUT_MS
  );

  it.skipIf(!binary.available)(
    'backs up on the machine it wrote to, not on the hub',
    async () => {
      const { fleet: target, box } = await openBox();
      const remote = await target.addBox(REMOTE);
      writeSkill(box, 'mango-skills', 'winner\n');
      writeSkill(remote, 'claude-skills', 'stale\n');

      const taken = await previewSkill([BOX, REMOTE]);
      const result = await apply(taken, [
        adoptAll(taken.entry, winnerFrom(taken.entry, 'mango-skills'), {
          only: (environmentId, locationId) =>
            environmentId === REMOTE && locationId === 'claude-skills',
        }),
      ]);

      expect(result.backups).toEqual([{ environmentId: REMOTE, backupId: expect.any(String) }]);
      expect({ remoteSets: storedSets(remote).length, sourceSets: storedSets(box) }).toEqual({
        remoteSets: 1,
        sourceSets: [],
      });
    },
    TIMEOUT_MS
  );

  it.skipIf(!binary.available)(
    'converges when two environments turn out to be the same machine',
    async () => {
      const { fleet: target, box } = await openBox();
      await target.addBox(TWIN, { sameHomeAs: box });
      writeSkill(box, 'mango-skills', 'winner\n');
      writeSkill(box, 'claude-skills', 'stale\n');

      const taken = await previewSkill([BOX, TWIN]);
      const result = await apply(taken, [
        adoptAll(taken.entry, winnerFrom(taken.entry, 'mango-skills'), {
          only: (_environmentId, locationId) => locationId === 'claude-skills',
        }),
      ]);

      // The second batch finds the first one's content, hash-verifies, and
      // succeeds rather than failing verification or corrupting the file.
      expect(result.failed).toEqual([]);
      expect(result.applied).toHaveLength(2);
      expect(skillBody(box, 'claude-skills')).toBe('winner\n');
      expect(result.backups).toHaveLength(2);
    },
    TIMEOUT_MS
  );

  it.skipIf(!binary.available)(
    'produces one backup set per machine when a write spans both',
    async () => {
      const { fleet: target, box } = await openBox();
      const remote = await target.addBox(REMOTE);
      writeSkill(box, 'mango-skills', 'winner\n');
      writeSkill(box, 'claude-skills', 'stale-local\n');
      writeSkill(remote, 'claude-skills', 'stale-remote\n');

      const taken = await previewSkill([BOX, REMOTE]);
      const result = await apply(taken, [
        adoptAll(taken.entry, winnerFrom(taken.entry, 'mango-skills'), {
          only: (_environmentId, locationId) => locationId === 'claude-skills',
        }),
      ]);

      expect(result.failed).toEqual([]);
      expect(result.backups.map((handle) => handle.environmentId).sort()).toEqual([BOX, REMOTE]);
      expect(result.backupId).toBeUndefined();
    },
    TIMEOUT_MS
  );
});

describe('Rust runtime propagation — copies that are one file', () => {
  // Creating a symlink needs a privilege on Windows; the Rust suite covers junctions.
  const canLink = binary.available && process.platform !== 'win32';
  const linkAt = (target: string, path: string) => {
    mkdirSync(dirname(path), { recursive: true });
    symlinkSync(target, path);
  };
  /** What the wizard is told: each destination, why it is blocked, what else it changes. */
  const reach = (entry: PropagationPreviewEntry) =>
    Object.fromEntries(
      entry.destinations.map(({ locationId, blockedReason, alsoChanges }) => [
        locationId,
        blockedReason ?? alsoChanges?.map((copy) => copy.locationId) ?? [],
      ])
    );

  it.skipIf(!canLink)(
    'updates a skill that another location links to, and says so before and after',
    async () => {
      const { box } = await openBox();
      writeSkill(box, 'mango-skills', 'new\n');
      writeSkill(box, 'agents-skills', 'old\n');
      linkAt('../../.agents/skills/gh', skillDir(box, 'claude-skills'));
      const locations: LibraryLocationId[] = ['mango-skills', 'agents-skills', 'claude-skills'];
      const taken = await previewOf('skill:gh', locations);

      expect(reach(taken.entry)).toEqual({
        'mango-skills': [],
        'agents-skills': ['claude-skills'],
        'claude-skills': 'invalid-destination',
      });
      const result = await apply(taken, [
        adoptAll(taken.entry, winnerFrom(taken.entry, 'mango-skills'), {
          skip: ['claude-skills'],
        }),
      ]);

      expect(result.failed).toEqual([]);
      expect(skillBody(box, 'claude-skills')).toBe('new\n');
      expect(result.applied.map((row) => row.alsoChanges?.map((copy) => copy.locationId))).toEqual([
        ['claude-skills'],
      ]);
      expect(result.skipped.map((row) => row.locationId)).toEqual(['mango-skills']);

      expect((await undo(result.backupId)).skipped).toEqual([]);
      expect(skillBody(box, 'claude-skills')).toBe('old\n');
      expect(lstatSync(skillDir(box, 'claude-skills')).isSymbolicLink()).toBe(true);
    },
    TIMEOUT_MS
  );

  it.skipIf(!canLink)(
    'names a switched-off location that reads the written file',
    async () => {
      const { fleet: target, box } = await openBox();
      const locations: LibraryLocationId[] = ['mango-instructions', 'claude-instructions'];
      target.enableHomeLocations(locations);
      writeAt(box, 'mango-instructions', 'new\n');
      writeAt(box, 'claude-instructions', 'old\n');
      linkAt('../.claude/CLAUDE.md', filePath(box, 'codex-instructions'));
      const taken = await previewOf('instruction:global', locations);

      const claude = taken.entry.destinations.find((row) => row.locationId === locations[1]);
      expect(claude?.alsoChanges).toEqual([
        {
          resourceKey: 'instruction:global',
          locationId: 'codex-instructions',
          path: filePath(box, 'codex-instructions'),
        },
      ]);
    },
    TIMEOUT_MS
  );

  it.skipIf(!canLink)(
    'writes both when both are chosen, keeps the link, and undoes both',
    async () => {
      const { box } = await openBox();
      writeAt(box, 'mango-instructions', 'new\n');
      writeAt(box, 'claude-instructions', 'old\n');
      const codex = filePath(box, 'codex-instructions');
      linkAt('../.claude/CLAUDE.md', codex);
      const taken = await previewOf('instruction:global', INSTRUCTION_LOCATIONS);

      const result = await apply(taken, [
        adoptAll(taken.entry, winnerFrom(taken.entry, 'mango-instructions')),
      ]);

      expect(result.applied.map((row) => [row.locationId, row.alsoChanges])).toEqual([
        ['claude-instructions', undefined],
        ['codex-instructions', undefined],
      ]);
      expect(readFileSync(codex, 'utf8')).toBe('new\n');
      expect((await undo(result.backupId)).skipped).toEqual([]);
      expect(readFileSync(codex, 'utf8')).toBe('old\n');
      expect(lstatSync(codex).isSymbolicLink()).toBe(true);
    },
    TIMEOUT_MS
  );

  it.skipIf(!canLink)(
    'names a linked folder that a new skill also appears in',
    async () => {
      const { box } = await openBox();
      writeSkill(box, 'mango-skills', 'new\n');
      makeDirectories(box, 'agents-skills');
      linkAt('../.agents/skills', dirname(skillDir(box, 'claude-skills')));
      const { entry } = await previewOf('skill:gh', ['agents-skills', 'claude-skills']);

      expect(reach(entry)).toEqual({
        'agents-skills': ['claude-skills'],
        'claude-skills': ['agents-skills'],
      });
    },
    TIMEOUT_MS
  );

  it.skipIf(!canLink)(
    'refuses two versions for two commands that are one file',
    async () => {
      const { box } = await openBox();
      const commands = (home: string) => join(box.home, home, 'commands');
      for (const home of ['.mango', '.claude']) mkdirSync(commands(home), { recursive: true });
      writeFileSync(join(commands('.mango'), 'deploy.md'), 'X\n');
      writeFileSync(join(commands('.mango'), 'deploy-old.md'), 'Y\n');
      const kept = join(commands('.claude'), 'deploy.md');
      writeFileSync(kept, 'old\n');
      linkAt('deploy.md', join(commands('.claude'), 'deploy-old.md'));
      const request: PropagationPreviewRequest = {
        resourceKeys: ['command:deploy', 'command:deploy-old'],
        targetLocationIds: ['mango-commands', 'claude-commands'],
        environmentIds: [BOX],
      };
      const taken = await previewLibraryPropagation(USER.id, request);
      const chosen = (from: LibraryLocationId) =>
        apply(
          { taken, request, entry: onlyEntry(taken) },
          taken.entries.map((entry) =>
            adoptAll(entry, winnerFrom(entry, from), { skip: ['mango-commands'] })
          )
        ).catch((error: unknown) => error);

      const refused = await chosen('mango-commands');
      expect(refused).toMatchObject({ status: 422 });
      expect(String(refused)).toContain('share files');
      expect(readFileSync(kept, 'utf8')).toBe('old\n');
      // Both already hold this version, so there is nothing to refuse.
      expect(await chosen('claude-commands')).toMatchObject({ failed: [] });
    },
    TIMEOUT_MS
  );

  it.skipIf(!canLink)(
    'undo of two copies takes back one and says where the other went',
    async () => {
      const { box } = await openBox();
      writeSkill(box, 'claude-skills', 'copied\n');
      const taken = await previewOf('skill:gh', ['agents-skills', 'claude-skills', 'mango-skills']);
      const result = await apply(taken, [
        adoptAll(taken.entry, winnerFrom(taken.entry, 'claude-skills')),
      ]);
      expect(result.applied.map((row) => row.locationId).sort()).toEqual([
        'agents-skills',
        'mango-skills',
      ]);
      const folder = dirname(skillDir(box, 'mango-skills'));
      const moved = join(dirname(folder), 'moved-skills');
      renameSync(folder, moved);
      linkAt('moved-skills', folder);

      const undone = await undo(result.backupId);

      expect(undone.removed.map((row) => row.locationId)).toEqual(['agents-skills']);
      expect(undone.skipped).toMatchObject([
        {
          locationId: 'mango-skills',
          reason: 'destination-moved',
          reasonPaths: [join(realpathSync(moved), 'gh')],
        },
      ]);
    },
    TIMEOUT_MS
  );

  it.skipIf(!canLink)(
    'undo keeps the only copy when the source folder became a link to it',
    async () => {
      const { box } = await openBox();
      writeSkill(box, 'claude-skills', 'the only copy\n');
      const taken = await previewOf('skill:gh', ['agents-skills', 'claude-skills']);
      const result = await apply(taken, [
        adoptAll(taken.entry, winnerFrom(taken.entry, 'claude-skills')),
      ]);
      const folder = dirname(skillDir(box, 'claude-skills'));
      renameSync(folder, `${folder}-old`);
      linkAt('../.agents/skills', folder);

      const undone = await undo(result.backupId);

      expect(skillBody(box, 'claude-skills')).toBe('the only copy\n');
      expect(undone.skipped).toMatchObject([
        { reason: 'shared-copy', reasonPaths: [skillDir(box, 'claude-skills')] },
      ]);
    },
    TIMEOUT_MS
  );
});

describe('Rust runtime propagation — converted copies', () => {
  const RULES = '# Repository rules\n\nAnswer briefly.\n';
  const DESTINATIONS = ['claude-instructions', 'codex-instructions', 'cursor-rules'] as const;

  async function propagateInstructions(box: LibraryBox): Promise<PropagationApply> {
    writeAt(box, 'mango-instructions', RULES);
    const taken = await previewOf('instruction:global', INSTRUCTION_AND_RULE_LOCATIONS);
    const winner = winnerFrom(taken.entry, 'mango-instructions');
    return apply(taken, [
      {
        ...adoptAll(taken.entry, winner),
        destinations: taken.entry.destinations.map(({ environmentId, locationId, toFormat }) => ({
          environmentId,
          locationId,
          action: 'apply' as const,
          ...(toFormat === 'mdc' && { strategy: 'mechanical' as const }),
        })),
      },
    ]);
  }

  /** The resource as the matrix gets it. */
  async function scanned(): Promise<LibraryResource | undefined> {
    const { resources } = await environmentLibraryService.discover(
      getDb(),
      { userId: USER.id, environmentId: BOX },
      { force: true, kinds: ['instruction'] }
    );
    return resources.find(({ key }) => key === 'instruction:global');
  }

  it.skipIf(!binary.available || process.platform !== 'linux')(
    'reports a Cursor rule written from the source as in sync, then writes nothing',
    async () => {
      const { box } = await openBox();
      const first = await propagateInstructions(box);
      expect(first.applied.map((item) => item.locationId).sort()).toEqual([...DESTINATIONS].sort());

      const resource = await scanned();
      expect(resource?.divergence).toBe('uniform');
      expect(resource?.contentGroups).toHaveLength(1);
      // The version is still named by the hash of a file that is the text.
      expect(resource?.contentGroups[0]?.comparableHash).toBeUndefined();

      const again = await previewOf('instruction:global', INSTRUCTION_AND_RULE_LOCATIONS);
      expect(again.entry.requiresWinnerSelection).toBe(false);
      expect(again.entry.sourceGroups.map((group) => group.formats)).toEqual([['markdown-plain']]);
      expect(
        again.entry.destinations.flatMap(({ outcomes }) => outcomes.map((o) => o.operation))
      ).toEqual(INSTRUCTION_AND_RULE_LOCATIONS.map(() => 'noop'));

      const removal = await previewLibraryRemoval(USER.id, {
        resourceKeys: ['instruction:global'],
        locationIds: [...INSTRUCTION_AND_RULE_LOCATIONS],
        environmentIds: [BOX],
      });
      expect(removal.entries[0]?.divergence).toBe('uniform');
      expect(removal.entries[0]?.instancePlacements).toHaveLength(4);
      const rule = removal.entries[0]?.locations.find((l) => l.locationId === 'cursor-rules');
      const source = removal.entries[0]?.locations.find(
        (l) => l.locationId === 'mango-instructions'
      );
      // The file hash stays the expected-hash of the removal; the text's is apart.
      expect(rule?.contentHash).not.toBe(source?.contentHash);
      expect(rule?.comparableHash).toBe(source?.contentHash ?? '<no source hash>');

      await undo(first.backupId);
      expect(DESTINATIONS.filter((id) => existsSync(filePath(box, id)))).toEqual([]);
    },
    TIMEOUT_MS
  );

  it.skipIf(!binary.available || process.platform !== 'linux').each([
    ['text', (rule: string) => rule.replace('Answer briefly.', 'Answer at length.')],
    ['header', (rule: string) => rule.replace('alwaysApply: true', 'alwaysApply: false')],
    ['description', (rule: string) => rule.replace('"Repository rules"', '"Mine"')],
  ])(
    'keeps a rule with a changed %s apart, and converts it by its own format',
    async (_part, edit) => {
      const { box } = await openBox();
      await propagateInstructions(box);
      writeAt(box, 'cursor-rules', edit(readFileSync(filePath(box, 'cursor-rules'), 'utf8')));

      expect((await scanned())?.divergence).toBe('divergent');
      const taken = await previewOf('instruction:global', INSTRUCTION_AND_RULE_LOCATIONS);
      expect(taken.entry.requiresWinnerSelection).toBe(true);
      expect(taken.entry.sourceGroups.map((group) => group.instanceCount)).toEqual([3, 1]);
    },
    TIMEOUT_MS
  );

  it.skipIf(!binary.available || process.platform !== 'linux')(
    'converts a rule that is the only copy of its text back to plain markdown',
    async () => {
      const { box } = await openBox();
      await propagateInstructions(box);
      // Another machine's state: the rule survives, the plain copies moved on.
      for (const id of ['mango-instructions', 'claude-instructions'] as const) {
        writeAt(box, id, '# Other\n');
      }
      writeAt(box, 'codex-instructions', '# Other\n');

      const kept = await previewOf('instruction:global', INSTRUCTION_AND_RULE_LOCATIONS);
      await apply(kept, [
        { resourceKey: 'instruction:global', resolution: 'keep-per-location', destinations: [] },
      ]);
      const [record] = await listDivergenceAcks(USER.id);
      // Recorded by text, so the plain source of the rule stays accepted.
      expect(record?.contentHashes).toContain(
        kept.entry.sourceGroups.find((group) => group.comparableHash)?.comparableHash ?? '<none>'
      );

      const taken = await previewOf('instruction:global', INSTRUCTION_AND_RULE_LOCATIONS);
      const winner = winnerFrom(taken.entry, 'cursor-rules');
      const result = await apply(taken, [
        adoptAll(taken.entry, winner, { skip: ['cursor-rules'], strategy: 'mechanical' }),
      ]);

      expect(result.failed).toEqual([]);
      expect(readFileSync(filePath(box, 'claude-instructions'), 'utf8')).toBe(RULES);
      expect((await scanned())?.divergence).toBe('uniform');
    },
    TIMEOUT_MS
  );
});
