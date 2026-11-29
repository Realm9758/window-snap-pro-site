import type { NextApiRequest, NextApiResponse } from "next";
import { getLicenseByKey, removeActivation } from "../../../lib/db";
import { normalizeLicenseKey, isValidLicenseKeyFormat } from "../../../lib/license";
import { checkRateLimit } from "../../../lib/rateLimit";
import { clientIp } from "../../../lib/auth-server";

/**
 * POST /api/license/deactivate  { license_key, device_id }
 *
 * Gives one Mac's seat back. The app calls this from "Deactivate on This Mac".
 *
 * Until this existed, deactivating only cleared the key on that Mac. The seat
 * stayed taken on the server for ever, so somebody who replaced their Mac three
 * times was locked out of a licence they had paid for, and the only way back
 * was an email asking the owner to reset it by hand.
 *
 * Holding the key and naming the device is the whole credential. That is the
 * same thing `validate` asks for when it takes a seat, so giving one back needs
 * nothing stronger.
 */
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== "POST") return res.status(405).end();

  if (!checkRateLimit(`deactivate:${clientIp(req)}`, 10, 60_000).allowed) {
    return res.status(429).json({ ok: false, status: "rate_limited" });
  }

  const { license_key, device_id } = (req.body ?? {}) as { license_key?: unknown; device_id?: unknown };

  const normalized = normalizeLicenseKey(typeof license_key === "string" ? license_key : "");
  if (!isValidLicenseKeyFormat(normalized)) {
    return res.status(422).json({ ok: false, status: "invalid_format" });
  }
  if (typeof device_id !== "string" || !device_id.trim() || device_id.length > 128) {
    return res.status(422).json({ ok: false, status: "invalid_device" });
  }

  try {
    const license = await getLicenseByKey(normalized);
    if (!license) return res.status(404).json({ ok: false, status: "not_found" });

    const seatsUsed = await removeActivation(license.id, device_id.trim());
    return res.status(200).json({
      ok: true,
      activation_count: seatsUsed,
      max_activations: license.max_activations,
    });
  } catch (err) {
    console.error("[license/deactivate]", err instanceof Error ? err.message : err);
    return res.status(503).json({ ok: false, status: "server_error" });
  }
}
