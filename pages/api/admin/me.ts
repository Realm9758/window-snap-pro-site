import type { NextApiRequest, NextApiResponse } from "next";
import { adminEnvError, verifyAdmin } from "../../../lib/admin";

/**
 * Answers one question: is the caller the admin?
 *
 * The admin frame used to ask this by calling /api/admin/stats, which ran every
 * dashboard query just to read the status code. That doubled the work on the
 * Overview and made the Licences and Customers pages wait on numbers they never
 * show. This route does the identity check and nothing else.
 */
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  try {
    if (req.method !== "GET") return res.status(405).end();

    const envError = adminEnvError();
    if (envError) return res.status(500).json({ error: envError });

    const adminEmail = await verifyAdmin(req);
    if (!adminEmail) return res.status(403).json({ error: "Forbidden" });

    res.setHeader("Cache-Control", "no-store");
    return res.status(200).json({ ok: true });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "Internal server error";
    console.error("[admin/me]", message);
    return res.status(500).json({ error: message });
  }
}
