import { describe, expect, it } from 'bun:test';

import { jsonRequest } from '../../support/harness/json-request';

describe('jsonRequest', () => {
  it('serializes the body, names its type and adds the given headers', async () => {
    const request = jsonRequest('/things?a=1', 'PUT', { on: false }, { 'x-client-id': 'tab' });

    expect(request.url).toBe('http://localhost/things?a=1');
    expect(request.method).toBe('PUT');
    expect(request.headers.get('content-type')).toBe('application/json');
    expect(request.headers.get('x-client-id')).toBe('tab');
    expect(await request.json()).toEqual({ on: false });
  });

  it('sends neither a body nor a content type when no body is given', async () => {
    const request = jsonRequest('/things', 'DELETE');

    expect(request.headers.has('content-type')).toBe(false);
    expect(await request.text()).toBe('');
  });

  it('keeps a null body, which is valid JSON', async () => {
    expect(await jsonRequest('/things', 'POST', null).text()).toBe('null');
  });
});
