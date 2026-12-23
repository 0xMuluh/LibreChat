import { activeAccountFilter, presentAccountFilter } from '~/utils/account';
import { responseScopeKeys, isResponseScopeClosed } from '../responseScope';
import { getTenantId, SYSTEM_TENANT_ID } from '~/config/tenantContext';
import { createResponseScopeModel } from '~/models/responseScope';
import { createUserModel } from '~/models/user';

export function tenant(): string | undefined {
  const id = getTenantId();
  if (id === SYSTEM_TENANT_ID) throw new TypeError('Discord application requires tenant scope');
  return id || undefined;
}

async function matches(
  db: typeof import('mongoose'),
  userId: string,
  tenantId: string | undefined,
  state: ReturnType<typeof presentAccountFilter>,
): Promise<boolean> {
  if (!db.isValidObjectId(userId)) return false;
  const [user, closed] = await Promise.all([
    createUserModel(db)
      .exists({
        _id: userId,
        tenantId: tenantId ?? { $in: [null, ''] },
        ...state,
      })
      .read('primary'),
    isResponseScopeClosed(db, { userId, tenantId }, ''),
  ]);
  return user != null && !closed;
}

/** Whether a person may act now, as a manager or a linked member. A switched-off one may not. */
export const active = (
  db: typeof import('mongoose'),
  userId: string,
  tenantId?: string,
): Promise<boolean> => matches(db, userId, tenantId, activeAccountFilter());

/**
 * Whether what a person set up for others still stands: an application, a server or a channel
 * binding. It does while the account is switched off, so the bot keeps answering their colleagues
 * and another manager can take it over. Account deletion ends it.
 */
export const present = (
  db: typeof import('mongoose'),
  userId: string,
  tenantId?: string,
): Promise<boolean> => matches(db, userId, tenantId, presentAccountFilter());

/** Return the actual tenant of each `present` owner. An application must match both values. */
export async function presentDiscordOwners(
  db: typeof import('mongoose'),
  owners: { createdBy: string; tenantId?: string }[],
): Promise<Map<string, string | undefined>> {
  const valid = owners.filter(({ createdBy }) => db.isValidObjectId(createdBy));
  if (!valid.length) return new Map();
  const keys = new Map(
    valid.map(({ createdBy, tenantId }) => {
      const partition = tenantId || undefined;
      return [
        JSON.stringify([createdBy, partition]),
        responseScopeKeys({ userId: createdBy, tenantId: partition }, ''),
      ] as const;
    }),
  );
  const [users, closed] = await Promise.all([
    createUserModel(db)
      .find({
        _id: { $in: valid.map((row) => row.createdBy) },
        ...presentAccountFilter(),
      })
      .select('_id tenantId')
      .read('primary')
      .lean(),
    createResponseScopeModel(db)
      .find({
        _id: { $in: [...keys.values()].flat() },
        $or: [{ closed: true }, { expiredAt: { $lte: new Date() } }],
      })
      .select('_id')
      .read('primary')
      .lean(),
  ]);
  const denied = new Set(closed.map((row) => row._id));
  const active = new Map<string, string | undefined>();
  for (const user of users) {
    const id = String(user._id);
    const partition = user.tenantId || undefined;
    const checks = keys.get(JSON.stringify([id, partition]));
    if (checks && checks.every((key) => !denied.has(key))) active.set(id, partition);
  }
  return active;
}
