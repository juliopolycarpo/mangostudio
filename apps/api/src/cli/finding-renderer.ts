/**
 * English rendering for structured runtime findings. The UI uses i18n; the CLI
 * uses the same English templates from shared messages so codes cannot drift.
 */

import type { RuntimeFinding, RuntimeHealth } from '@mangostudio/shared/environments';
import { findingTemplateParams } from '@mangostudio/shared/environments';
import {
  environmentDisplayNamesEn,
  environmentFindingTemplatesEn,
  environmentLtsLabelsEn,
} from '@mangostudio/shared/environments/finding-messages';

import type { CheckStatus } from './doctor-checks';

function formatMessage(template: string, params: Record<string, string> = {}): string {
  return template.replace(/\{(\w+)\}/g, (match, key: string) => params[key] ?? match);
}

/** The product name of a tool, or its id when this build does not know it. */
export function displayName(id: string): string {
  return (environmentDisplayNamesEn as Record<string, string | undefined>)[id] ?? id;
}

/** The English label of an LTS status code; undefined for a code this build does not know. */
function ltsLabel(status: string): string | undefined {
  return (environmentLtsLabelsEn as Record<string, string | undefined>)[status];
}

/**
 * A finding's params with English product names. An `ltsStatus` stays the status
 * code, since its words depend on the language it is shown in.
 */
export function findingParams(finding: RuntimeFinding): Record<string, string> {
  return findingTemplateParams(finding, (_param, id) => displayName(id));
}

/** Render one finding as a single English sentence for terminal output. */
export function renderFinding(finding: RuntimeFinding): string {
  const params = findingParams(finding);
  if (params.ltsStatus !== undefined) {
    const label = ltsLabel(params.ltsStatus);
    // An unknown status keeps its placeholder, as a missing param always has.
    if (label === undefined) delete params.ltsStatus;
    else params.ltsStatus = label;
  }

  const template = environmentFindingTemplatesEn[finding.code];
  return template ? formatMessage(template, params) : finding.code;
}

export function runtimeHealthToCheckStatus(health: RuntimeHealth): CheckStatus {
  switch (health) {
    case 'ok':
      return 'ok';
    case 'warn':
      return 'warn';
    case 'missing':
    case 'error':
      return 'fail';
    default:
      return 'fail';
  }
}
