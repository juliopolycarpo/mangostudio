/**
 * Gives the happy-dom window the suite's URL, and does nothing else.
 *
 * Bun installs the window (`environment` in `bunfig.toml`) at
 * `http://localhost:3000/` and has no setting for its URL. This is a preload of
 * its own because Bun evaluates a file's imports before its body: inside
 * `bun.setup.ts` the URL would be set only after everything that file imports
 * had loaded.
 */

import type { Window as HappyDomWindow } from 'happy-dom';

(window as unknown as HappyDomWindow).happyDOM.setURL('http://localhost:3001/');
