/**
 * A background refetch that fails must not take loaded content off the screen.
 *
 * TanStack Query keeps the data and sets `error` beside it, so a component that
 * tests the error first replaces what it had loaded with a failure notice, and
 * unmounts every form and wizard under it. Each surface here loads through its
 * real query, then every request fails, and what it had loaded must stay.
 */

import { beforeEach, describe, expect, it, mock } from 'bun:test';

import { en } from '@mangostudio/shared/i18n';
import { type QueryClient, useQueryClient } from '@tanstack/react-query';
import userEvent from '@testing-library/user-event';
import { type ReactElement, useState } from 'react';

import type { GithubPanelPrefs } from '../../../src/features/github/lib/github-panel-prefs';
import { AppContext } from '../../../src/lib/app-context';
import { act, fireEvent, render, screen, waitFor } from '../../support/harness/render';
import { renderWithRouter } from '../../support/harness/render-with-router';
import { installFetchScenario } from '../../support/mocks/create-fetch-scenario';
import { routerWithLinkStub } from '../../support/mocks/router';
import { runtimeStatus } from '../features/environments/fixtures';
import { instance, resource, TARGETS } from '../features/library/fixtures';

void mock.module(
  '@tanstack/react-router',
  await routerWithLinkStub({
    useParams: () => ({ provider: 'deepseek' }),
    useNavigate: () => () => undefined,
    useSearch: () => ({}),
    useRouterState: () => undefined,
  })
);

// After the mock, never before: static imports are evaluated first and would
// bind the real router.
const { ActivityCard } = await import('../../../src/features/activity/ActivityCard');
const { ToolsStep } = await import('../../../src/features/environments/onboarding/ToolsStep');
const { GithubPrDetail } = await import('../../../src/features/github/components/GithubPrDetail');
const { GithubRepoSection } =
  await import('../../../src/features/github/components/GithubRepoSection');
const { MachinesCard } = await import('../../../src/features/home/widgets/MachinesCard');
const { ToolchainHealthCard } =
  await import('../../../src/features/home/widgets/ToolchainHealthCard');
const { BackupList } = await import('../../../src/features/library/components/BackupList');
const { InstanceDiff } = await import('../../../src/features/library/components/InstanceDiff');
const { ResourceDetail } = await import('../../../src/features/library/components/ResourceDetail');
const { SettingsComparison } =
  await import('../../../src/features/library/components/SettingsComparison');
const { AgentsStep } = await import('../../../src/features/onboarding/steps/AgentsStep');
const { ToolchainStep } = await import('../../../src/features/onboarding/steps/ToolchainStep');
const { AgentSettingsPage } =
  await import('../../../src/features/settings/agents/components/AgentSettingsPage');
const { ChatGptUsageHistoryPanel } =
  await import('../../../src/features/settings/connectors/components/ChatGptUsageHistoryPanel');
const { ChatGptUsageStatsPanel } =
  await import('../../../src/features/settings/connectors/components/ChatGptUsageStatsPanel');
const { ExternalApiSettingsPage } =
  await import('../../../src/features/settings/external-api/components/ExternalApiSettingsPage');
const { McpServerResources } =
  await import('../../../src/features/settings/mcp/components/McpServerResources');
const { McpServerTools } =
  await import('../../../src/features/settings/mcp/components/McpServerTools');
const { McpSettingsPage } =
  await import('../../../src/features/settings/mcp/components/McpSettingsPage');
const { LogsSettingsPage, MetricsSettingsPage } =
  await import('../../../src/features/settings/observability');
const { ProviderSettingsMenu } =
  await import('../../../src/features/settings/providers/components/ProviderSettingsMenu');
const { ProviderSettingsPage } =
  await import('../../../src/features/settings/providers/components/ProviderSettingsPage');
const { SkillsSettingsPage } =
  await import('../../../src/features/settings/skills/components/SkillsSettingsPage');
const { ToolSettingsPage } =
  await import('../../../src/features/settings/tools/components/ToolSettingsPage');
