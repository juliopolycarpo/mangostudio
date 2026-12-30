/** Native test executable: either exits before health or accepts a health request without answering. */
import { renameSync, writeFileSync } from 'node:fs';

const { mode, journal } = JSON.parse(process.env.MANGOSTUDIO_RUNTIME_SERVE_TOKEN ?? '{}') as {
  mode: 'exit' | 'pending-health';
  journal: string;
};
const receipt = { pid: process.pid, mangoHome: process.env.MANGO_HOME, home: process.env.HOME };

/** The test reads the journal, and ends this process, as soon as the name exists. */
function publishReceipt(): void {
  writeFileSync(`${journal}.partial`, JSON.stringify(receipt));
  renameSync(`${journal}.partial`, journal);
}

if (mode === 'exit') {
  publishReceipt();
  console.error('NAMED_SERVE_STARTUP_EXIT');
  process.exit(17);
}
const listen = process.argv[process.argv.indexOf('--listen') + 1];
const port = Number(listen?.split(':').at(-1));
Bun.serve({
  hostname: '127.0.0.1',
  port,
  fetch(request) {
    if (new URL(request.url).pathname !== '/health')
      throw new Error(`Unexpected fixture URL: ${request.url}`);
    publishReceipt();
    return new Promise<Response>(() => {
      /* Deliberately accepts health without responding. */
    });
  },
});
