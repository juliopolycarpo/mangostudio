import { createContext, type ReactNode, useContext, useMemo, useState } from 'react';

import { type InstallFlow, useInstallFlow } from '../hooks/use-install-flow';
import type { InstallChainStep } from '../install-chain';

interface InstallScopeValue {
  readonly environmentId: string | undefined;
  readonly flow: InstallFlow;
  /** The `InstallAction` that began the flow, or `null` before any did. */
  readonly startedBy: string | null;
  readonly begin: (actionId: string, steps: readonly InstallChainStep[]) => void;
}

const InstallScopeContext = createContext<InstallScopeValue | null>(null);

interface InstallScopeProps {
  /** Which machine to install on; omitted means the hub's own. */
  readonly environmentId?: string;
  readonly children: ReactNode;
}

/**
 * Owns the one install a card can have in flight.
 *
 * An install changes the data that decides which buttons its card shows, so the
 * button that started it is often gone before it ends. Put this above every
 * branch that reads that data, with one `InstallPanel` inside it that no branch
 * can remove: the panel follows the run, and each `InstallAction` only starts one.
 *
 * Leaving the screen ends the flow. The step already running finishes on its
 * machine, and the steps after it do not start.
 *
 * // Usage: <InstallScope environmentId={id}>{buttons}<InstallPanel /></InstallScope>
 */
export function InstallScope({ environmentId, children }: InstallScopeProps) {
  const flow = useInstallFlow(environmentId);
  const [startedBy, setStartedBy] = useState<string | null>(null);
  const value = useMemo<InstallScopeValue>(
    () => ({
      environmentId,
      flow,
      startedBy,
      begin: (actionId, steps) => {
        setStartedBy(actionId);
        void flow.begin(steps);
      },
    }),
    [environmentId, flow, startedBy]
  );
  return <InstallScopeContext.Provider value={value}>{children}</InstallScopeContext.Provider>;
}

export function useInstallScope(): InstallScopeValue {
  const scope = useContext(InstallScopeContext);
  if (!scope) throw new Error('InstallAction and InstallPanel must be inside an InstallScope.');
  return scope;
}
