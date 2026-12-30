import { ApiErrorResponseSchema, ERROR_CODES } from '@mangostudio/shared/errors';
import {
  MACHINE_LOG_TAIL_MAX,
  MachineActionResponseSchema,
  MachineConfigWriteBodySchema,
  MachineConfigWriteResponseSchema,
  MachineDoctorReportSchema,
  type MachineDoctorSection,
  MachineDoctorSectionSchema,
  MachineLogTailSchema,
  MachineServiceBodySchema,
  MachineStatusSchema,
} from '@mangostudio/shared/machine';
import { MachineUpdateStatusSchema, MachineUpgradeBodySchema } from '@mangostudio/shared/updates';
import { Elysia, status, t } from 'elysia';
import Value from 'typebox/value';

import type { ClientIpPolicy } from '../../../lib/client-ip';
import { getConfig } from '../../../lib/config';
import { sseResponse } from '../../../lib/sse-stream';
import { requireAuth } from '../../../plugins/auth-middleware';
import { guardClientIp } from '../../../plugins/guard-client-ip';
import {
  MachineActionBlockedError,
  MachineActionUnavailableError,
  type MachineService,
  machineService,
  UpgradeUnavailableError,
} from '../application/machine-service';

function mapMachineError(error: unknown) {
  if (error instanceof MachineActionBlockedError) {
    return status(403, {
      error: error.message,
      code: ERROR_CODES.PERMISSION_DENIED,
      details: { reasons: error.guard.reasons.join(',') },
    });
  }
  if (error instanceof MachineActionUnavailableError) {
    return status(409, {
      error: error.message,
      code: ERROR_CODES.UNSUPPORTED,
      details: { reason: error.reason, command: error.command },
    });
  }
  if (error instanceof UpgradeUnavailableError) {
    return status(409, {
      error: error.message,
      code: ERROR_CODES.UNSUPPORTED,
      details: { reason: error.reason, command: error.command },
    });
  }
  throw error;
}

/** Every status `mapMachineError` can answer; each route that calls it declares the same set. */
const MACHINE_ERRORS = {
  403: ApiErrorResponseSchema,
  409: ApiErrorResponseSchema,
};

/** Comma-separated section names, each one the schema knows; null when any is not. */
export function parseDoctorSections(raw: string | undefined): MachineDoctorSection[] | null {
  if (!raw?.trim()) return [];
  const sections: MachineDoctorSection[] = [];
  for (const entry of raw.split(',')) {
    const name = entry.trim();
    if (!name) continue;
    if (!Value.Check(MachineDoctorSectionSchema, name)) return null;
    sections.push(name);
  }
  return sections;
}

export function createMachineRoutes(
  service: MachineService = machineService,
  policy: () => ClientIpPolicy = () => getConfig().security
) {
  return new Elysia()
    .use(requireAuth)
    .use(guardClientIp(policy))
    .get('/machine/status', { response: { 200: MachineStatusSchema } }, ({ guardClientIp }) =>
      service.status({ clientIp: guardClientIp })
    )
    .get('/machine/update', { response: { 200: MachineUpdateStatusSchema } }, ({ guardClientIp }) =>
      service.update({ clientIp: guardClientIp })
    )
    .get(
      '/machine/doctor',
      {
        query: t.Object({ sections: t.Optional(t.String({ maxLength: 256 })) }),
        response: { 200: MachineDoctorReportSchema, 422: ApiErrorResponseSchema },
      },
      async ({ query, user }) => {
        const sections = parseDoctorSections(query.sections);
        if (sections === null) {
          return status(422, {
            error: `Unknown doctor section in "${query.sections}". Expected environments or library.`,
            code: ERROR_CODES.VALIDATION,
          });
        }
        // Scoped to the signed-in account: the rows name MCP servers and
        // connectors, which are per-user rather than per-machine.
        return await service.doctor(sections, user?.id);
      }
    )
    .get(
      '/machine/logs',
      {
        query: t.Object({
          tail: t.Optional(t.Numeric({ minimum: 1, maximum: MACHINE_LOG_TAIL_MAX })),
        }),
        response: { 200: MachineLogTailSchema, ...MACHINE_ERRORS },
      },
      async ({ query, guardClientIp, authenticationMethod }) => {
        // The log is raw and about every account, and a key speaks for one. The
        // loopback check does not cover this: scripts with a key run there.
        if (authenticationMethod === 'api-key') {
          return status(403, {
            error: 'API keys cannot read the hub log',
            code: ERROR_CODES.API_KEY_SCOPE_FORBIDDEN,
          });
        }
        try {
          return await service.logs(query.tail ?? 0, { clientIp: guardClientIp });
        } catch (error) {
          return mapMachineError(error);
        }
      }
    )
    .post(
      '/machine/restart',
      {
        response: {
          202: MachineActionResponseSchema,
          ...MACHINE_ERRORS,
        },
      },
      async ({ guardClientIp, set }) => {
        try {
          const response = await service.restart({ clientIp: guardClientIp });
          set.status = 202;
          return response;
        } catch (error) {
          return mapMachineError(error);
        }
      }
    )
    .post(
      '/machine/service',
      {
        body: MachineServiceBodySchema,
        response: {
          202: MachineActionResponseSchema,
          ...MACHINE_ERRORS,
        },
      },
      async ({ body, guardClientIp, set }) => {
        try {
          const response = await service.service(body.action, { clientIp: guardClientIp });
          set.status = 202;
          return response;
        } catch (error) {
          return mapMachineError(error);
        }
      }
    )
    .post(
      '/machine/config',
      {
        body: MachineConfigWriteBodySchema,
        response: {
          200: MachineConfigWriteResponseSchema,
          ...MACHINE_ERRORS,
        },
      },
      async ({ body, guardClientIp }) => {
        try {
          return await service.writeConfig(body, { clientIp: guardClientIp });
        } catch (error) {
          return mapMachineError(error);
        }
      }
    )
    .post(
      '/machine/upgrade',
      {
        body: MachineUpgradeBodySchema,
        response: MACHINE_ERRORS,
      },
      async ({ body, guardClientIp }) => {
        try {
          const source = await service.upgrade(body, { clientIp: guardClientIp });
          return sseResponse(source, 'Upgrade stream failed.');
        } catch (error) {
          return mapMachineError(error);
        }
      }
    );
}

export const machineRoutes = createMachineRoutes();
