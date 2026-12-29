/**
 * First-run auth secret setup for `mangostudio serve` and `mangostudio setup`.
 * Generates one strong secret only when none is configured, then persists it
 * before the server imports Better Auth.
 */

import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline/promises';

import { parseRuntimeEnvContent } from '@mangostudio/shared/runtime-env';

import {
  getAuthSecretValidationMessage,
  getConfig,
  getConfigEnvFilePath,
  resetConfig,
} from '../lib/config';
import { isStandaloneExecutable } from '../lib/runtime-paths';
import { readUtf8FileOrNull, SECRET_FILE_MODE, writeFileAtomic } from '../lib/safe-file';
import { readTomlDocument } from '../lib/toml';
import { editTomlFile } from '../lib/toml-edit';
import { realPathOrSelf } from '../modules/machine/application/hub-service';
import { CliError } from './errors';
import { writeLine } from './output';
import { isInteractiveTerminal } from './prompt';

export type AuthSecretStorageTarget = 'env' | 'toml';

interface AuthSecretStorageOptions {
  envPath: string;
  tomlPath: string;
}

export interface AuthSecretSetupDeps {
  /**
   * Without a terminal, store a generated secret in `.env` instead of refusing.
   * Only `setup` asks for it: `serve` and `service install` are also what a
   * deployment runs, where a missing secret is a mistake to report.
   */
  storeWithoutAsking?: boolean;
  askStorageTarget?: (options: AuthSecretStorageOptions) => Promise<AuthSecretStorageTarget>;
  generateSecret?: () => string;
  isInteractive?: () => boolean;
  isStandalone?: () => boolean;
  log?: (message: string) => void;
}

/**
 * Ensure the hub has a usable Better Auth secret. Generates one only when no source has any, and
 * asks where to store it. // Usage: await ensureServeAuthSecret()
 */
export async function ensureServeAuthSecret(deps: AuthSecretSetupDeps = {}): Promise<void> {
  const config = getConfig();
  const message = getAuthSecretValidationMessage(config.auth.secret);
  if (!message) return;

  const options = getStorageOptions();
  if (config.auth.secret.trim()) throw new CliError(buildManualSetupMessage(message, options));
  assertNoStoredSecret(options);

  const secret = getGeneratedSecret(deps);
  const target = await chooseStorageTarget(message, options, deps);
  persistGeneratedSecret(target, secret, options);
  process.env.BETTER_AUTH_SECRET = secret;
  resetConfig();
  reportStoredSecret(target, options, deps.log ?? writeLine);
}

async function chooseStorageTarget(
  message: string,
  options: AuthSecretStorageOptions,
  deps: AuthSecretSetupDeps
): Promise<AuthSecretStorageTarget> {
  if (isInteractive(deps)) return (deps.askStorageTarget ?? askStorageTarget)(options);
  if (!deps.storeWithoutAsking) {
    throw new CliError(buildInteractiveSetupMessage(message, options, deps));
  }
  // A deployment that passes the variable means to set the secret itself. A stored one would hide
  // the empty value, and sign everyone out once the deployment is corrected.
  if (process.env.BETTER_AUTH_SECRET !== undefined) {
    throw new CliError(
      'BETTER_AUTH_SECRET is set in this environment but empty. Give it a value of at least 32 characters, or unset it so that setup generates one.'
    );
  }
  return 'env';
}

/**
 * Refuse when a file already holds a secret that the loaded config does not show: a config.toml
 * that does not parse is loaded as if it were empty, and a blank value hides the one below it.
 * Generating then would replace that secret, or hide it, and sign everyone out.
 */
function assertNoStoredSecret({ envPath, tomlPath }: AuthSecretStorageOptions): void {
  if (readStoredSecret(envPath, readEnvFileSecret)) {
    throw new CliError(
      `${envPath} already has a BETTER_AUTH_SECRET, but a blank one in this environment, or on a later line of the file, hides it. Remove the blank one and run this again.`
    );
  }
  if (readStoredSecret(tomlPath, readTomlFileSecret)) {
    throw new CliError(
      `${tomlPath} already has an auth.secret, but a blank BETTER_AUTH_SECRET in this environment or in ${envPath} hides it. Remove the blank value and run this again.`
    );
  }
}

function readStoredSecret(path: string, read: (path: string) => unknown): boolean {
  try {
    const secret = read(realPathOrSelf(path));
    return typeof secret === 'string' && secret.trim().length > 0;
  } catch (error) {
    throw new CliError(
      `Cannot tell whether ${path} already has an auth secret, so none was generated: ${getErrorMessage(error)}`
    );
  }
}

/** Any line counts: storing a generated secret rewrites every one of them. */
function readEnvFileSecret(path: string): string | undefined {
  return (readUtf8FileOrNull(path) ?? '')
    .split('\n')
    .map((line) => parseRuntimeEnvContent(line).BETTER_AUTH_SECRET)
    .find((secret) => secret?.trim());
}

function readTomlFileSecret(path: string): unknown {
  return (readTomlDocument(path).auth as Record<string, unknown> | undefined)?.secret;
}

