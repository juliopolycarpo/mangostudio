import { act } from '@testing-library/react';

/** Lets a settled promise, such as a lazily loaded dictionary, reach React state. */
export async function settleReactState(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}
