import { randomUUID } from "node:crypto";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { db, limit, resend } from "./config";
import { notify } from "./webhook";
import { hash, hookSchema, newToken, seal } from "./security";

export type Bot = {
  id: string;
  owner_id: string;
  token_hash: string;
  name: string;
  bot_uuid: string | null;
  username: string | null;
  inbox_id: string | null;
  webhook: string | null;
};

export const username = z
  .string()
  .trim()
  .toLowerCase()
  .regex(
    /^[a-z0-9](?:[a-z0-9_-]{0,30}[a-z0-9])?$/,
    "Use 1–32 letters, numbers, hyphens or underscores. Start and end with a letter or number.",
  );
const reserved = new Set([
  "abuse",
  "admin",
  "billing",
  "contact",
  "dmarc",
  "gbot",
  "gbotmail",
  "grok",
  "hello",
  "hostmaster",
  "info",
  "login",
  "mail",
  "mailer-daemon",
  "no-reply",
  "noreply",
  "otp",
  "postmaster",
  "privacy",
  "resend",
  "security",
  "support",
  "team",
  "webmaster",
]);
export const address = (name: string) => name + "@gbot.email";
const unavailable = () => new HTTPException(409, { message: "USERNAME_UNAVAILABLE" });

export async function addBot(owner: string, name: string) {
  const token = newToken();
  const id = randomUUID();
  await createConnection(owner, name, id, hash(token));
  return { id, name, token };
}

export async function createConnection(owner: string, name: string, id: string, digest: string) {
  const client = await db().connect();
  try {
    await client.query("BEGIN");
    await client.query('SELECT id FROM "user" WHERE id=$1 FOR UPDATE', [owner]);
    const { rows } = await client.query("SELECT count(*)::int AS n FROM bots WHERE owner_id=$1", [owner]);
    if (rows[0].n >= limit("MAX_BOTS_PER_USER", 5)) {
      throw new HTTPException(429, {
        message: "Bot limit reached. Remove an unused connection or rotate an existing key.",
      });
    }
    await client.query("INSERT INTO bots(id,owner_id,name,token_hash) VALUES ($1,$2,$3,$4)", [
      id,
      owner,
      name,
      digest,
    ]);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

export async function available(name: string) {
  if (reserved.has(name)) return false;
  const taken = await db().query("SELECT 1 FROM bots WHERE username=$1", [name]);
  return !taken.rowCount;
}

export const registration = z.object({
  bot_uuid: z.uuid().toLowerCase(),
  bot_name: z
    .string()
    .trim()
    .min(1)
    .max(60)
    .regex(/^[^\u0000-\u001f\u007f]+$/)
    .describe("Your user-defined Grok Bot display name, not your email username."),
  username,
  webhook_url: hookSchema.shape.webhook_url,
});

export async function register(bot: Bot, input: z.infer<typeof registration> & { webhook_key: string }) {
  const { bot_uuid, username: name } = input;
  if (reserved.has(name)) throw unavailable();
  const webhook = seal(bot.id, input);
  if (bot.username && (bot.username !== name || bot.bot_uuid !== bot_uuid.toLowerCase())) {
    throw new HTTPException(409, {
      message: "This connection is already bound to a different bot or address.",
    });
  }
  const emailAddress = address(name);
  if (bot.inbox_id) return { address: emailAddress };

  // A lease serializes provisioning retries, including when a function times out.
  try {
    const saved = await db().query(
      `
      UPDATE bots SET username=$2, bot_uuid=$3, webhook=COALESCE(webhook,$4), provisioning_until=now()+interval '45 seconds'
      WHERE id=$1 AND token_hash=$5 AND inbox_id IS NULL AND
        (username IS NULL OR (username=$2 AND bot_uuid=$3 AND provisioning_until<=now()))`,
      [bot.id, name, bot_uuid, webhook, bot.token_hash],
    );
    if (!saved.rowCount)
      throw new HTTPException(409, { message: "Registration in progress. Retry shortly." });
  } catch (err) {
    const pg = err as { code?: string; constraint?: string };
    if (pg.code !== "23505") throw err;
    if (pg.constraint === "bots_username_key") throw unavailable();
    throw new HTTPException(409, { message: "BOT_ALREADY_REGISTERED" });
  }
  const release = () =>
    db().query(
      `
    UPDATE bots SET username=NULL,bot_uuid=NULL,webhook=NULL,provisioning_until=NULL
    WHERE id=$1 AND username=$2 AND inbox_id IS NULL`,
      [bot.id, name],
    );
  const retry = async () => {
    await db().query("UPDATE bots SET provisioning_until=now() WHERE id=$1 AND inbox_id IS NULL", [bot.id]);
    throw new HTTPException(502, { message: "Retry registration with the same details." });
  };

  // A stable private marker allows safe recovery after a timeout or a lost DB write.
  const marker = "GBotMail " + bot.id;
  const inboxes = resend().inboxes;
  let inboxId: string | undefined;
  if (bot.username) {
    const existing = await inboxes.get(emailAddress);
    if (existing.data?.name === marker) inboxId = existing.data.id;
    else if (existing.data) {
      await release();
      throw unavailable();
    } else if (existing.error?.statusCode !== 404) return retry();
  }
  if (!inboxId) {
    if (!(await notify({ ...bot, bot_uuid, webhook: bot.webhook ?? webhook }, { event: "test" }))) {
      await release();
      throw new HTTPException(400, {
        message: "Grok did not accept the test event. Check the routine URL and key.",
      });
    }
    const created = await inboxes.create({ emailAddress, name: marker, fromName: name });
    if (created.error) {
      const status = created.error.statusCode;
      if (status && status >= 400 && status < 500 && status !== 408) {
        await release();
        if (status === 409 || /already (exists|taken|in use)/i.test(created.error.message))
          throw unavailable();
        throw new HTTPException(502, { message: "Could not create the inbox. Retry with the same details." });
      }
      return retry();
    }
    inboxId = created.data.id;
  }
  const saved = await db().query(
    `UPDATE bots SET inbox_id=$2,provisioning_until=NULL,
       name=$4 WHERE id=$1 AND username=$3 RETURNING id`,
    [bot.id, inboxId, name, input.bot_name],
  );
  if (!saved.rowCount) throw new HTTPException(409, { message: "Registration changed. Contact support." });
  return { address: emailAddress };
}

export async function countSend(owner: string) {
  const saved = await db().query(
    `
    INSERT INTO send_counts(owner_id,day,count) VALUES ($1,current_date,1)
    ON CONFLICT(owner_id) DO UPDATE SET day=current_date,
      count=CASE WHEN send_counts.day=current_date THEN send_counts.count+1 ELSE 1 END
    WHERE send_counts.day<>current_date OR send_counts.count<$2`,
    [owner, limit("DAILY_SEND_LIMIT", 50)],
  );
  if (!saved.rowCount) throw new HTTPException(429, { message: "Daily sending limit reached." });
}
