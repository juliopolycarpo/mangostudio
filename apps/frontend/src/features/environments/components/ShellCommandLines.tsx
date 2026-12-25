/**
 * One step on another machine, printed for each shell that machine may have: a
 * POSIX line and a PowerShell line are not interchangeable.
 */

import type { RuntimeShellCommands } from '../runtime-command';
import { CopyLine } from './CopyLine';

interface ShellCommandLinesProps {
  readonly shells: readonly RuntimeShellCommands[];
  readonly command: (shell: RuntimeShellCommands) => string;
  /** What the step does. Omitted where the heading above it already says. */
  readonly label?: string;
  /** Marks the PowerShell line when the POSIX one stands above it. */
  readonly powerShellLabel: string;
}

export function ShellCommandLines({
  shells,
  command,
  label,
  powerShellLabel,
}: ShellCommandLinesProps) {
  return shells.map((shell, index) => (
    <CopyLine
      key={shell.shell}
      label={index === 0 ? label : powerShellLabel}
      value={command(shell)}
    />
  ));
}

interface ServiceInstallStepProps extends Omit<ShellCommandLinesProps, 'command'> {
  /** Says that the foreground command before this step has to be stopped first. */
  readonly hint: string;
}

/** The last step, which replaces the foreground `connect` or `serve` with a service. */
export function ServiceInstallStep({ shells, hint, ...labels }: ServiceInstallStepProps) {
  const installable = shells.filter(({ serviceInstall }) => serviceInstall !== undefined);
  if (installable.length === 0) return null;
  return (
    <>
      <p className="text-xs text-fg-muted">{hint}</p>
      <ShellCommandLines
        shells={installable}
        command={({ serviceInstall }) => serviceInstall ?? ''}
        {...labels}
      />
    </>
  );
}
