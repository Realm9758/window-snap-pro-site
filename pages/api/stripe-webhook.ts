import type { NextApiRequest, NextApiResponse } from "next";
import type { IncomingMessage } from "http";
import type Stripe from "stripe";
import { stripe } from "../../lib/stripe";
import {
  createLicense,
  getLicenseByCustomerId,
  getLicenseBySessionId,
  getLicenseBySubscriptionId,
  updateLicense,
  updateLicenseBySubscriptionId,
} from "../../lib/db";
import { generateLicenseKey } from "../../lib/license";
import { sendLicenseEmail } from "../../lib/email";

// Disable body parsing — Stripe needs the raw body for signature verification
export const config = { api: { bodyParser: false } };

/**
 * The endpoint is public — the signature is checked after the body is read, so
 * anyone can make this function buffer bytes. Without a ceiling a single
 * request can stream until the instance runs out of memory. Real Stripe events
 * are a few KB; 1 MB is far above the largest and far below dangerous.
 */
const MAX_BODY_BYTES = 1_048_576;

async function getRawBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;

    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== "POST") return res.status(405).end();

  const sig = req.headers["stripe-signature"] as string;
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET!;

  let event: Stripe.Event;
  try {
    const rawBody = await getRawBody(req);
    event = stripe.webhooks.constructEvent(rawBody, sig, webhookSecret);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "Webhook signature verification failed";
    console.error("[webhook] signature error:", msg);
    return res.status(400).send(`Webhook Error: ${msg}`);
  }

  try {
    switch (event.type) {
      // ── Checkout completed → create license + send email ──────────────────
      //
      // Handles BOTH modes. `payment` is the current one-time £4.99 licence;
      // `subscription` is kept so historical subscribers still resolve. The old
      // code bailed out unless mode was "subscription", which meant a one-time
      // checkout completed, took the money, and never issued a key.
      case "checkout.session.completed": {
        const session = event.data.object as Stripe.Checkout.Session;
        if (session.mode !== "payment" && session.mode !== "subscription") break;

        // This Stripe account also sells Floodtide and other products, and
        // Stripe sends every completed checkout to every endpoint subscribed
        // to the event. Without this check a Floodtide purchase minted a
        // Redock licence and emailed the buyer a key for an app they did not
        // buy. Redock's own checkout stamps this metadata on every session.
        if (session.metadata?.product !== "window_snap_pro") {
          console.log("[webhook] ignoring checkout for another product:", session.id);
          break;
        }

        // A one-time payment can complete as unpaid (e.g. delayed methods).
        if (session.payment_status === "unpaid") {
          console.warn("[webhook] session unpaid, skipping:", session.id);
          break;
        }

        // Stripe retries on any non-2xx and can deliver duplicates. Without this
        // guard a retry either creates a second licence or trips the UNIQUE
        // constraint and silently sends no email.
        const existing = await getLicenseBySessionId(session.id);
        if (existing) {
          console.log("[webhook] session already provisioned:", session.id);
          break;
        }

        const email = session.customer_details?.email ?? (session.customer_email as string);
        if (!email) {
          console.error("[webhook] No email found on session", session.id);
          break;
        }

        const isLifetime = session.mode === "payment";
        const licenseKey = generateLicenseKey();

        const created = await createLicense({
          email: email.toLowerCase().trim(),
          license_key: licenseKey,
          stripe_customer_id: (session.customer as string) ?? null,
          // Null for lifetime. The column is UNIQUE, but Postgres permits many
          // NULLs, so every lifetime licence coexists happily.
          stripe_subscription_id: isLifetime ? null : (session.subscription as string),
          stripe_price_id: await priceIdFromSession(session),
          stripe_checkout_session_id: session.id,
          // The macOS app treats "active" (or "trialing") plus active=true as a
          // valid licence; lifetime simply never leaves that state.
          subscription_status: "active",
          product_tier: isLifetime ? "pro_lifetime" : "pro",
          active: true,
          activation_count: 0,
          max_activations: 3,
          cancel_at_period_end: false,
          // No renewal date for a lifetime licence — the app hides the
          // "Renews" row when this is null.
          current_period_end: null,
          last_validated_at: null,
          // What was actually paid, recorded here so the dashboard never has to
          // ask Stripe to total up revenue. Promotion codes are enabled on
          // checkout, so this is the discounted amount, not the list price.
          amount_total: session.amount_total ?? null,
          currency: session.currency ?? null,
        });

        // Thrown, not skipped: the buyer has been charged, so this event must
        // be delivered again until the licence exists. The catch below answers
        // 500 for it and Stripe retries for up to three days. The session-id
        // guard above makes a retry after a late success harmless.
        if (!created) {
          throw new Error(`createLicense failed for session ${session.id}`);
        }

        // Awaited. A serverless function can be frozen the moment the response
        // is sent, and an email still in flight at that point is simply lost
        // while the success page tells the buyer it is on its way. A failed
        // send is logged and not retried through Stripe: the licence exists
        // and the success page shows the key.
        try {
          await sendLicenseEmail(email, licenseKey, created.id);
        } catch (e) {
          console.error("[webhook] sendLicenseEmail error:", e);
        }
        break;
      }

      // ── Refund / dispute on a one-time purchase → revoke ──────────────────
      //
      // A subscription can be cancelled; a lifetime licence can only be undone
      // by a refund. Without this a refunded customer keeps Pro forever.
      case "charge.refunded":
      case "charge.dispute.created": {
        // A dispute event carries the charge as a bare id, so it has to be
        // fetched. The old code only handled an expanded charge object, which
        // a webhook never sends: no dispute ever revoked anything.
        let charge: Stripe.Charge;
        if (event.type === "charge.refunded") {
          charge = event.data.object as Stripe.Charge;
        } else {
          const disputed = (event.data.object as Stripe.Dispute).charge;
          charge = typeof disputed === "string" ? await stripe.charges.retrieve(disputed) : disputed;
        }

        // Partial refunds shouldn't revoke access.
        if (event.type === "charge.refunded" && charge.amount_refunded < charge.amount) {
          console.log("[webhook] partial refund, licence left active:", charge.id);
          break;
        }

        const licence = await licenceForCharge(charge);
        if (!licence) break;
        await updateLicense(licence.id, {
          subscription_status: event.type === "charge.refunded" ? "refunded" : "disputed",
          active: false,
        });
        console.log("[webhook] revoked licence", licence.id, "due to", event.type);
        break;
      }

      // ── Subscription updated (renewals, upgrades, cancellation scheduled) ──
      case "customer.subscription.updated": {
        const sub = event.data.object as Stripe.Subscription;
        await updateLicenseBySubscriptionId(sub.id, {
          subscription_status: sub.status,
          current_period_end: new Date((sub as any).current_period_end * 1000).toISOString(),
          cancel_at_period_end: sub.cancel_at_period_end,
          active: sub.status === "active" || sub.status === "trialing",
        });
        break;
      }

      // ── Subscription cancelled ────────────────────────────────────────────
      case "customer.subscription.deleted": {
        const sub = event.data.object as Stripe.Subscription;
        await updateLicenseBySubscriptionId(sub.id, {
          subscription_status: "canceled",
          active: false,
        });
        break;
      }

      // ── Invoice paid → refresh period_end ────────────────────────────────
      case "invoice.paid": {
        const invoice = event.data.object as Stripe.Invoice;
        const subscriptionId = (invoice as any).subscription as string | null;
        if (!subscriptionId) break;
        const sub = await stripe.subscriptions.retrieve(subscriptionId);
        await updateLicenseBySubscriptionId(subscriptionId, {
          subscription_status: sub.status,
          current_period_end: new Date((sub as any).current_period_end * 1000).toISOString(),
          active: true,
        });
        break;
      }

      // ── Payment failed → mark inactive (grace period can be added here) ──
      case "invoice.payment_failed": {
        const invoice = event.data.object as Stripe.Invoice;
        const subscriptionId = (invoice as any).subscription as string | null;
        if (!subscriptionId) break;
        const existing = await getLicenseBySubscriptionId(subscriptionId);
        if (existing) {
          await updateLicenseBySubscriptionId(subscriptionId, {
            subscription_status: "past_due",
            active: false,
          });
        }
        break;
      }

      default:
        break;
    }
  } catch (err) {
    console.error("[webhook] handler error:", event.type, err);

    // Three events must not be lost: a purchase that produced no licence, and
    // a refund or dispute that revoked nothing. Each is safe to deliver twice,
    // so they answer 500 and Stripe retries. Everything else still answers 200,
    // so a bug in a handler that does not matter cannot make Stripe retry for
    // days and then disable the endpoint.
    if (RETRYABLE_EVENTS.includes(event.type)) {
      return res.status(500).json({ received: false });
    }
  }

  return res.status(200).json({ received: true });
}

