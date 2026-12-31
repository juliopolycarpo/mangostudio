/** The two fields of a Bun child process that say it has stopped. */
export interface ChildEndState {
  readonly exitCode: number | null;
  readonly signalCode: string | number | null;
}

/**
 * How a child ended, or null while it runs. A child killed by a signal keeps `exitCode === null`
 * and sets `signalCode`, so a readiness loop that tests the exit code alone spins until its
 * deadline on a dead hub and reports a timeout.
 * Example: childEnd({ exitCode: null, signalCode: 'SIGKILL' }) // 'signal SIGKILL'
 */
export function childEnd(child: ChildEndState): string | null {
  if (child.exitCode !== null) return `exit ${child.exitCode}`;
  if (child.signalCode !== null) return `signal ${child.signalCode}`;
  return null;
}

/** How long a killed child's pipes and exit get to settle before they are given up on. */
const KILLED_CHILD_GRACE_MS = 1_000;

/**
 * What `answer` settles with, or null when `child` had to be killed after `budgetMs` and still gave
 * none. Killing alone is no bound: a process the child started can hold its pipes open, and Bun has
 * left `exited` pending for a child that was already gone.
 * Example: await answerWithin(child, child.exited, 15_000) // { answer: 0, timedOut: false }
 */
export async function answerWithin<T>(
  child: { kill(signal: 'SIGKILL'): void },
  answer: Promise<T>,
  budgetMs: number
): Promise<{ readonly answer: T | null; readonly timedOut: boolean }> {
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const abandoned = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
      timer = setTimeout(() => resolve(null), KILLED_CHILD_GRACE_MS);
    }, budgetMs);
  });
  try {
    const settled = await Promise.race([answer, abandoned]);
    return { answer: settled, timedOut };
  } finally {
    clearTimeout(timer);
  }
}
