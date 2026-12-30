import { describe, expect, it } from 'bun:test';

import {
  type GeneratedScheduleLine,
  latestVersionsFromIndex,
  NODE_RELEASE_SCHEDULE_PATH,
  renderNodeReleaseSchedule,
  scheduleLinesFromUpstream,
} from '../update-node-release-schedule';
import { readText } from './support/read-text';

/** Reads the values back out of the generated Rust table. */
function readRustSchedule(source: string) {
  const text = (block: string, field: string) =>
    new RegExp(`${field}: (?:Some\\()?"([^"]*)"`).exec(block)?.[1];
  const lines = source
    .split('NodeReleaseLine {')
    .slice(1)
    .map(
      (block) =>
        ({
          major: Number(/major: (\d+)/.exec(block)?.[1]),
          start: text(block, 'start'),
          lts: text(block, 'lts'),
          maintenance: text(block, 'maintenance'),
          end: text(block, 'end'),
          codename: text(block, 'codename'),
          latest: text(block, 'latest'),
        }) as GeneratedScheduleLine
    );
  return { generatedAt: text(source, 'generated_at') ?? '', lines };
}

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

  it('renders the Rust table with None for a value upstream does not have', () => {
    const source = renderNodeReleaseSchedule('2026-07-26', [
      { major: 24, start: '2025-05-06', lts: '2025-10-28', end: '2028-04-30', latest: '24.18.0' },
    ]);

    expect(source).toContain('generated_at: "2026-07-26"');
    expect(source).toContain(`            lts: Some("2025-10-28"),
            maintenance: None,
            end: "2028-04-30",
            codename: None,
            latest: Some("24.18.0"),`);
  });

  // The refresh once wrote to a path the table had moved away from.
  it('renders the committed table back byte for byte', () => {
    const committed = readText(NODE_RELEASE_SCHEDULE_PATH);
    const { generatedAt, lines } = readRustSchedule(committed);

    expect(lines.length).toBeGreaterThan(0);
    expect(
      renderNodeReleaseSchedule(generatedAt, lines),
      'run bun run update:node-release-schedule'
    ).toBe(committed);
  });

  it('rejects a release index it cannot take versions from', () => {
    expect(() => latestVersionsFromIndex({})).toThrow('Node release index must be an array.');
    expect(() => latestVersionsFromIndex([{ version: 'latest' }])).toThrow(
      'Node release index has no valid versions.'
    );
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
