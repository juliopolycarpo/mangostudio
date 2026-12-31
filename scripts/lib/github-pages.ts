import { IncompleteListing, malformedResponse, UnstableListing } from './github-retry';
import { isJsonRecord, requirePositiveSafeInteger } from './script-guards';

/**
 * The entries of a `gh api --paginate --slurp` answer: arrays, or with `key` the counted
 * collection of that name. Throws `IncompleteListing` or `UnstableListing` when the listing
 * moved while it was read, so a caller can read it again, and a plain error for a wrong shape.
 * @example parseGitHubPages('[{"total_count":1,"jobs":[{"id":7}]}]', 'repos/o/r/actions/runs/1/jobs', 'jobs');
 */
export function parseGitHubPages(text: string, path: string, key?: string): readonly unknown[] {
  const site = { request: `paginated GET ${path}` };
  let pages: unknown;
  try {
    pages = JSON.parse(text);
  } catch {
    throw malformedResponse(site, 'a JSON page collection', text);
  }
  if (!Array.isArray(pages) || pages.length === 0) {
    throw malformedResponse(site, 'a nonempty array of pages', text);
  }

  let total: number | undefined;
  const entries: unknown[] = [];
  for (const page of pages as unknown[]) {
    if (key === undefined) {
      if (!Array.isArray(page)) throw malformedResponse(site, 'an array on every page', page);
      entries.push(...(page as unknown[]));
      continue;
    }
    const values = isJsonRecord(page) ? page[key] : undefined;
    if (!isJsonRecord(page) || !Array.isArray(values)) {
      throw malformedResponse(site, `page.${key} array`, page);
    }
    const count = page.total_count;
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) {
      throw malformedResponse(site, 'page.total_count nonnegative safe integer', count);
    }
    if (total !== undefined && count !== total) {
      throw new UnstableListing(
        `Invalid ${site.request}; expected total_count ${total} on every page | received ${count}`
      );
    }
    total = count;
    entries.push(...(values as unknown[]));
  }
  if (total !== undefined && entries.length !== total) {
    throw new IncompleteListing(
      `Invalid ${site.request}; expected ${total} entries | received ${entries.length}`
    );
  }

  const seen = new Set<number>();
  for (const entry of entries) {
    if (!isJsonRecord(entry) || !('id' in entry)) continue;
    const id = requirePositiveSafeInteger(entry.id, 'paginated entry ID');
    // An entry shifting to the next page while the listing is being read shows up as a repeat.
    if (seen.has(id)) {
      throw new UnstableListing(
        `Invalid ${site.request}; expected every entry once | received entry ID ${id} twice`
      );
    }
    seen.add(id);
  }
  return entries;
}