const { StudioPage } = await import('../../../src/features/studio/StudioPage');
const { DiffViewer } = await import('../../../src/features/workspace/DiffViewer');
const { GitPanel } = await import('../../../src/features/workspace/GitPanel');
const { RepositoryHistory } = await import('../../../src/features/workspace/RepositoryHistory');
const { StashSheet } = await import('../../../src/features/workspace/StashSheet');
const { WorktreeSection } = await import('../../../src/features/workspace/WorktreeSection');

const NOW = 1_785_000_000_000;

const LOCAL = {
  id: 'local',
  name: 'Workshop machine',
  transportKind: 'in-process',
  config: {},
  enabled: true,
  allowInstalls: false,
  virtual: true,
  createdAt: null,
  updatedAt: null,
  status: { state: 'connected' },
} as const;

const REPO = { nameWithOwner: 'mango/studio', defaultBranch: 'main', url: 'https://example.com' };

const PULL_REQUEST = {
  number: 942,
  title: 'Build the rail panel',
  url: 'https://example.com/pull/942',
  state: 'OPEN',
  isDraft: false,
  headRefName: 'feat/rail',
  baseRefName: 'main',
  updatedAt: '2026-08-25T00:00:00Z',
  author: { login: 'alice' },
  labels: [],
  reviewDecision: null,
  checks: { passed: 1, failed: 0, pending: 0, total: 1 },
};

const COMMIT = {
  hash: 'a'.repeat(40),
  shortHash: 'aaaaaaa',
  subject: 'Newest commit',
  author: 'Alice',
  authoredAt: '2026-08-25T00:00:00Z',
  refs: [],
  changedFiles: 1,
  additions: 1,
  deletions: 0,
};

const MCP_SERVER = {
  id: 'srv-1',
  name: 'Everything server',
  slug: 'everything',
  transport: 'stdio',
  environmentId: 'local',
  command: 'bunx',
  args: [],
  env: {},
  secretEnvNames: [],
  url: null,
  headerNames: [],
  enabled: true,
  timeoutMs: null,
  status: 'connected',
  createdAt: 1,
  updatedAt: 1,
} as const;

const PROVIDER = {
  provider: 'deepseek',
  displayName: 'DeepSeek',
  scope: 'provider',
  reasoning: {
    supportedEfforts: ['high'],
    defaultEffort: 'high',
    thinkingToggleSupported: true,
    reasoningWithToolsSupported: true,
  },
  promptCachingSupported: false,
  promptCachePreferences: [],
  toolUseSupported: true,
  reasoningEffortSupported: true,
  parallelToolCallsSupported: true,
  providerCompactionSupported: true,
  structuredOutputSupported: false,
  maxOutputTokensLimit: 64_000,
  settings: { provider: 'deepseek', thinkingEnabled: true, maxToolIterations: 15 },
  deprecated: false,
};

const TOOL = {
  name: 'custom_probe',
  title: 'Custom probe',
  description: 'Probes.',
  category: 'system',
  enabled: true,
  canDisable: true,
  parameters: {},
  parameterDescriptors: [],
};

const AGENT = {
  id: 'user:researcher',
  name: 'Researcher',
  description: 'Finds useful context.',
  kind: 'user',
  role: 'subagent',
  source: { type: 'markdown', path: '/agents/researcher.md' },
  systemPrompt: 'Research first.',
  toolNames: [],
  toolsEnabled: true,
  subagentIds: [],
  metadata: {},
};

const EXTERNAL_AGENT = {
  targetId: 'codex',
  environmentId: 'local',
  installed: true,
  authState: 'signed-in',
  capabilities: {},
  supportedConfigurations: [],
};

