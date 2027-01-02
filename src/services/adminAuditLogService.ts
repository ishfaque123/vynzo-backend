import { prisma } from '../config/prisma';

export type AdminAuditLogInput = {
  adminId: string;
  adminUsername?: string;
  action: string;
  targetUserId?: string;
  targetUsername?: string;
  details?: string;
  ipAddress?: string;
};

function clean(value: unknown, max: number) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : undefined;
}

export async function logAdminActionStrict(input: AdminAuditLogInput, client: any = prisma) {
    await client.adminAuditLog.create({
      data: {
        adminId: input.adminId,
        adminUsername: clean(input.adminUsername, 64),
        action: clean(input.action, 64) || 'unknown',
        targetUserId: clean(input.targetUserId, 191),
        targetUsername: clean(input.targetUsername, 64),
        details: clean(input.details, 1000),
        ipAddress: clean(input.ipAddress, 64),
      },
    });
}

// Best-effort variant for denied-attempt logging only. Impersonation
// start/stop use the strict variant inside a transaction and fail closed.
export async function logAdminAction(input: AdminAuditLogInput) {
  try {
    await logAdminActionStrict(input);
  } catch (error) {
    console.error('Failed to persist admin audit log', error);
  }
}
