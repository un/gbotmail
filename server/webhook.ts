import { HTTPException } from "hono/http-exception";
import { db, required, resend } from "./config";
import { unseal } from "./security";
import type { Bot } from "./bots";

export async function notify(bot: Bot, event: Record<string, string>) {
  const hook = unseal(bot.id, bot.webhook!);
  try {
    const response = await fetch(hook.webhook_url, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(7000),
      headers: { Authorization: "Bearer " + hook.webhook_key, "Content-Type": "application/json" },
      body: JSON.stringify({ ...event, bot_uuid: bot.bot_uuid }),
    });
    await response.body?.cancel();
    return response.status === 200;
  } catch {
    return false;
  }
}

export async function receive(request: Request) {
  const payload = await request.text();
  const webhookSecret = required("RESEND_WEBHOOK_SECRET");
  const get = (name: string) =>
    request.headers.get("svix-" + name) ?? request.headers.get("webhook-" + name) ?? "";
  let event;
  try {
    event = resend().webhooks.verify({
      payload,
      webhookSecret,
      headers: { id: get("id"), timestamp: get("timestamp"), signature: get("signature") },
    });
  } catch {
    throw new HTTPException(400, { message: "Invalid webhook signature." });
  }
  if (event.type !== "inbox.email.received") return;
  const { inbox_id, thread_id, email_id } = event.data;
  const {
    rows: [bot],
  } = await db().query<Bot & { active: boolean }>(
    "SELECT *, token_hash IS NOT NULL AS active FROM bots WHERE inbox_id=$1",
    [inbox_id],
  );
  if (!bot) {
    // The first email can arrive between Resend creating an inbox and our DB write.
    const pending = await db().query("SELECT 1 FROM bots WHERE provisioning_until IS NOT NULL LIMIT 1");
    if (pending.rowCount) throw new HTTPException(503, { message: "Waiting for inbox registration." });
    return;
  }
  if (!bot.active) return;

  // A short lease avoids concurrent duplicate deliveries without losing events on crashes.
  const ids = [inbox_id, email_id];
  const claimed = await db().query(
    `
    INSERT INTO deliveries(inbox_id,email_id,lease_until) VALUES ($1,$2,now()+interval '20 seconds')
    ON CONFLICT (inbox_id,email_id) DO UPDATE SET lease_until=excluded.lease_until
    WHERE deliveries.delivered_at IS NULL AND deliveries.lease_until<=now()`,
    ids,
  );
  if (!claimed.rowCount) {
    const done = await db().query(
      "SELECT 1 FROM deliveries WHERE inbox_id=$1 AND email_id=$2 AND delivered_at IS NOT NULL",
      ids,
    );
    if (done.rowCount) return;
    throw new HTTPException(503, { message: "Delivery in progress." });
  }
  const ok = await notify(bot, { event: event.type, thread_id, email_id });
  await db().query(
    `UPDATE deliveries SET lease_until=now(),delivered_at=CASE WHEN $3 THEN now() END
    WHERE inbox_id=$1 AND email_id=$2`,
    [...ids, ok],
  );
  if (!ok) throw new HTTPException(503, { message: "Routine unavailable. Retry delivery." });
}
