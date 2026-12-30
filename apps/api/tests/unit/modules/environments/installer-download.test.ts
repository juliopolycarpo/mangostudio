import { describe, expect, it } from 'bun:test';
import { createHash } from 'node:crypto';

import { getInstallRecipe } from '../../../../src/modules/environments/domain/install-recipes';
import {
  createInstallerDownloader,
  InstallerDownloadError,
} from '../../../../src/modules/environments/infrastructure/installer-download';

const SCRIPT = `#!/usr/bin/env bash
set -eu
echo installing
`;

const PS1_SCRIPT = `#Requires -Version 5.1
param(
  [string]$Channel = "stable"
)
Write-Host "Installing $Channel"
`;

/** Long enough to clear any `minBytes` bound, but with no PowerShell token in it. */
const PS1_WITHOUT_TOKENS = `echo installing\n${'x'.repeat(64)}\n`;

function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/**
 * Exercises the real address policy without touching DNS: every host resolves to
 * a public address except `internal.test`, which lands inside RFC1918.
 */
function resolveHostname(hostname: string) {
  return Promise.resolve(
    hostname === 'internal.test'
      ? [{ address: '10.0.0.5', family: 4 as const }]
      : [{ address: '93.184.216.34', family: 4 as const }]
  );
}

function createDownloaderWithFetch(fetchImpl: typeof fetch) {
  return { downloader: createInstallerDownloader({ fetch: fetchImpl, resolveHostname }) };
}

function createDownloader(response: Response) {
  return createDownloaderWithFetch((() => Promise.resolve(response)) as unknown as typeof fetch);
}

