import type {
  ProviderObservabilityLogsResponse,
  ProviderObservabilityMetricsResponse,
} from '@mangostudio/shared/observability';
import { Elysia } from 'elysia';

import { requireAuth } from '../../../plugins/auth-middleware';
import {
  getProviderObservabilityLogs,
  getProviderObservabilityMetrics,
} from '../../../services/providers/core/provider-observability';

export const observabilityRoutes = new Elysia()
  .use(requireAuth)

  .get('/metrics', ({ user }): ProviderObservabilityMetricsResponse => {
    return getProviderObservabilityMetrics(user?.id ?? '');
  })

  .get('/logs', (): ProviderObservabilityLogsResponse => {
    return getProviderObservabilityLogs();
  });
