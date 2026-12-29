import { afterEach, expect, it } from 'bun:test';

import { randomId } from '@/lib/random-id';

const original = Object.getOwnPropertyDescriptor(crypto, 'randomUUID');
afterEach(() => {
  if (original) Object.defineProperty(crypto, 'randomUUID', original);
  else Reflect.deleteProperty(crypto, 'randomUUID');
});

it('gives distinct version 4 ids where the browser has no randomUUID', () => {
  Object.defineProperty(crypto, 'randomUUID', { configurable: true, value: undefined });

  const ids = Array.from({ length: 200 }, randomId);

  for (const id of ids) {
    expect(id).toMatch(/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/);
  }
  expect(new Set(ids).size).toBe(200);
});
