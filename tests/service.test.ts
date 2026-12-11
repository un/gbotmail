import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { migrate } from "../scripts/migrate";
import { app } from "../server/api";
import { db } from "../server/config";
import { seal, unseal } from "../server/security";

const pg = new PGlite();
const server = new PGLiteSocketServer({ db: pg, port: 0, maxConnections: 6 });
const original = globalThis.fetch;
const origin = "https://gbot.email";
const secret = randomBytes(32);
const inboxId = randomUUID();
const threadId = randomUUID();
const messageId = randomUUID();
const hook = "https://api2.cursor.sh/automations/webhook/" + randomUUID();
const registration = {
  bot_uuid: randomUUID(),
  username: "Alfred",
  webhook_url: hook,
  webhook_key: "routine-secret",
};
let otp = "";
let online = true;
const requests: { url: string; init?: RequestInit }[] = [];
before(async () => {
  await server.start();
  Object.assign(process.env, {
    DATABASE_URL: `postgres://postgres:postgres@${server.getServerConn()}/postgres`,
    RESEND_API_KEY: "re_test",
    BETTER_AUTH_URL: origin,
    RESEND_WEBHOOK_SECRET: "whsec_" + secret.toString("base64"),
    BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
    WEBHOOK_ENCRYPTION_KEY: randomBytes(32).toString("hex"),
    DAILY_SEND_LIMIT: "1",
    MAX_BOTS_PER_USER: "3",
  });
  await migrate();
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    requests.push({ url, init });
    if (url === hook) return new Response("", { status: online ? 200 : 503 });
    if (url.endsWith("/emails") && init?.method === "POST") {
      otp = JSON.parse(String(init.body)).text.match(/\d{6}/)[0];
    }
    if (url.endsWith("/emails?limit=25")) {
      return Response.json({
        data: [
          {
            id: messageId,
            html: '<p>Hello</p><img src="https://tracker.invalid/p.gif"><script>bad()</script>',
          },
        ],
        has_more: false,
      });
    }
    if (url.includes("/threads")) return Response.json({ data: [], has_more: false });
    return Response.json({ id: inboxId });
  };
});
after(async () => {
  globalThis.fetch = original;
  await db().end();
  await server.stop();
  await pg.close();
});

function request(path: string, body?: unknown, headers: Record<string, string> = {}) {
  return app.request(origin + "/api/" + path, {
    method: body ? "POST" : "GET",
    body: body ? JSON.stringify(body) : undefined,
    headers: { origin, "content-type": "application/json", "x-real-ip": "203.0.113.25", ...headers },
  });
}
async function signIn(email: string) {
  const send = await request("auth/email-otp/send-verification-otp", { email, type: "sign-in" });
  assert.equal(send.status, 200, await send.text());
  assert.match(otp, /^\d{6}$/);
  const result = await request("auth/sign-in/email-otp", { email, otp });
  assert.equal(result.status, 200, await result.text());
  return { cookie: result.headers.get("set-cookie")!.split(";")[0] };
}
const mcpHeaders = (token: string) => ({
  accept: "application/json, text/event-stream",
  authorization: "Bearer " + token,
});
async function tool(token: string, name: string, args: unknown = {}) {
  const response = await request(
    "mcp",
    {
      jsonrpc: "2.0",
      method: "tools/call",
      id: 1,
      params: { name, arguments: args },
    },
    mcpHeaders(token),
  );
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.ok(result.result, JSON.stringify(result));
  return result.result.content[0].text as string;
}

