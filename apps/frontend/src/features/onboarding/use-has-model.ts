import { useQuery } from '@tanstack/react-query';

import { catalogQueryOptions } from '@/hooks/use-model-catalog';

/**
 * Whether MangoStudio itself has a model to answer with; undefined until the catalog is read.
 *
 * Read here rather than by the route: a catalog that cannot be read is one of the things setup
 * exists to fix, so it must not stop the page from rendering. A failure reads as "no model",
 * which is what it means for the choice on offer. Setup has no bootstrap panel to retry
 * through, so a catalog that failed is asked for again whenever a step mounts.
 *
 * @example
 * const noModel = useHasModel() === false;
 */
export function useHasModel(): boolean | undefined {
  const catalog = useQuery({ ...catalogQueryOptions(), retryOnMount: true });
  return catalog.isPending ? undefined : (catalog.data?.textModels.length ?? 0) > 0;
}