/** What the hub answers per path while it works. The query string is ignored. */
const ANSWERS: Readonly<Record<string, unknown>> = {
  '/api/environments': [LOCAL],
  '/api/environments/runtimes': [runtimeStatus({ id: 'node' }), runtimeStatus({ id: 'bun' })],
  '/api/environments/agents': [],
  '/api/environments/install/recipes': [],
  '/api/git/state': {
    state: 'repo',
    workdir: '/repo',
    root: '/repo',
    status: {
      branch: { name: 'feat/rail', ahead: 0, behind: 0 },
      staged: [{ path: 'src/a.ts', status: 'modified' }],
      unstaged: [],
      untracked: [],
      conflicted: [],
      clean: false,
    },
  },
  '/api/git/stashes': {
    stashes: [{ hash: 'a'.repeat(40), index: 0, message: 'wip: rail width', branch: 'main' }],
  },
  '/api/git/diff': {
    path: 'src/a.ts',
    diff: '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@ marker\n-old\n+new\n',
    binary: false,
  },
  '/api/git/history': { commits: [COMMIT], nextCursor: 'older' },
  '/api/git/worktrees': {
    worktrees: ['/repo', '/work/feature-tree'].map((path, index) => ({
      path,
      head: 'b'.repeat(40),
      branch: `branch-${index}`,
      isMain: index === 0,
      isBare: false,
      isDetached: false,
      isLocked: false,
      isPrunable: false,
      isCurrent: index === 0,
      boundByOtherChat: false,
    })),
  },
  '/api/github/prs': {
    state: 'ok',
    cachedAt: NOW,
    repo: REPO,
    canMutate: true,
    prs: [PULL_REQUEST],
  },
  '/api/github/pr': {
    state: 'ok',
    cachedAt: NOW,
    repo: REPO,
    canMutate: false,
    pr: {
      ...PULL_REQUEST,
      additions: 10,
      deletions: 2,
      changedFiles: 3,
      mergeStateStatus: 'CLEAN',
      latestReviews: [],
      mergeable: 'MERGEABLE',
    },
  },
  '/api/github/pr/checks': {
    state: 'ok',
    cachedAt: NOW,
    checks: [{ name: 'unit-lane', workflow: 'CI', bucket: 'pass', link: '' }],
    summary: null,
  },
  '/api/github/pr/review-threads': {
    state: 'ok',
    cachedAt: NOW,
    repo: REPO,
    threads: [
      {
        id: 'thread-1',
        path: 'src/a.ts',
        line: 3,
        isResolved: false,
        isOutdated: false,
        comments: [{ author: { login: 'bob' }, body: 'Rename this.', url: 'https://example.com' }],
      },
    ],
    truncated: false,
  },
  '/api/activity': {
    events: [
      {
        id: 'evt-1',
        createdAt: NOW,
        chatId: 'chat-1',
        workdir: null,
        environmentId: null,
        targetId: null,
        kind: 'chat_created',
        payload: { title: 'Refactor the panel' },
      },
    ],
  },
  '/api/library/targets': TARGETS,
  '/api/library/locations': [],
  '/api/library/resources/skill:gh': resource({ instances: [instance()] }),
  '/api/library/resources/skill:gh/content': { content: 'same text', truncated: false },
  '/api/library/settings': [],
  '/api/library/settings/compare': [
    {
      concept: 'selected-model',
      comparability: 'rough',
      entries: [
        {
          targetId: 'claude',
          state: 'detected',
          fields: [{ path: 'model', presentation: 'value', value: 'opus' }],
        },
      ],
    },
  ],
  '/api/library/propagate/backups': {
    setCount: 0,
    sizeBytes: 0,
    retentionCount: 5,
    retentionBytes: 1,
    pinnedSizeBytes: 0,
    sets: [],
    unreachableEnvironmentIds: ['workshop'],
  },
  '/api/external-agents': { agents: [EXTERNAL_AGENT] },
  '/api/messages/images': {
    items: [
      {
        id: 'img-1',
        chatId: 'chat-1',
        messageId: 'message-1',
        prompt: 'Aurora over a lake',
        imageUrl: 'https://example.com/aurora.png',
        createdAt: 1,
      },
    ],
    nextCursor: null,
  },
  '/api/settings/agents': { agents: [AGENT] },
  '/api/settings/tools': { tools: [TOOL] },
  '/api/settings/providers': { providers: [PROVIDER] },
  '/api/settings/providers/deepseek': PROVIDER,
  '/api/settings/connectors': { connectors: [] },
  '/api/settings/connectors/connector-1/usage/history': {
    window: 'secondary',
    days: 7,
    samples: [{ usedPercent: 40, sampledAt: NOW }],
  },
  '/api/settings/connectors/connector-1/usage/stats': {
    stats: { lifetimeTokens: 123_456, dailyUsage: [] },
  },
  '/api/settings/metrics': {
    generatedAt: NOW,
    providers: [{ provider: 'deepseek', caches: [], totalProbeTimeouts: 0, probeTimeouts: [] }],
  },
  '/api/settings/logs': {
    generatedAt: NOW,
    entries: [
      {
        id: 'log-1',
        timestamp: NOW,
        provider: 'gemini',
        kind: 'probe-timeout',
        operation: 'model-list',
        message: 'The probe timed out.',
      },
    ],
  },
  '/api/api-keys': {
    keys: [
      {
        id: 'key-1',
        name: 'CI pipeline',
        scope: 'read-only',
        start: 'mango_abc',
        createdAt: '2026-07-01T12:00:00.000Z',
        expiresAt: null,
        lastUsedAt: null,
      },
    ],
  },
  '/api/skills': {
    skills: [],
    sources: {
      agents: { enabled: false, path: '/home/user/.agents/skills', exists: true },
      claude: { enabled: true, path: '/home/user/.claude/skills', exists: true },
    },
  },
  '/api/mcp/servers': { servers: [MCP_SERVER] },
  '/api/mcp/servers/srv-1/tools': {
    tools: [{ name: 'echo_text', description: 'Echoes.', inputSchema: {}, enabled: true }],
  },
  '/api/mcp/servers/srv-1/resources': {
    resources: [{ uri: 'demo://note', name: 'Demo note' }],
  },
};

