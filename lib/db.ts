import { createClient } from "@supabase/supabase-js";

if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
  throw new Error("Missing Supabase environment variables");
}

export const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY,
  { auth: { persistSession: false } }
);

// ─── Types ────────────────────────────────────────────────────────────────────

export interface License {
  id: string;
  email: string;
  license_key: string;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  stripe_price_id: string | null;
  stripe_checkout_session_id: string | null;
  subscription_status: string;
  product_tier: string;
  created_at: string;
  updated_at: string;
  current_period_end: string | null;
  cancel_at_period_end: boolean;
  last_validated_at: string | null;
  activation_count: number;
  max_activations: number;
  active: boolean;
  /** Minor units (1999 = £19.99). Null for manual and pre-tracking licences. */
  amount_total: number | null;
  currency: string | null;
}

export type LicenseInsert = Omit<License, "id" | "created_at" | "updated_at">;

export interface LicenseActivation {
  id: string;
  license_id: string;
  device_id: string | null;
  device_name: string | null;
  activated_at: string;
  last_seen_at: string;
  app_version: string | null;
  os_version: string | null;
}

// ─── Queries ─────────────────────────────────────────────────────────────────
//
// Every lookup here throws when the database fails and returns null only when
// the row is genuinely absent.
//
// They used to call `.single()` and discard the error, so "the database did not
// answer" and "there is no such licence" both came back as null. The validate
// route turned that null into a 404 `not_found`, which the app treats as proof
// the licence is gone: a paused project or a bad service key would have told
// every paying customer's Mac that its licence did not exist, and two daily
// checks later switched Pro off for all of them. The two cases must never look
// alike again.

/** Throws on a database error; returns the row, or null when there is none. */
function rowOrNull<T>(label: string, result: { data: T | null; error: { message: string } | null }): T | null {
  if (result.error) throw new Error(`${label}: ${result.error.message}`);
  return result.data ?? null;
}

export async function getLicenseByKey(licenseKey: string): Promise<License | null> {
  return rowOrNull("getLicenseByKey", await supabase
    .from("licenses")
    .select("*")
    .eq("license_key", licenseKey)
    .maybeSingle());
}

export async function getLicenseById(id: string): Promise<License | null> {
  return rowOrNull("getLicenseById", await supabase
    .from("licenses")
    .select("*")
    .eq("id", id)
    .maybeSingle());
}

export async function getLicenseByEmail(email: string): Promise<License | null> {
  return rowOrNull("getLicenseByEmail", await supabase
    .from("licenses")
    .select("*")
    .eq("email", email.toLowerCase().trim())
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle());
}

export async function getLicenseBySessionId(sessionId: string): Promise<License | null> {
  return rowOrNull("getLicenseBySessionId", await supabase
    .from("licenses")
    .select("*")
    .eq("stripe_checkout_session_id", sessionId)
    .maybeSingle());
}

export async function getLicenseBySubscriptionId(subscriptionId: string): Promise<License | null> {
  return rowOrNull("getLicenseBySubscriptionId", await supabase
    .from("licenses")
    .select("*")
    .eq("stripe_subscription_id", subscriptionId)
    .maybeSingle());
}

/**
 * Lifetime licences have no subscription id, so refunds and disputes have to be
 * matched on the Stripe customer instead. Newest first — a customer who bought
 * twice should have their most recent licence acted on.
 */
export async function getLicenseByCustomerId(customerId: string): Promise<License | null> {
  return rowOrNull("getLicenseByCustomerId", await supabase
    .from("licenses")
    .select("*")
    .eq("stripe_customer_id", customerId)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle());
}

export async function createLicense(data: Partial<LicenseInsert>): Promise<License | null> {
  const { data: created, error } = await supabase
    .from("licenses")
    .insert([{ ...data, updated_at: new Date().toISOString() }])
    .select()
    .single();
  if (error) {
    console.error("[db] createLicense error:", error);
    return null;
  }
  return created;
}

/** Throws if the write fails, so a webhook that could not revoke gets retried. */
export async function updateLicense(id: string, updates: Partial<License>): Promise<void> {
  const { error } = await supabase
    .from("licenses")
    .update({ ...updates, updated_at: new Date().toISOString() })
    .eq("id", id);
  if (error) throw new Error(`updateLicense: ${error.message}`);
}

