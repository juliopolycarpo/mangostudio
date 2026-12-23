/**
 * Jobs per page when a run's jobs of every attempt are listed. GitHub needs
 * about 0.1 s per job here and answers HTTP 502 after 10 s, every time, so 100 a
 * page fails on a run with several attempts however often it is retried.
 */
const JOBS_PER_PAGE = 30;

/**
 * API path that lists the jobs of all attempts of a workflow run.
 * @example api.list(workflowRunJobsPath('owner/repo', 42), 'jobs');
 */
export function workflowRunJobsPath(repository: string, runId: number): string {
  return `repos/${repository}/actions/runs/${runId}/jobs?filter=all&per_page=${JOBS_PER_PAGE}`;
}