const scenario = installFetchScenario();
/** `true`, or the paths that fail. */
let failing: true | readonly string[];
/** A path the hub leaves unanswered. */
let held: string | null;
/** The error code of a refused request. */
let refusalCode: string;
let queryClient: QueryClient;

beforeEach(() => {
  failing = [];
  held = null;
  refusalCode = 'INTERNAL';
  scenario.fetchMock.mockImplementation((input) => {
    const url = input instanceof Request ? input.url : String(input);
    const path = decodeURIComponent(new URL(url, 'http://localhost').pathname);
    if (path === held) return new Promise<Response>(() => undefined);
    const refused = failing === true || failing.includes(path);
    const answer = refused ? undefined : ANSWERS[path];
    return Promise.resolve(
      Response.json(answer ?? { error: 'Hub unavailable.', code: refusalCode }, {
        status: answer === undefined ? 500 : 200,
      })
    );
  });
});

function QueryClientProbe() {
  queryClient = useQueryClient();
  return null;
}

function mount(element: ReactElement) {
  const app = {
    currentEnvironmentId: 'local',
    currentChatId: 'chat-1',
    runner: { kind: 'mangostudio' },
    isGenerating: false,
    setImageToolIntent: () => undefined,
  };
  return render(
    <AppContext value={app as never}>
      <QueryClientProbe />
      {element}
    </AppContext>
  );
}

