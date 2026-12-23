import { describe, expect, it } from 'bun:test';

import { NODE_RELEASE_SCHEDULE } from '@mangostudio/shared/environments/detection';

import {
  latestVersionsFromIndex,
  NODE_RELEASE_SCHEDULE_OUTPUTS,
  renderNodeReleaseSchedule,
  renderRustNodeReleaseSchedule,
  scheduleLinesFromUpstream,
} from '../update-node-release-schedule';
import { readText } from './support/read-text';

describe('update-node-release-schedule', () => {
  it('combines lifecycle dates with the latest patch for each release line', () => {
    const latestByMajor = latestVersionsFromIndex([
      { version: 'v24.17.0' },
      { version: 'v24.18.0' },
      { version: 'v25.9.0' },
    ]);
    const lines = scheduleLinesFromUpstream(
      {
        v24: {
          start: '2025-05-06',
          lts: '2025-10-28',
          maintenance: '2026-10-20',
          end: '2028-04-30',
          codename: 'Krypton',
        },
        v25: {
          start: '2025-10-15',
          maintenance: '2026-04-01',
          end: '2026-06-01',
        },
      },
      latestByMajor
    );

    expect(lines).toEqual([
      {
        major: 24,
        start: '2025-05-06',
        lts: '2025-10-28',
        maintenance: '2026-10-20',
        end: '2028-04-30',
        codename: 'krypton',
        latest: '24.18.0',
      },
      {
        major: 25,
        start: '2025-10-15',
        maintenance: '2026-04-01',
        end: '2026-06-01',
        latest: '25.9.0',
      },
    ]);
  });

  it('renders a typed generated module', () => {
    const source = renderNodeReleaseSchedule('2026-07-26', [
      {
        major: 24,
        start: '2025-05-06',
        lts: '2025-10-28',
        maintenance: '2026-10-20',
        end: '2028-04-30',
        codename: 'krypton',
        latest: '24.18.0',
      },
    ]);

    expect(source).toContain("generatedAt: '2026-07-26'");
    expect(source).toContain("codename: 'krypton'");
    expect(source).toContain('as const satisfies NodeReleaseSchedule');
  });

  // `maintenance` is optional on purpose: a newly announced line that upstream
  // has not dated yet must not abort the refresh, so it must not render either.
  it('omits an undated maintenance line rather than emitting undefined', () => {
    const source = renderNodeReleaseSchedule('2026-07-26', [
      { major: 26, start: '2026-04-21', end: '2029-04-30' },
    ]);

    expect(source).not.toContain('maintenance');
    expect(source).not.toContain('undefined');
  });

  it('renders the Rust table with None for a value upstream does not have', () => {
    const source = renderRustNodeReleaseSchedule('2026-07-26', [
      { major: 24, start: '2025-05-06', lts: '2025-10-28', end: '2028-04-30', latest: '24.18.0' },
    ]);

    expect(source).toContain('generated_at: "2026-07-26"');
    expect(source).toContain(`            lts: Some("2025-10-28"),
            maintenance: None,
            end: "2028-04-30",
            codename: None,
            latest: Some("24.18.0"),`);
  });

  // The refresh once wrote to a path the table had moved away from, and never
  // updated the Rust copy, which is the one the runtime reads.
  it('owns every committed copy of the schedule', () => {
    expect(NODE_RELEASE_SCHEDULE_OUTPUTS.map(({ path }) => path)).toContain(
      'crates/mangostudio-runtime-cold/src/probing/detection/node_release_schedule.rs'
    );
    const { generatedAt, lines } = NODE_RELEASE_SCHEDULE;
    for (const { path, render } of NODE_RELEASE_SCHEDULE_OUTPUTS) {
      expect(readText(path), `${path}: run bun run update:node-release-schedule`).toBe(
        render(generatedAt, lines)
      );
    }
  });

  it('rejects malformed upstream lifecycle dates', () => {
    expect(() =>
      scheduleLinesFromUpstream(
        {
          v24: {
            start: 'soon',
            maintenance: '2026-10-20',
            end: '2028-04-30',
          },
        },
        new Map()
      )
    ).toThrow('Node 24 has an invalid start date.');
  });
});