export async function updateLicenseBySubscriptionId(
  subscriptionId: string,
  updates: Partial<License>
): Promise<void> {
  const { error } = await supabase
    .from("licenses")
    .update({ ...updates, updated_at: new Date().toISOString() })
    .eq("stripe_subscription_id", subscriptionId);
  if (error) throw new Error(`updateLicenseBySubscriptionId: ${error.message}`);
}

// ─── Activations ─────────────────────────────────────────────────────────────

export async function getActivationByDevice(
  licenseId: string,
  deviceId: string
): Promise<LicenseActivation | null> {
  return rowOrNull("getActivationByDevice", await supabase
    .from("license_activations")
    .select("*")
    .eq("license_id", licenseId)
    .eq("device_id", deviceId)
    .maybeSingle());
}

/**
 * How many Macs hold a seat on this licence: the activation rows, counted.
 *
 * The seat limit used to be judged against `licenses.activation_count`, a
 * counter bumped after each insert. It was bumped even when the insert lost a
 * race on the unique constraint, so two first checks from one Mac at the same
 * moment (a double-clicked activation link) spent two seats, and nothing ever
 * brought the number back down. The rows are the truth; the column is now only
 * a copy of this count, kept for the admin pages that display it.
 */
export async function countActivations(licenseId: string): Promise<number> {
  const { count, error } = await supabase
    .from("license_activations")
    .select("id", { count: "exact", head: true })
    .eq("license_id", licenseId);
  if (error) throw new Error(`countActivations: ${error.message}`);
  return count ?? 0;
}

/** Writes the real seat count back to the licence row and returns it. */
async function syncActivationCount(licenseId: string, extra: Partial<License> = {}): Promise<number> {
  const used = await countActivations(licenseId);
  const now = new Date().toISOString();
  const { error } = await supabase
    .from("licenses")
    .update({ activation_count: used, updated_at: now, ...extra })
    .eq("id", licenseId);
  if (error) throw new Error(`syncActivationCount: ${error.message}`);
  return used;
}

/**
 * Gives this Mac's seat back. Returns the number of seats still in use.
 * Removing a Mac that holds no seat is not an error: the result is the same.
 */
export async function removeActivation(licenseId: string, deviceId: string): Promise<number> {
  const { error } = await supabase
    .from("license_activations")
    .delete()
    .eq("license_id", licenseId)
    .eq("device_id", deviceId);
  if (error) throw new Error(`removeActivation: ${error.message}`);
  return syncActivationCount(licenseId);
}

/** Records a licence check from a Mac. Returns the number of seats in use. */
export async function upsertActivation(
  licenseId: string,
  deviceId: string,
  deviceName: string,
  versions: { appVersion?: string | null; osVersion?: string | null } = {}
): Promise<number> {
  const now = new Date().toISOString();
  const existing = await getActivationByDevice(licenseId, deviceId);

  // Only overwrite a version we were actually told about. An older build sends
  // nothing, and letting that null out what a newer build already reported
  // would make the adoption numbers decay towards "unknown" every time an old
  // copy checked in.
  const versionFields: Record<string, string> = {};
  if (versions.appVersion) versionFields.app_version = versions.appVersion;
  if (versions.osVersion)  versionFields.os_version  = versions.osVersion;

  if (existing) {
    const { error } = await supabase
      .from("license_activations")
      .update({ last_seen_at: now, device_name: deviceName, ...versionFields })
      .eq("id", existing.id);
    if (error) throw new Error(`upsertActivation update: ${error.message}`);
  } else {
    const { error } = await supabase.from("license_activations").insert([
      {
        license_id: licenseId,
        device_id: deviceId,
        device_name: deviceName,
        last_seen_at: now,
        ...versionFields,
      },
    ]);
    // 23505 is the unique constraint on (license_id, device_id): another
    // request from the same Mac inserted the row a moment earlier. That Mac
    // has its seat either way, so it is not a failure.
    if (error && error.code !== "23505") throw new Error(`upsertActivation insert: ${error.message}`);
  }

  return syncActivationCount(licenseId, { last_validated_at: now });
}
