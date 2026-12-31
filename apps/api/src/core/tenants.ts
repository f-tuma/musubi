import { EventEmitter } from "node:events";
import { config, logger } from "@musubi/config";
import {
  forgetCoreTenant, getCoreTenant, listCoreTenantsAwaitingDeletion, recordCoreTenant, releaseCoreTenant, setCoreTenantKey,
} from "@musubi/db";
import type { MusubiClient } from "@musubi/syncd-client";
import { decryptSecret, encryptSecret } from "../sync/crypto";
import { adminClient, answerOf, CoreError, tenantClient } from "./client";

/**
 * Each person's tenant in the core.
 *
 * Guarantees:
 * - A person has at most one tenant, however many requests need the first one at
 *   once. The unique `user_id` decides; a tenant that lost waits for deletion.
 * - A tenant that is no longer a person's is never handed out again. It stays
 *   recorded until the core confirms its deletion.
 * - Its key is stored sealed and appears in no log and no error.
 *
 * What it cannot do: a tenant whose creation the core finished without the
 * answer or its record arriving here (a crash or a cut connection in between)
 * stays in the core, empty and unnamed. The core offers no list to find it by.
 */
export type CoreTenant = { id: string; userID: string; client: MusubiClient };

type TenantRow = NonNullable<Awaited<ReturnType<typeof getCoreTenant>>>;

/** `ready`: the person has a tenant with a key. `ended`: they have none any more. */
export const tenantEvents = new EventEmitter<{ ready: [userID: string]; ended: [userID: string] }>();

/** An account's deletion waits this long for the core; the rest is repeated later. */
const DELETION_LIMIT_MS = 5_000;
/** The core asks Google about each watched calendar first, one after another. */
const LATE_DELETION_LIMIT_MS = 60_000;

function opened(row: TenantRow | undefined): CoreTenant | undefined {
  if (!row?.userID || !row.sealedKey) return undefined;
  return { id: row.tenantID, userID: row.userID, client: tenantClient(decryptSecret(row.sealedKey)) };
}

/** The person's tenant if they have one. Never creates it. */
export async function findCoreTenant(userID: string): Promise<CoreTenant | undefined> {
  return config.core ? opened(await getCoreTenant(userID)) : undefined;
}

const creating = new Map<string, Promise<CoreTenant>>();

/** The person's tenant, created on the first need. Fails with a `CoreError`. */
export function ensureCoreTenant(userID: string): Promise<CoreTenant> {
  let pending = creating.get(userID);
  if (!pending) {
    pending = findOrCreate(userID).finally(() => creating.delete(userID));
    creating.set(userID, pending);
  }
  return pending;
}

async function findOrCreate(userID: string): Promise<CoreTenant> {
  const admin = adminClient();
  let row = await getCoreTenant(userID);
  if (!row) {
    const { id } = await answerOf(admin.POST("/v1/admin/tenants"));
    if (!id) throw new CoreError("bad_answer", "a tenant without an id");
    row = await recordCoreTenant(id, userID);
    if (row?.tenantID !== id) await finishDeletion(id, DELETION_LIMIT_MS).catch(reportWaiting);
    if (!row) throw new CoreError("no_account");
  }
  const existing = opened(row);
  if (existing) return existing;
  // Only the first of two keys is stored; the other opens the same tenant and ends with it.
  const { key } = await answerOf(admin.POST("/v1/admin/tenants/{id}/keys", {
    params: { path: { id: row.tenantID } }, body: { scope: "admin" },
  }));
  if (!key) throw new CoreError("bad_answer", "a key without its text");
  const tenant = opened(await setCoreTenantKey(row.tenantID, encryptSecret(key)) ?? await getCoreTenant(userID));
  if (!tenant) throw new CoreError("no_account");
  tenantEvents.emit("ready", userID);
  return tenant;
}

/**
 * Before the account of a person is deleted: their tenant takes no more reads
 * or writes and the core is told to delete it. Never throws and returns within
 * a few seconds; a deletion the core has not confirmed stays recorded, counts
 * in `musubi_core_tenants_awaiting_deletion` and is repeated.
 */
export async function endCoreTenant(userID: string): Promise<void> {
  if (!config.core) return;
  try {
    const tenantID = await releaseCoreTenant(userID);
    if (!tenantID) return;
    tenantEvents.emit("ended", userID);
    await finishDeletion(tenantID, DELETION_LIMIT_MS);
  } catch (error) {
    reportWaiting(error);
  }
}

/** Repeats the deletions the core has not confirmed. One that fails does not stop the others. */
export async function deleteReleasedTenants(signal: AbortSignal): Promise<void> {
  for (const tenantID of await listCoreTenantsAwaitingDeletion()) {
    if (signal.aborted) return;
    try {
      await finishDeletion(tenantID, LATE_DELETION_LIMIT_MS, signal);
      logger.info("core.tenant_deleted_late", { tenantID });
    } catch (error) {
      if (signal.aborted) return;
      reportWaiting(error);
    }
  }
}

async function finishDeletion(tenantID: string, limitMs: number, signal?: AbortSignal) {
  try {
    await answerOf(adminClient(limitMs).DELETE("/v1/admin/tenants/{id}", { params: { path: { id: tenantID } }, signal }));
  } catch (error) {
    // Deleted by an earlier request whose answer did not arrive.
    if (!(error instanceof CoreError && error.status === 404)) throw error;
  }
  await forgetCoreTenant(tenantID);
}

function reportWaiting(error: unknown) {
  logger.warn("core.tenant_deletion_waiting", { error });
}
