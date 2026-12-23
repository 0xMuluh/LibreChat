/** The dates that take an account out of use: its deletion fence and the day it was switched off. */
type AccountDates = {
  agentTriggerDeletionStartedAt?: Date | null;
  deactivatedAt?: Date | null;
};

export type AccountState = 'active' | 'deleting' | 'deactivated' | 'missing';

type DeletionFilter = { agentTriggerDeletionStartedAt: { $exists: false } };

/** Matches the accounts that are not being deleted, switched-off ones included. */
export const presentAccountFilter = (): DeletionFilter => ({
  agentTriggerDeletionStartedAt: { $exists: false },
});

/** Matches the accounts something may run as: not being deleted and not switched off. */
export const activeAccountFilter = (): DeletionFilter & { deactivatedAt: null } => ({
  ...presentAccountFilter(),
  /** `null` also matches an account that never had the date. */
  deactivatedAt: null,
});

/**
 * The state of an account from a document read with both dates. `deactivatedAt` is an ordinary
 * field: a projection that lists fields has to name it, and every other read returns it.
 */
export function accountState(user: AccountDates | null | undefined): AccountState {
  if (!user) {
    return 'missing';
  }
  if (user.agentTriggerDeletionStartedAt != null) {
    return 'deleting';
  }
  return user.deactivatedAt != null ? 'deactivated' : 'active';
}

/** Whether something may run as this account; the document must carry both dates. */
export const isAccountActive = (user: AccountDates): boolean => accountState(user) === 'active';