function getStorageOptions(): AuthSecretStorageOptions {
  const tomlPath = getConfig().configFilePath;
  return { envPath: getConfigEnvFilePath(tomlPath), tomlPath };
}

function buildManualSetupMessage(message: string, options: AuthSecretStorageOptions): string {
  return `${message} Set BETTER_AUTH_SECRET in ${options.envPath} or auth.secret in ${options.tomlPath}.`;
}

function buildInteractiveSetupMessage(
  message: string,
  options: AuthSecretStorageOptions,
  deps: AuthSecretSetupDeps
): string {
  // A source checkout has no `mangostudio` command; its server is `bun run dev`.
  const standalone = deps.isStandalone?.() ?? isStandaloneExecutable();
  const serve = standalone ? 'mangostudio serve' : 'bun run dev';
  return `${buildManualSetupMessage(message, options)} Run ${serve} in an interactive terminal to generate one automatically.`;
}

function isInteractive(deps: AuthSecretSetupDeps): boolean {
  return deps.isInteractive?.() ?? isInteractiveTerminal();
}

function getGeneratedSecret(deps: AuthSecretSetupDeps): string {
  const secret = deps.generateSecret?.() ?? generateAuthSecret();
  const message = getAuthSecretValidationMessage(secret);
  if (message) throw new Error(`Generated invalid auth secret: ${message}`);
  return secret;
}

function generateAuthSecret(): string {
  return randomBytes(32).toString('base64url');
}

async function askStorageTarget(
  options: AuthSecretStorageOptions
): Promise<AuthSecretStorageTarget> {
  printStoragePrompt(options);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await readStorageTarget(rl);
  } finally {
    rl.close();
  }
}

function printStoragePrompt(options: AuthSecretStorageOptions): void {
  writeLine('BETTER_AUTH_SECRET is missing. MangoStudio generated a new strong secret.');
  writeLine(`1. .env (recommended for secrets): ${options.envPath}`);
  writeLine(`2. config.toml: ${options.tomlPath}`);
}

async function readStorageTarget(rl: {
  question(prompt: string): Promise<string>;
}): Promise<AuthSecretStorageTarget> {
  while (true) {
    const choice = parseStorageTarget(
      await rl.question('Where should MangoStudio store it? [1]: ')
    );
    if (choice) return choice;
    writeLine('Please choose 1 for .env or 2 for config.toml.');
  }
}

function parseStorageTarget(answer: string): AuthSecretStorageTarget | null {
  const normalized = answer.trim().toLowerCase();
  if (!normalized || normalized === '1' || normalized === '.env' || normalized === 'env') {
    return 'env';
  }
  if (normalized === '2' || normalized === 'toml' || normalized === 'config.toml') {
    return 'toml';
  }
  return null;
}

function persistGeneratedSecret(
  target: AuthSecretStorageTarget,
  secret: string,
  options: AuthSecretStorageOptions
): void {
  const path = target === 'env' ? options.envPath : options.tomlPath;
  try {
    if (target === 'env') persistEnvSecret(path, secret);
    if (target === 'toml') persistTomlSecret(path, secret);
  } catch (error) {
    throw new CliError(`Failed to write auth secret to ${path}: ${getErrorMessage(error)}`);
  }
}

function persistEnvSecret(filePath: string, secret: string): void {
  const current = readUtf8FileOrNull(realPathOrSelf(filePath)) ?? '';
  writeFileAtomic(filePath, upsertEnvValue(current, secret), { mode: SECRET_FILE_MODE });
}

function upsertEnvValue(content: string, secret: string): string {
  const entry = `BETTER_AUTH_SECRET="${secret}"`;
  if (!content.trim()) return `${entry}\n`;

  const lines = content.split(/\r?\n/);
  const replaced = replaceEnvSecretLine(lines, entry);
  if (!replaced) insertEnvSecretLine(lines, entry);
  return `${lines.join('\n').replace(/\n*$/, '')}\n`;
}

function replaceEnvSecretLine(lines: string[], entry: string): boolean {
  let replaced = false;
  for (const [index, line] of lines.entries()) {
    if (!/^\s*BETTER_AUTH_SECRET\s*=/.test(line)) continue;
    lines[index] = entry;
    replaced = true;
  }
  return replaced;
}

function insertEnvSecretLine(lines: string[], entry: string): void {
  if (lines.at(-1) === '') lines.splice(lines.length - 1, 0, entry);
  else lines.push(entry);
}

function persistTomlSecret(filePath: string, secret: string): void {
  const edits = [{ section: 'auth', key: 'secret', value: secret }];
  writeFileAtomic(filePath, editTomlFile(realPathOrSelf(filePath), edits), {
    mode: SECRET_FILE_MODE,
  });
}

function reportStoredSecret(
  target: AuthSecretStorageTarget,
  options: AuthSecretStorageOptions,
  log: (message: string) => void
): void {
  const path = target === 'env' ? options.envPath : options.tomlPath;
  log(`Saved generated BETTER_AUTH_SECRET to ${path}.`);
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
