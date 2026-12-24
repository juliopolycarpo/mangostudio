import { Button } from '@/components/ui/Button';
import { Callout } from '@/components/ui/Callout';
import { useI18n } from '@/hooks/use-i18n';

interface TerminalListErrorProps {
  readonly onRetry: () => void;
  readonly retrying: boolean;
}

/**
 * Stands in for a list of terminals that could not be read, on `/terminal` and in
 * the rail. Not the empty state: shells may be running that the list cannot name.
 *
 * @example
 * <TerminalListError onRetry={() => void refetch()} retrying={isFetching} />
 */
export function TerminalListError({ onRetry, retrying }: TerminalListErrorProps) {
  const { t } = useI18n();
  return (
    <Callout
      tone="danger"
      role="alert"
      title={t.terminal.listFailed}
      action={
        <Button type="button" variant="secondary" size="sm" onClick={onRetry} loading={retrying}>
          {t.common.retry}
        </Button>
      }
    />
  );
}
