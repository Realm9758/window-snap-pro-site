import type { NextApiRequest, NextApiResponse } from "next";
import {
  countActivations,
  getActivationByDevice,
  getLicenseByKey,
  upsertActivation,
} from "../../../lib/db";
import { normalizeLicenseKey, isValidLicenseKeyFormat } from "../../../lib/license";
import { checkRateLimit } from "../../../lib/rateLimit";

/**
 * Statuses the app is told about by name. Each has its own message in the app.
 *
 * Anything else on a licence that is switched off is reported as "inactive".
 * The admin Revoke action writes "revoked", which shipped builds do not know:
 * they treat an unknown status as "no verdict" and keep Pro on, so a revoked
 * key went on working on every Mac that already had it. "inactive" is a word
 * every build understands.
 */
const NAMED_OFF_STATUSES = ["past_due", "canceled", "refunded", "disputed"];

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== "POST") return res.status(405).end();

  // Rate limit: 20 requests / minute per IP
  const ip = (req.headers["x-forwarded-for"] as string)?.split(",")[0] ?? req.socket.remoteAddress ?? "unknown";
  const rl = checkRateLimit(`validate:${ip}`, 20, 60_000);
  if (!rl.allowed) {
    return res.status(429).json({
      valid: false,
      status: "rate_limited",
      message: "Too many requests. Please try again shortly.",
    });
  }

  // app_version and os_version are optional and always will be: every build
  // shipped before they existed omits them, and those licence checks must keep
  // working exactly as they did.
  const { license_key, device_id, device_name, app_version, os_version } = (req.body ?? {}) as {
    license_key?: string;
    device_id?: string;
    device_name?: string;
    app_version?: string;
    os_version?: string;
  };

  // Short, bounded strings only. These are displayed in the admin dashboard and
  // grouped on, so a long or odd value is worth dropping rather than storing.
  const clean = (v: unknown): string | null =>
    typeof v === "string" && /^[\w. ()-]{1,32}$/.test(v.trim()) ? v.trim() : null;

  // Normalise and validate format
  const normalized = normalizeLicenseKey(typeof license_key === "string" ? license_key : "");
  if (!isValidLicenseKeyFormat(normalized)) {
    return res.status(422).json({
      valid: false,
      status: "invalid_format",
      message: "Invalid license key format. Keys look like RDK-XXXX-XXXX-XXXX.",
    });
  }

  try {
    const license = await getLicenseByKey(normalized);

    if (!license) {
      return res.status(404).json({
        valid: false,
        status: "not_found",
        message: "This license key could not be verified. Please check and try again.",
      });
    }

    if (!license.active || !["active", "trialing"].includes(license.subscription_status)) {
      const status = NAMED_OFF_STATUSES.includes(license.subscription_status)
        ? license.subscription_status
        : "inactive";
      return res.status(402).json({
        valid: false,
        status,
        // Redock is a one-time purchase now; "subscription" in these messages
        // read as a bait-and-switch to lifetime buyers. The statuses themselves
        // stay, since legacy subscription-era licences still resolve here.
        message:
          status === "past_due"
            ? "The payment for this licence didn't go through. Please update your payment method."
            : status === "canceled"
            ? "This licence has been cancelled."
            : "This licence is not active. Visit the Manage License page for details.",
      });
    }

    // Seats in use, counted from the activation rows. Without a device id the
    // check is a plain "is this key good" and no seat is touched.
    let seatsUsed = license.activation_count;

    if (typeof device_id === "string" && device_id.trim() && device_id.length <= 128) {
      const deviceId = device_id.trim();
      const existingActivation = await getActivationByDevice(license.id, deviceId);

      if (!existingActivation && (await countActivations(license.id)) >= license.max_activations) {
        return res.status(403).json({
          valid: false,
          status: "max_activations",
          message: `This license is activated on the maximum number of devices (${license.max_activations}). Deactivate a device to continue.`,
        });
      }

      const name = typeof device_name === "string" && device_name.trim()
        ? device_name.trim().slice(0, 128)
        : "Unknown Mac";

      // The count returned here includes this Mac. It used to come from the
      // licence row read before the activation was written, so the first Mac
      // was told "0 of 3".
      seatsUsed = await upsertActivation(license.id, deviceId, name, {
        appVersion: clean(app_version),
        osVersion:  clean(os_version),
      });
    }

    return res.status(200).json({
      valid: true,
      plan: license.product_tier,
      status: license.subscription_status,
      expires_at: license.current_period_end,
      max_activations: license.max_activations,
      activation_count: seatsUsed,
    });
  } catch (err) {
    // The database did not answer. This says nothing about the licence, and
    // the status must make that plain: the app only switches Pro off on a
    // verdict it recognises, and "server_error" is not one.
    console.error("[license/validate]", err instanceof Error ? err.message : err);
    return res.status(503).json({
      valid: false,
      status: "server_error",
      message: "The licence server is having trouble. Your licence is unaffected. Please try again shortly.",
    });
  }
}
