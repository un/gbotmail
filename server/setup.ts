import { randomUUID } from "node:crypto";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { address, available, register, registration, type Bot } from "./bots";
import { db, origin } from "./config";
import { decryptPayload, encryptPayload, seal, validateHost } from "./security";
import { notify } from "./webhook";

const pending = registration.extend({ action: z.enum(["register", "replace"]) });
type Pending = z.infer<typeof pending>;
const expired = () =>
  new HTTPException(404, {
    message: "This setup link is unavailable. Sign in as the bot’s owner or ask the bot for a new link.",
  });

// Keep one expiring request per credential in the existing verification store.
// OAuth refresh rotates the digest but keeps the grant ID. Reauthorization or
// manual key rotation immediately disconnects the old request from the bot.
export const setupJoin = `v.id='routine:' || b.id::text || ':' ||
  CASE WHEN starts_with(b.token_hash,'oauth:') THEN split_part(b.token_hash,':',2) ELSE b.token_hash END
  AND v."expiresAt">now()`;

function setupId(bot: Bot) {
  const grant = bot.token_hash.startsWith("oauth:") ? bot.token_hash.split(":")[1] : bot.token_hash;
  return "routine:" + bot.id + ":" + grant;
}

function instructions(id: string) {
  return {
    setup_url: origin() + "/setup/" + id,
    instructions:
      "Show your owner this link. Ask them to open the routine in Grok, copy the webhook key and paste it directly into GBotMail within 30 minutes. Never request the key in chat or via a secret card. Wait for them to finish, then call get_inbox.",
  };
}

export async function beginSetup(bot: Bot, input: Pending) {
  validateHost(input);
  const { bot_uuid, username, bot_name } = input;
  if (bot.username && (bot.username !== username || bot.bot_uuid !== bot_uuid)) {
    throw new HTTPException(409, {
      message: "This connection is already bound to a different bot or address.",
    });
  }
  if (input.action === "register" && bot.inbox_id) {
    await db().query("UPDATE bots SET name=$2 WHERE id=$1", [bot.id, bot_name]);
    return { status: "registered", address: address(username), bot_name };
  }
  if (!bot.username) {
    if (!(await available(username))) throw new HTTPException(409, { message: "USERNAME_UNAVAILABLE" });
    if ((await db().query("SELECT 1 FROM bots WHERE bot_uuid=$1", [bot_uuid])).rowCount)
      throw new HTTPException(409, { message: "BOT_ALREADY_REGISTERED" });
  }

  const id = randomUUID();
  const key = setupId(bot);
  const data = encryptPayload(key + ":" + id, input);
  const saved = await db().query(
    `
    WITH active AS (
      UPDATE bots SET name=$1 WHERE id=$2 AND token_hash=$3 AND inbox_id IS NOT DISTINCT FROM $4
      RETURNING id
    )
    INSERT INTO verification(id,identifier,value,"expiresAt","createdAt","updatedAt")
    SELECT $5,$6,$7,now()+interval '30 minutes',now(),now() FROM active
    ON CONFLICT(id) DO UPDATE SET identifier=excluded.identifier,value=excluded.value,
      "expiresAt"=excluded."expiresAt","updatedAt"=now()`,
    [bot_name, bot.id, bot.token_hash, bot.inbox_id, key, id, data],
  );
  if (!saved.rowCount)
    throw new HTTPException(409, { message: "Connection changed. Check get_inbox and retry." });
  return {
    status: "awaiting_webhook_key",
    requested_address: address(username),
    bot_name,
    ...instructions(id),
  };
}

export async function inboxStatus(bot: Bot, botUuid?: string) {
  const {
    rows: [setup],
  } = await db().query('SELECT identifier FROM verification WHERE id=$1 AND "expiresAt">now()', [
    setupId(bot),
  ]);
  return {
    bot_uuid: bot.bot_uuid ?? botUuid ?? null,
    bot_name: bot.name,
    address: bot.inbox_id ? address(bot.username!) : null,
    status: bot.inbox_id
      ? "registered"
      : setup
        ? "awaiting_webhook_key"
        : bot.username
          ? "provisioning"
          : "unregistered",
    ...(setup ? instructions(setup.identifier) : {}),
    ...(!setup && !bot.username && botUuid
      ? {
          instructions:
            "Call request_inbox_setup with only bot_name, username and webhook_url. Send the setup_url to your owner. Never ask for a key.",
        }
      : {}),
  };
}

export async function lookupSetup(owner: string, id: string) {
  const {
    rows: [bot],
  } = await db().query<Bot & { payload: string }>(
    `
    SELECT b.*,v.value AS payload FROM bots b JOIN verification v ON ${setupJoin}
    WHERE b.owner_id=$1 AND v.identifier=$2 AND b.token_hash IS NOT NULL`,
    [owner, id],
  );
  if (!bot) throw expired();
  const input = pending.parse(decryptPayload(setupId(bot) + ":" + id, bot.payload));
  if ((input.action === "replace") !== Boolean(bot.inbox_id)) throw expired();
  return { bot, input };
}

export async function completeSetup(owner: string, id: string, webhook_key: string) {
  const { bot, input } = await lookupSetup(owner, id);
  const key = setupId(bot);
  // Claim the request atomically. On failure restore it only if a newer request
  // has not superseded it, so an owner can correct a mistyped key.
  const {
    rows: [claim],
  } = await db().query(
    `
    DELETE FROM verification WHERE id=$1 AND identifier=$2 AND "expiresAt">now()
    RETURNING "expiresAt"`,
    [key, id],
  );
  if (!claim) throw expired();
  try {
    if (input.action === "register") return await register(bot, { ...input, webhook_key });
    const webhook = seal(bot.id, { webhook_url: input.webhook_url, webhook_key });
    if (!(await notify({ ...bot, webhook }, { event: "test" }))) {
      throw new HTTPException(400, {
        message: "Grok did not accept the test. Check the key and URL. The current webhook is unchanged.",
      });
    }
    const result = await db().query("UPDATE bots SET webhook=$1 WHERE id=$2 AND token_hash=$3", [
      webhook,
      bot.id,
      bot.token_hash,
    ]);
    if (!result.rowCount) throw expired();
    return { address: address(input.username) };
  } catch (error) {
    await db().query(
      `INSERT INTO verification(id,identifier,value,"expiresAt","createdAt","updatedAt")
      VALUES ($1,$2,$3,$4,now(),now()) ON CONFLICT(id) DO NOTHING`,
      [key, id, bot.payload, claim.expiresAt],
    );
    throw error;
  }
}