const RETRYABLE_EVENTS = ["checkout.session.completed", "charge.refunded", "charge.dispute.created"];

/**
 * The Redock licence a charge paid for, or null if it paid for something else.
 *
 * A one-time checkout creates no Stripe customer unless asked to, so the
 * licence row's customer id was null and matching a refund on the customer
 * found nothing: a refunded buyer kept Pro. The charge's payment leads to its
 * checkout session, and the session id is stored on the licence.
 *
 * This account also sells other products, and their refunds arrive here too.
 * A session that is not Redock's ends the search, so another product's refund
 * can never switch off a Redock licence.
 */
async function licenceForCharge(charge: Stripe.Charge) {
  const paymentIntent =
    typeof charge.payment_intent === "string" ? charge.payment_intent : charge.payment_intent?.id;

  if (paymentIntent) {
    const sessions = await stripe.checkout.sessions.list({ payment_intent: paymentIntent, limit: 1 });
    const session = sessions.data[0];
    if (session) {
      if (session.metadata?.product !== "window_snap_pro") return null;
      return getLicenseBySessionId(session.id);
    }
  }

  // No checkout session behind this charge: a renewal from the subscription
  // era, which was only ever matched on the customer.
  const customerId = typeof charge.customer === "string" ? charge.customer : charge.customer?.id;
  return customerId ? getLicenseByCustomerId(customerId) : null;
}

/**
 * The price actually purchased.
 *
 * Webhook payloads never include `line_items`, so the previous version just
 * returned the current env var — which records the wrong price the moment the
 * price changes, and misattributes every historical sale. Fetch the real one
 * and only fall back to the env var if that lookup fails.
 */
async function priceIdFromSession(session: Stripe.Checkout.Session): Promise<string | null> {
  try {
    const items = await stripe.checkout.sessions.listLineItems(session.id, { limit: 1 });
    const priceId = items.data[0]?.price?.id;
    if (priceId) return priceId;
  } catch (err) {
    console.error("[webhook] listLineItems failed:", err);
  }
  return process.env.STRIPE_PRICE_ID ?? null;
}