describe('installer download', () => {
  it('accepts a bounded shell script and returns inspectable metadata', async () => {
    const fixture = createDownloader(new Response(SCRIPT, { status: 200 }));

    const artifact = await fixture.downloader.download({
      url: 'https://example.test/install.sh',
      interpreter: 'bash',
      minBytes: 16,
      maxBytes: 1024,
    });

    expect(artifact.script).toEqual({
      contentBase64: Buffer.from(SCRIPT).toString('base64'),
      extension: 'sh',
    });
    expect(artifact.url).toBe('https://example.test/install.sh');
    expect(artifact.sizeBytes).toBe(new TextEncoder().encode(SCRIPT).byteLength);
    expect(artifact.sha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it('refuses HTML, undersized, and oversized responses', async () => {
    const cases = [
      {
        response: new Response('<!doctype html><html>login</html>'),
        minBytes: 1,
        maxBytes: 1024,
        message: 'HTML',
      },
      {
        response: new Response('#!/bin/sh\n'),
        minBytes: 100,
        maxBytes: 1024,
        message: 'smaller',
      },
      {
        response: new Response(`${SCRIPT}${'x'.repeat(100)}`),
        minBytes: 1,
        maxBytes: 32,
        message: 'exceeds',
      },
    ];

    for (const testCase of cases) {
      const fixture = createDownloader(testCase.response);
      await expect(
        fixture.downloader.download({
          url: 'https://example.test/install.sh',
          interpreter: 'bash',
          minBytes: testCase.minBytes,
          maxBytes: testCase.maxBytes,
        })
      ).rejects.toThrow(testCase.message);
    }
  });

  it('requires HTTPS and a successful response', async () => {
    const fixture = createDownloader(new Response('not found', { status: 404 }));

    await expect(
      fixture.downloader.download({
        url: 'http://example.test/install.sh',
        interpreter: 'bash',
        minBytes: 1,
        maxBytes: 1024,
      })
    ).rejects.toBeInstanceOf(InstallerDownloadError);

    await expect(
      fixture.downloader.download({
        url: 'https://example.test/install.sh',
        interpreter: 'bash',
        minBytes: 1,
        maxBytes: 1024,
      })
    ).rejects.toThrow('HTTP 404');
  });

  it('follows bounded HTTPS redirects and refuses a downgrade before fetching it', async () => {
    const calls: string[] = [];
    const responses = [
      new Response(null, {
        status: 302,
        headers: { location: '/resolved-install.sh' },
      }),
      new Response(SCRIPT, { status: 200 }),
    ];
    const redirected = createDownloaderWithFetch(((input: Parameters<typeof fetch>[0]) => {
      // eslint-disable-next-line @typescript-eslint/no-base-to-string -- The existing conversion accepts URL or arbitrary input and preserves its diagnostic representation.
      calls.push(String(input));
      const response = responses.shift();
      if (!response) throw new Error('Unexpected fetch.');
      return Promise.resolve(response);
    }) as unknown as typeof fetch);

    const artifact = await redirected.downloader.download({
      url: 'https://example.test/install.sh',
      interpreter: 'bash',
      minBytes: 16,
      maxBytes: 1024,
    });

    expect(calls).toEqual([
      'https://example.test/install.sh',
      'https://example.test/resolved-install.sh',
    ]);
    expect(artifact.url).toBe('https://example.test/resolved-install.sh');

    const downgradedCalls: string[] = [];
    const downgraded = createDownloaderWithFetch(((input: Parameters<typeof fetch>[0]) => {
      // eslint-disable-next-line @typescript-eslint/no-base-to-string -- The existing conversion accepts URL or arbitrary input and preserves its diagnostic representation.
      downgradedCalls.push(String(input));
      return Promise.resolve(
        new Response(null, {
          status: 302,
          headers: { location: 'http://example.test/insecure.sh' },
        })
      );
    }) as unknown as typeof fetch);

    await expect(
      downgraded.downloader.download({
        url: 'https://example.test/install.sh',
        interpreter: 'bash',
        minBytes: 16,
        maxBytes: 1024,
      })
    ).rejects.toThrow('non-HTTPS');
    expect(downgradedCalls).toEqual(['https://example.test/install.sh']);
  });

  it('refuses a redirect into a link-local or private address', async () => {
    const cases = [
      // The classic cloud metadata endpoint, reached as a bare IP literal.
      { location: 'https://169.254.169.254/latest/meta-data/', label: 'metadata' },
      // A public-looking hostname that resolves inside RFC1918.
      { location: 'https://internal.test/install.sh', label: 'internal host' },
    ];

    for (const testCase of cases) {
      const calls: string[] = [];
      const fixture = createDownloaderWithFetch(((input: Parameters<typeof fetch>[0]) => {
        // eslint-disable-next-line @typescript-eslint/no-base-to-string -- The existing conversion accepts URL or arbitrary input and preserves its diagnostic representation.
        calls.push(String(input));
        return Promise.resolve(
          new Response(null, { status: 302, headers: { location: testCase.location } })
        );
      }) as unknown as typeof fetch);

      await expect(
        fixture.downloader.download({
          url: 'https://example.test/install.sh',
          interpreter: 'bash',
          minBytes: 16,
          maxBytes: 1024,
        })
      ).rejects.toThrow('refused');
      // The redirect target is never fetched, so nothing internal is contacted.
      expect(calls).toEqual(['https://example.test/install.sh']);
    }
  });

  it('accepts a pinned digest that matches the fetched bytes', async () => {
    const fixture = createDownloader(new Response(SCRIPT, { status: 200 }));

    const artifact = await fixture.downloader.download({
      url: 'https://example.test/install.sh',
      interpreter: 'bash',
      minBytes: 16,
      maxBytes: 1024,
      sha256: sha256Hex(SCRIPT),
    });

    expect(artifact.sha256).toBe(sha256Hex(SCRIPT));
  });

  it('refuses a pinned digest that does not match the fetched bytes, naming both', async () => {
    const fixture = createDownloader(new Response(SCRIPT, { status: 200 }));
    const wrongDigest = 'b'.repeat(64);

    await expect(
      fixture.downloader.download({
        url: 'https://example.test/install.sh',
        interpreter: 'bash',
        minBytes: 16,
        maxBytes: 1024,
        sha256: wrongDigest,
      })
    ).rejects.toThrow(
      `installer digest mismatch: expected ${wrongDigest} | received ${sha256Hex(SCRIPT)}`
    );
  });

  it("refuses a body that differs from fnm.install.official's pinned digest", async () => {
    const download = getInstallRecipe('fnm.install.official').download?.linux;
    if (!download) throw new Error('fnm.install.official declares no linux download');
    const fixture = createDownloader(new Response(SCRIPT, { status: 200 }));

    await expect(fixture.downloader.download(download)).rejects.toThrow(
      `installer digest mismatch: expected ${download.sha256} | received ${sha256Hex(SCRIPT)}`
    );
  });

  it('refuses an HTML response declared as a PowerShell installer', async () => {
    const fixture = createDownloader(new Response('<!doctype html><html>login</html>'));

    await expect(
      fixture.downloader.download({
        url: 'https://example.test/install.ps1',
        interpreter: 'powershell',
        minBytes: 1,
        maxBytes: 1024,
      })
    ).rejects.toThrow('HTML');
  });

  it('refuses a PowerShell installer whose body has no PowerShell token', async () => {
    const fixture = createDownloader(new Response(PS1_WITHOUT_TOKENS, { status: 200 }));

    await expect(
      fixture.downloader.download({
        url: 'https://example.test/install.ps1',
        interpreter: 'powershell',
        minBytes: 16,
        maxBytes: 1024,
      })
    ).rejects.toThrow('does not look like a PowerShell script');
  });

  it('accepts a PowerShell installer and names its extension', async () => {
    const fixture = createDownloader(new Response(PS1_SCRIPT, { status: 200 }));

    const artifact = await fixture.downloader.download({
      url: 'https://example.test/install.ps1',
      interpreter: 'powershell',
      minBytes: 16,
      maxBytes: 1024,
    });

    expect(artifact.script).toEqual({
      contentBase64: Buffer.from(PS1_SCRIPT).toString('base64'),
      extension: 'ps1',
    });
  });

  // Regression: the fetch layer's own text (resolved address, socket error) went
  // into the message the install route sends as a 502 body.
  it('keeps the transport error text out of the refusal message', async () => {
    const leakyHostFetch = (() =>
      Promise.reject(
        new Error('connect ECONNREFUSED 10.1.2.3:443 (pid 48213) at /home/alice/mango/net.ts:42:11')
      )) as unknown as typeof fetch;
    const downloader = createInstallerDownloader({
      fetch: leakyHostFetch,
      resolveHostname,
      downloadTimeoutMs: 1000,
    });

    const failure = await downloader
      .download({
        url: 'https://example.test/install.sh',
        interpreter: 'bash',
        minBytes: 16,
        maxBytes: 1024,
      })
      .then(
        () => null,
        (error: unknown) => error
      );

    expect(failure).toBeInstanceOf(Error);
    const message = (failure as Error).message;
    for (const leaked of ['10.1.2.3', 'ECONNREFUSED', '48213', '/home/alice']) {
      expect(
        message,
        `(installer refusal): expected no "${leaked}" | received: ${message}`
      ).not.toContain(leaked);
    }
  });

  it('gives up on a host that never answers, instead of waiting forever', async () => {
    // Named fake for a stalled host: the request stays pending until its signal aborts.
    const stalledHostFetch = ((_url: unknown, init?: { signal?: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted by signal')));
      })) as unknown as typeof fetch;
    const downloader = createInstallerDownloader({
      fetch: stalledHostFetch,
      resolveHostname,
      downloadTimeoutMs: 25,
    });

    await expect(
      downloader.download({
        url: 'https://example.test/install.sh',
        interpreter: 'bash',
        minBytes: 16,
        maxBytes: 1024,
      })
    ).rejects.toThrow('Installer download refused: Request timed out.');
  });

  // Regression: a timeout is a constant message, not host detail; it must not be
  // rewritten as "could not be resolved or connected".
  it('keeps the constant timeout message instead of the unreachable-host copy', async () => {
    const stalledHostFetch = ((_url: unknown, init?: { signal?: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted by signal')));
      })) as unknown as typeof fetch;
    const downloader = createInstallerDownloader({
      fetch: stalledHostFetch,
      resolveHostname,
      downloadTimeoutMs: 25,
    });

    const failure = await downloader
      .download({
        url: 'https://example.test/install.sh',
        interpreter: 'bash',
        minBytes: 16,
        maxBytes: 1024,
      })
      .catch((error: unknown) => error);

    expect((failure as Error).message).not.toContain('could not resolve or connect');
  });

  it('replaces the address-policy text of a refused host, keeping the cause class', async () => {
    const fixture = createDownloaderWithFetch(((_input: Parameters<typeof fetch>[0]) =>
      Promise.resolve(
        new Response(null, {
          status: 302,
          headers: { location: 'https://169.254.169.254/latest/meta-data/' },
        })
      )) as unknown as typeof fetch);

    const failure = await fixture.downloader
      .download({
        url: 'https://example.test/install.sh',
        interpreter: 'bash',
        minBytes: 16,
        maxBytes: 1024,
      })
      .catch((error: unknown) => error);

    const message = (failure as Error).message;
    expect(message).toBe(
      'Installer download refused: the hub refused the installer host. Check the hub network policy. Details are in the hub log.'
    );
    expect(message).not.toContain('169.254');
  });
});
