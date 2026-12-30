import { describe, expect, it } from 'bun:test';

import type { GitBranchInfo, GitRepoState } from '@mangostudio/shared/git';
import { en } from '@mangostudio/shared/i18n';
import { screen } from '@testing-library/react';

import { WorkspaceCard } from '../../../src/features/home/widgets/WorkspaceCard';
import { renderWithRouter } from '../../support/harness/render-with-router';
import { createFetchScenario } from '../../support/mocks/create-fetch-scenario';

const CHAT_ID = 'chat-1';

async function renderCard(branch: Partial<GitBranchInfo>) {
  const state: GitRepoState = {
    state: 'repo',
    workdir: '/srv/mango',
    root: '/srv/mango',
    status: {
      branch: { name: 'feat', upstream: 'origin/feat', ahead: 0, behind: 0, ...branch },
      staged: [],
      unstaged: [],
      untracked: [],
      conflicted: [],
      clean: true,
    },
  };
  const scenario = createFetchScenario();
  scenario.respondWithJson('GET', `/api/git/state?chatId=${CHAT_ID}`, { body: state }).install();
  await renderWithRouter(<WorkspaceCard chatId={CHAT_ID} workdir="/srv/mango" />);
  return scenario;
}

describe('WorkspaceCard', () => {
  it.each<[string, Partial<GitBranchInfo>, string]>([
    ['matches its upstream', {}, en.home.workspace.synced],
    ['lost its upstream on the remote', { upstreamGone: true }, en.home.workspace.noUpstream],
    ['never had an upstream', { upstream: undefined }, en.home.workspace.noUpstream],
  ])('says how a branch stands that %s', async (_name, branch, expected) => {
    const scenario = await renderCard(branch);
    try {
      expect(await screen.findByText(new RegExp(`· ${expected}$`))).toBeInTheDocument();
    } finally {
      scenario.restore();
    }
  });
});
