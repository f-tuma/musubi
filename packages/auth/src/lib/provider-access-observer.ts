/**
 * Lets the API withdraw Musubi's access at a provider when this package
 * removes provider accounts, without this package depending on the API.
 *
 * - `before` / `after`: around the deletion of a whole user. `before` runs
 *   while the account's rows still exist, `after` once they are gone.
 * - `removed`: provider accounts of a user who stays were deleted, with the
 *   rows as they were stored. It returns at once; the withdrawal runs behind
 *   the request that caused it and never fails it.
 *
 * All three must settle without throwing.
 */
export type RemovedProviderAccount = {
  providerId: string;
  accountId: string;
  refreshToken?: string | null;
  /** The note of which client issued the refresh token, where the row holds one. */
  refreshTokenIssuedTo?: string | null;
  accessToken?: string | null;
};
export type AccountDeletionObserver = {
  before(userID: string): Promise<void>;
  after(userID: string): Promise<void>;
  removed(accounts: RemovedProviderAccount[]): void;
};

let observer: AccountDeletionObserver | undefined;

export function observeAccountDeletion(next: AccountDeletionObserver) {
  observer = next;
}

export const accountDeletionObserver = (): AccountDeletionObserver | undefined => observer;
