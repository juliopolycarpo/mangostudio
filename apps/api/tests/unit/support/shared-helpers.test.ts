import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { expectCount, expectRetained } from '../../support/expect-outcomes';
import { getChatRoute } from '../../support/harness/get-chat-route';
import { createOpenApiDocumentLoader } from '../../support/harness/openapi-document';
import { useFixtureDirs } from '../../support/remove-fixture-dir';
import { writeSkillFile } from '../../support/skill-files';

const makeFixtureDir = useFixtureDirs('shared-helpers');

describe('shared test helpers', () => {
  it('names the expected and received counts, with the unit when given', () => {
    expect(() => expectCount('page', 2, 2)).not.toThrow();
    expect(() => expectCount('page', 2, 3)).toThrow('expected page: 2 | received: 3');
    expect(() => expectCount('page', 2, 3, 'images')).toThrow(
      'expected page: 2 images | received: 3'
    );
    expect(() => expectRetained('hot key', false)).toThrow(
      'expected hot key retained: true | received: false'
    );
  });

  it('puts the chat id in the query of a chat route', async () => {
    const app = { handle: (request: Request) => Promise.resolve(new Response(request.url)) };

    const response = await getChatRoute(app, '/git/state', 'chat 1');

    expect(await response.text()).toBe('http://localhost/git/state?chatId=chat+1');
  });

  it('requests the OpenAPI document once', async () => {
    let requests = 0;
    const load = createOpenApiDocumentLoader<{ request: number }>({
      handle: () => Promise.resolve(Response.json({ request: ++requests })),
    });

    expect(await load()).toEqual({ request: 1 });
    expect(await load()).toEqual({ request: 1 });
  });

  it('writes SKILL.md under the skill slug', () => {
    const skillDir = writeSkillFile(makeFixtureDir(), 'notes', 'name: notes');

    expect(readFileSync(join(skillDir, 'SKILL.md'), 'utf8')).toBe(
      '---\nname: notes\n---\n\nBody.\n'
    );
  });
});