/** Refetches everything on screen while the hub refuses `paths`, and proves that it did. */
async function failRefetches(paths: true | readonly string[] = true): Promise<void> {
  failing = paths;
  await act(async () => {
    await queryClient.refetchQueries({ type: 'active' });
    // Query announces a cache change through its own zero timer.
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  const kept = queryClient
    .getQueryCache()
    .findAll({ type: 'active' })
    .filter((query) => query.state.status === 'error' && query.state.data !== undefined);
  expect(kept.length, '(queries): expected at least one failed refetch with data').toBeGreaterThan(
    0
  );
}

/** How many elements show the text, an image's description included. */
function onScreen(text: string | RegExp): number {
  return screen.queryAllByText(text).length + screen.queryAllByAltText(text).length;
}

const noop = () => undefined;
const PREFS = {
  prFilter: 'open',
  issueFilter: 'open',
  inboxCollapsed: false,
  repoCollapsed: false,
} as const;

interface Surface {
  readonly name: string;
  readonly element: ReactElement;
  /** Loaded text that has to survive. */
  readonly loaded: string | RegExp;
  /** What says that the refresh failed; absent where a card stays quiet by design. */
  readonly failure?: string | RegExp;
}

const SURFACES: readonly Surface[] = [
  {
    name: 'stash list',
    element: <StashSheet chatId="chat-1" onClose={noop} />,
    loaded: 'wip: rail width',
    failure: en.git.stash.loadError,
  },
  {
    name: 'diff',
    element: <DiffViewer chatId="chat-1" selection={{ path: 'src/a.ts', title: 'src/a.ts' }} />,
    loaded: /@@ -1 \+1 @@/,
    failure: en.git.diff.loadError,
  },
  {
    name: 'commit history',
    element: <RepositoryHistory chatId="chat-1" onOpenDiff={noop} />,
    loaded: 'Newest commit',
    failure: en.common.retry,
  },
  {
    name: 'worktree list',
    element: <WorktreeSection chatId="chat-1" />,
    loaded: 'branch-1',
    failure: en.common.retry,
  },
  {
    name: 'pull request list',
    element: (
      <GithubRepoSection
        chatId="chat-1"
        workdir="/repo"
        needsPush={false}
        branchName="feat/rail"
        branchLoading={false}
        prefs={PREFS as never}
        onPrefsChange={noop}
      />
    ),
    loaded: /Build the rail panel/,
    failure: en.github.errors.prs,
  },
  {
    name: 'pull request detail',
    element: <GithubPrDetail chatId="chat-1" number={942} onBack={noop} />,
    loaded: /Build the rail panel/,
    failure: en.github.errors.prs,
  },
  {
    name: 'pull request checks',
    element: <GithubPrDetail chatId="chat-1" number={942} onBack={noop} />,
    loaded: 'unit-lane',
    failure: en.github.errors.checks,
  },
  {
    name: 'review comments action',
    element: <GithubPrDetail chatId="chat-1" number={942} onBack={noop} />,
    loaded: en.github.actions.reviewCommentsToComposer,
    failure: en.github.errors.threads,
  },
  { name: 'activity card', element: <ActivityCard limit={5} />, loaded: /Refactor the panel/ },
  { name: 'machines card', element: <MachinesCard />, loaded: 'Workshop machine' },
  { name: 'toolchain health card', element: <ToolchainHealthCard />, loaded: 'Toolchain' },
  {
    name: 'studio strip',
    element: <StudioPage />,
    loaded: 'Aurora over a lake',
    failure: en.studio.recent.error,
  },
  {
    name: 'library resource',
    element: <ResourceDetail resourceKey="skill:gh" />,
    loaded: 'gh',
    failure: en.library.detail.loadError,
  },
  {
    name: 'library instance diff',
    element: (
      <InstanceDiff
        resourceKey="skill:gh"
        kind="skill"
        left={{ locationId: 'agents-skills', contentHash: 'aaaaaaaa', label: 'left' } as never}
        right={{ locationId: 'claude-skills', contentHash: 'bbbbbbbb', label: 'right' } as never}
        whitespaceOnly
      />
    ),
    loaded: /whitespace/i,
    failure: en.library.diff.error,
  },
  {
    name: 'library backups',
    element: <BackupList />,
    loaded: 'Backups',
    failure: en.library.matrix.loadError,
  },
  {
    name: 'library settings comparison',
    element: <SettingsComparison />,
    loaded: 'opus',
    failure: en.library.matrix.loadError,
  },
  {
    name: 'onboarding toolchain',
    element: <ToolchainStep environmentId="local" />,
    loaded: 'Node.js',
    failure: en.onboarding.toolchain.probeFailed,
  },
  {
    name: 'onboarding tools',
    element: <ToolsStep environment={LOCAL as never} onContinue={noop} />,
    loaded: 'node',
    failure: en.environments.onboarding.toolsError,
  },
  {
    name: 'onboarding agents',
    element: (
      <AgentsStep
        environmentId="local"
        state={{} as never}
        onChange={() => Promise.resolve()}
        isSaving={false}
      />
    ),
    loaded: 'Codex',
    failure: en.onboarding.agents.probeFailed,
  },
  {
    name: 'MCP servers',
    element: <McpSettingsPage />,
    loaded: 'Everything server',
    failure: en.common.retry,
  },
  {
    name: 'MCP server tools',
    element: <McpServerTools server={MCP_SERVER as never} />,
    loaded: 'echo_text',
    failure: en.settings.mcp.toolsLoadError,
  },
  {
    name: 'MCP server resources',
    element: <McpServerResources server={MCP_SERVER as never} />,
    loaded: 'Demo note',
    failure: en.settings.mcp.resources.loadError,
  },
  {
    name: 'API keys',
    element: <ExternalApiSettingsPage settings={{ enabled: true }} setExternalApiEnabled={noop} />,
    loaded: 'CI pipeline',
    failure: en.common.retry,
  },
  {
    name: 'providers',
    element: <ProviderSettingsMenu />,
    loaded: 'DeepSeek',
    failure: en.common.retry,
  },
  {
    name: 'tools',
    element: <ToolSettingsPage />,
    loaded: 'Custom probe',
    failure: en.common.retry,
  },
  {
    name: 'skills',
    element: <SkillsSettingsPage />,
    loaded: 'Skill sources',
    failure: en.common.retry,
  },
  {
    name: 'metrics',
    element: <MetricsSettingsPage />,
    loaded: /Probe timeouts: 0/,
    failure: en.common.retry,
  },
  {
    name: 'logs',
    element: <LogsSettingsPage />,
    loaded: 'The probe timed out.',
    failure: en.common.retry,
  },
  {
    name: 'ChatGPT usage history',
    element: <ChatGptUsageHistoryPanel connectorId="connector-1" />,
    loaded: /Usage as observed/,
    failure: en.common.retry,
  },
  {
    name: 'ChatGPT usage stats',
    element: <ChatGptUsageStatsPanel connectorId="connector-1" />,
    loaded: '123,456',
    failure: en.common.retry,
  },
];

describe('a failed background refetch keeps loaded content', () => {
  for (const surface of SURFACES) {
    it(surface.name, async () => {
      mount(surface.element);
      await waitFor(() => expect(onScreen(surface.loaded)).toBeGreaterThan(0));

      await failRefetches();

      expect(
        onScreen(surface.loaded),
        `(${surface.name}): expected loaded text to stay: ${String(surface.loaded)}`
      ).toBeGreaterThan(0);
      if (surface.failure) {
        expect(
          screen.queryAllByText(surface.failure).length,
          `(${surface.name}): expected a notice beside it: ${String(surface.failure)}`
        ).toBeGreaterThan(0);
      }
    });
  }
});

describe('a failed background refetch keeps unsaved input', () => {
  it('in the agent editor, when only the tool list fails', async () => {
    await renderWithRouter(
      <>
        <QueryClientProbe />
        <AgentSettingsPage />
      </>
    );
    const name = await screen.findByDisplayValue('Researcher');
    fireEvent.change(name, { target: { value: 'Renamed draft' } });

    await failRefetches(['/api/settings/tools']);

    expect(screen.queryByDisplayValue('Renamed draft')).toBeInTheDocument();
    expect(screen.getByText('Retry')).toBeInTheDocument();
  });

  it('in the provider editor', async () => {
    mount(<ProviderSettingsPage />);
    const limit = await screen.findByDisplayValue('15');
    fireEvent.change(limit, { target: { value: '27' } });

    await failRefetches();

    expect(screen.queryByDisplayValue('27')).toBeInTheDocument();
    expect(screen.getByText('Retry')).toBeInTheDocument();
  });

  it('in the commit form', async () => {
    mount(<GitPanel chatId="chat-1" />);
    const title = await screen.findByLabelText(en.git.commit.titleLabel);
    fireEvent.change(title, { target: { value: 'fix(rail): keep the width' } });

    await failRefetches(['/api/git/state']);

    expect(screen.queryByDisplayValue('fix(rail): keep the width')).toBeInTheDocument();
    expect(screen.getByText(en.git.loadError)).toBeInTheDocument();
  });

  it('in the pull request form, while the list of another filter loads', async () => {
    const user = userEvent.setup();
    function Section() {
      const [prefs, setPrefs] = useState<GithubPanelPrefs>(PREFS);
      return (
        <GithubRepoSection
          chatId="chat-1"
          workdir="/repo"
          needsPush={false}
          branchName="feat/rail"
          branchLoading={false}
          prefs={prefs}
          onPrefsChange={setPrefs}
        />
      );
    }
    mount(<Section />);
    await user.click(await screen.findByRole('button', { name: en.github.actions.createPr }));
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Draft title' } });

    held = '/api/github/prs';
    await user.click(screen.getByRole('button', { name: en.github.prFilter.mine }));

    expect(screen.getByText(en.github.loading)).toBeInTheDocument();
    expect(screen.queryByDisplayValue('Draft title')).toBeInTheDocument();
  });
});

describe('ChatGPT usage panels', () => {
  const panels = [
    ['history', <ChatGptUsageHistoryPanel connectorId="connector-1" />, /Usage as observed/],
    ['stats', <ChatGptUsageStatsPanel connectorId="connector-1" />, '123,456'],
  ] as const;

  for (const [name, element, loaded] of panels) {
    it(`shows the ${name} retry in progress`, async () => {
      const user = userEvent.setup();
      mount(element);
      await screen.findByText(loaded);
      await failRefetches();

      held = `/api/settings/connectors/connector-1/usage/${name}`;
      await user.click(screen.getByRole('button', { name: en.common.retry }));

      await waitFor(() =>
        expect(
          screen.getByRole('button', { name: new RegExp(en.common.retry) }),
          `(${name}): expected the retry button to be busy`
        ).toHaveAttribute('aria-busy', 'true')
      );
    });
  }
});

describe('ResourceDetail', () => {
  it('drops a loaded resource once the hub says it is gone', async () => {
    mount(<ResourceDetail resourceKey="skill:gh" />);
    await screen.findByTestId('resource-detail');

    refusalCode = 'NOT_FOUND';
    await failRefetches();

    expect(screen.queryByTestId('resource-detail')).not.toBeInTheDocument();
    expect(screen.getByText(en.library.detail.notFound)).toBeInTheDocument();
  });
});

describe('RepositoryHistory', () => {
  it('keeps the loaded commits when an older page fails, and retries that page', async () => {
    const user = userEvent.setup();
    mount(<RepositoryHistory chatId="chat-1" onOpenDiff={noop} />);
    await screen.findByText('Newest commit');

    failing = ['/api/git/history'];
    await user.click(screen.getByRole('button', { name: 'Load older commits' }));
    await screen.findByText(en.git.history.loadError);
    expect(screen.queryByText('Newest commit')).toBeInTheDocument();

    const requests = scenario.fetchMock.mock.calls.length;
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    const retried = scenario.fetchMock.mock.calls
      .slice(requests)
      .map(([input]) => (input instanceof Request ? input.url : input.toString()));
    expect(retried).toEqual([expect.stringContaining('cursor=older')]);
  });
});
