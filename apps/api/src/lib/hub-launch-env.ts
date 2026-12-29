/**
 * The variables that `serve -d`, a restart and a service unit set for the one hub they start.
 * They describe that process: programs it starts, such as a shell in which someone runs a
 * second hub, must not take its port, its log or its service unit for their own.
 */

/** Set in a service unit's environment; its value is the unit's name on that platform. */
export const HUB_SERVICE_UNIT_ENV = 'MANGOSTUDIO_SERVICE_UNIT';

/** Carries the pid a `__serve` child waits on before starting. */
export const RESTART_WAIT_PID_ENV = 'MANGO_RESTART_WAIT_PID';

/** The file a background hub's output goes to. */
export const HUB_LOG_FILE_ENV = 'MANGO_LOG_FILE';

const HUB_LAUNCH_ENV: ReadonlySet<string> = new Set([
  'API_HOST',
  'API_PORT',
  HUB_LOG_FILE_ENV,
  HUB_SERVICE_UNIT_ENV,
  RESTART_WAIT_PID_ENV,
]);

/**
 * `env` without what belongs to this hub's own launch.
 *
 * @example
 * spawn({ argv, env: withoutHubLaunchEnv(process.env) });
 */
export function withoutHubLaunchEnv(
  env: Readonly<Record<string, string | undefined>>
): Record<string, string | undefined> {
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => !HUB_LAUNCH_ENV.has(name.toUpperCase()))
  );
}
