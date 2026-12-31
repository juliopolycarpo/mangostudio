/** `bun ./scripts/protocol/check-versions.ts [expected]`: every protocol manifest carries the same version. */

import { parseScriptArgsOrExit } from '../lib/args';
import { assertLockstep, readVersions } from './versions';

const [expected] = parseScriptArgsOrExit(
  { maxPositionals: 1 },
  'Usage: bun ./scripts/protocol/check-versions.ts [expected-version]'
).positional;
const versions = await readVersions();
assertLockstep(versions, expected);
console.log(`versions in lockstep: ${versions[0]?.version}`);