test("OTP, isolated inboxes, mandatory routine, outbound mail and key lifecycle", async () => {
  assert.equal((await request("bots")).status, 401);
  assert.equal((await request("mcp", {})).status, 401);
  const owner = await signIn("owner@example.org");
  const other = await signIn("other@example.org");
  const bot = await (await request("bots", { name: "Alfred" }, owner)).json();
  assert.ok(bot.token);
  assert.deepEqual(await (await request("bots", undefined, other)).json(), []);
  assert.equal((await request("bots/" + bot.id + "/key", { action: "rotate" }, other)).status, 404);
  const list = await request("mcp", { jsonrpc: "2.0", method: "tools/list", id: 1 }, mcpHeaders(bot.token));
  assert.ok((await list.json()).result.tools.length >= 12);
  assert.match(await tool(bot.token, "list_threads"), /Register/);
  for (const webhook_url of [
    undefined,
    "https://example.org/hook",
    hook + "?url=bad",
    hook.replace("api2.", "evil."),
  ]) {
    assert.match(
      await tool(bot.token, "register_inbox", { ...registration, webhook_url }),
      /invalid|supported/i,
    );
  }
  online = false;
  assert.match(await tool(bot.token, "register_inbox", registration), /did not accept/);
  online = true;
  assert.ok(!requests.some((r) => r.url.endsWith("/inboxes")));
  assert.match(await tool(bot.token, "register_inbox", registration), /alfred@gbot.email/);
  assert.match(await tool(bot.token, "register_inbox", registration), /alfred@gbot.email/);
  assert.equal(requests.filter((r) => r.url.endsWith("/inboxes")).length, 1);
  const competitor = await (await request("bots", { name: "Bob" }, other)).json();
  assert.match(
    await tool(competitor.token, "register_inbox", { ...registration, bot_uuid: randomUUID() }),
    /USERNAME_UNAVAILABLE/,
  );
  assert.match(
    await tool(competitor.token, "register_inbox", { ...registration, username: "bob" }),
    /BOT_ALREADY_REGISTERED/,
  );
  const saved = (await db().query("SELECT * FROM bots WHERE id=$1", [bot.id])).rows[0];
  assert.ok(!JSON.stringify(saved).includes(bot.token));
  assert.ok(!JSON.stringify(saved).includes(registration.webhook_key));
  assert.equal((await request("bots/" + bot.id + "/threads", undefined, other)).status, 404);
  assert.equal((await request("bots/" + bot.id + "/threads", undefined, owner)).status, 200);
  const thread = await request("bots/" + bot.id + "/threads/" + threadId, undefined, owner);
  assert.equal(thread.status, 200);
  assert.deepEqual((await thread.json()).data, [{ id: messageId, text: "Hello" }]);
  await tool(bot.token, "list_threads", { inboxId: randomUUID() });
  assert.ok(requests.at(-1)?.url.includes("/inboxes/" + inboxId + "/threads"));
  const out = { to: "recipient@example.org", subject: "Hello", text: "Hello!", request_id: randomUUID() };
  assert.match(await tool(bot.token, "send_email", out), /"id"/);
  assert.ok(requests.at(-1)?.url.endsWith("/inboxes/" + inboxId + "/drafts/" + inboxId + "/send"));
  assert.match(await tool(bot.token, "send_email", out), /limit reached/);
  const keyPath = "bots/" + bot.id + "/key";
  const rotated = await (await request(keyPath, { action: "rotate" }, owner)).json();
  assert.equal((await request("mcp", {}, mcpHeaders(bot.token))).status, 401);
  assert.match(await tool(rotated.token, "get_inbox"), /alfred/);
  await request(keyPath, { action: "revoke" }, owner);
  assert.equal((await request("mcp", {}, mcpHeaders(rotated.token))).status, 401);
  await request(keyPath, { action: "rotate" }, owner);
});

test("signed webhook retries failed runs, filters payload and deduplicates replays", async () => {
  const owner = await signIn("delivery@example.org");
  const bot = await (await request("bots", { name: "Delivery" }, owner)).json();
  const inboxId = randomUUID();
  const botId = randomUUID();
  await db().query("UPDATE bots SET username='delivery',bot_uuid=$2,inbox_id=$3,webhook=$4 WHERE id=$1", [
    bot.id,
    botId,
    inboxId,
    seal(bot.id, registration),
  ]);
  const event = {
    type: "inbox.email.received",
    data: {
      inbox_id: inboxId,
      email_id: messageId,
      thread_id: threadId,
      email: { subject: "Untrusted" },
    },
  };
  const timestamp = String(Math.floor(Date.now() / 1000));
  const id = "msg_test";
  const signature = createHmac("sha256", secret)
    .update([id, timestamp, JSON.stringify(event)].join("."))
    .digest("base64");
  const signed = { "svix-id": id, "svix-timestamp": timestamp, "svix-signature": "v1," + signature };
  const post = () => request("webhooks/resend", event, signed);
  assert.equal((await request("webhooks/resend", event)).status, 400);
  online = false;
  assert.equal((await post()).status, 503);
  online = true;
  assert.equal((await post()).status, 200);
  assert.equal((await post()).status, 200);
  const runs = requests.filter((r) => r.url === hook && JSON.parse(String(r.init?.body)).event !== "test");
  assert.equal(runs.length, 2);
  assert.equal(runs[0].init?.redirect, "error");
  assert.equal(new Headers(runs[0].init?.headers).get("Authorization"), "Bearer " + registration.webhook_key);
  assert.deepEqual(JSON.parse(String(runs[0].init?.body)), {
    event: event.type,
    bot_uuid: botId,
    thread_id: threadId,
    email_id: messageId,
  });
});

test("routine credentials are bound to a single connection and endpoint format", () => {
  const id = randomUUID();
  const ciphertext = seal(id, registration);
  assert.throws(() => unseal(randomUUID(), ciphertext));
  assert.equal(unseal(id, ciphertext).webhook_key, registration.webhook_key);
  for (const url of [
    hook.replace("https:", "http:"),
    hook + "/extra",
    hook.replace("webhook", "admin"),
    hook + "#fragment",
  ]) {
    assert.throws(() => seal(id, { ...registration, webhook_url: url }));
  }
});
