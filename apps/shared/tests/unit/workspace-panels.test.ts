import { describe, expect, it } from 'bun:test';

import Value from 'typebox/value';

import {
  WORKSPACE_PANEL_IDS,
  WorkspacePanelIdSchema,
  WorkspacePanelSettingsSchema,
} from '../../src/workspaces';

describe('workspace panel ids', () => {
  it('rejects an id the contract does not declare', () => {
    expect(Value.Check(WorkspacePanelIdSchema, 'not-a-panel')).toBe(false);
  });

  it('allows a settings blob that lists every panel', () => {
    const settings = {
      visiblePanelIds: [...WORKSPACE_PANEL_IDS],
      panelOrder: [...WORKSPACE_PANEL_IDS],
      width: 360,
    };

    expect(Value.Check(WorkspacePanelSettingsSchema, settings)).toBe(true);
  });
});
