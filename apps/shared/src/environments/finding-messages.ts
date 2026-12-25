/**
 * English environment finding templates for non-React consumers (CLI).
 * Sourced from the shared i18n dictionary so UI and CLI stay aligned. Its own
 * subpath, kept out of the `environments` barrel: the browser imports that
 * barrel, and these strings must reach it only through the Environments chunk.
 */

import { messages as coreEn } from '../i18n/en';
import { messages } from '../i18n/en-environments';

export const environmentFindingTemplatesEn = messages.environments.findings;
export const environmentDisplayNamesEn = coreEn.environments.names;
export const environmentLtsLabelsEn = messages.environments.lts;
