import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { migrate } from "../scripts/migrate";
import { app } from "../server/api";
import { db } from "../server/config";
import { register, type Bot } from "../server/bots";
import { isReservedUsername } from "../server/username-blocklist";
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
  bot_name: "Alfred the Assistant",
};
const keyBody = { webhook_key: "routine-secret" };
const credentials = { ...registration, ...keyBody };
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
    if (url.endsWith("/inboxes") && init?.method === "POST") {
      const name = JSON.parse(String(init.body)).email_address;
      return Response.json({ id: name === "alfred@gbot.email" ? inboxId : randomUUID() });
    }
    if (url.includes("/threads/") && url.includes("/emails/")) {
      // Resend only resolves a message inside its parent inbox and thread.
      if (!url.endsWith("/inboxes/" + inboxId + "/threads/" + threadId + "/emails/" + messageId))
        return Response.json(
          { name: "not_found", message: "No such message", statusCode: 404 },
          { status: 404 },
        );
      return Response.json({ id: messageId, text: "Private to Alfred" });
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
let ip = 30;
async function signIn(email: string) {
  const headers = { "x-real-ip": "203.0.113." + ip++ };
  const send = await request("auth/email-otp/send-verification-otp", { email, type: "sign-in" }, headers);
  assert.equal(send.status, 200, await send.text());
  assert.match(otp, /^\d{6}$/);
  const result = await request("auth/sign-in/email-otp", { email, otp }, headers);
  assert.equal(result.status, 200, await result.text());
  return { cookie: result.headers.get("set-cookie")!.split(";")[0] };
}
const mcpHeaders = (token: string) => ({
  accept: "application/json, text/event-stream",
  authorization: "Bearer " + token,
});
async function tool(token: string, name: string, args: unknown = {}, path = "mcp") {
  const response = await request(
    path,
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

test("reserved addresses cover system names, brands, and impersonation patterns", () => {
  for (const name of [
    "admin",
    "postmaster",
    "no_reply",
    "MAILER-DAEMON",
    "dmarc",
    "otp",
    "hello",
    "passkeys",
    "support-bot",
    "UnInbox",
    "Google",
    "Stripe",
    "xai",
    "GrokBot",
    "Cursor",
    "OpenAI",
    "Anthropic",
    "gbotmail-support",
    "Grok_Security",
    "xai-billing",
    "support-gbot-mail",
    "cursorHelpDesk2",
    "Open_AI__official",
    "grokbot-admin",
    "security_resend",
    "my-discord",
    "fake-d15c0rd-chat",
  ])
    assert.equal(isReservedUsername(name), true, name);
  for (const name of ["Botty", "alfred", "my-support-bot", "grok-notes", "calendar_helper", "oliver23"]) {
    assert.equal(isReservedUsername(name), false, name);
  }
});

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
  const tools = (await list.json()).result.tools;
  assert.ok(tools.length >= 12);
  assert.ok(!tools.some((t: { name: string }) => t.name === "request_inbox_setup"));
  assert.match(await tool(bot.token, "list_threads"), /Register/);
  assert.equal(JSON.parse(await tool(bot.token, "check_username", { username: "Botty" })).available, true);
  for (const username of ["  XAI-Billing ", "www", "github", "d1sc0rd-help"]) {
    assert.equal(JSON.parse(await tool(bot.token, "check_username", { username })).available, false);
    assert.match(
      await tool(bot.token, "register_inbox", { ...registration, username }),
      /USERNAME_UNAVAILABLE/,
    );
  }
  // A setup link issued before the policy changed still has to pass the final check.
  const connection = (await db().query<Bot>("SELECT * FROM bots WHERE id=$1", [bot.id])).rows[0];
  await assert.rejects(
    register(connection, { ...credentials, username: "gbotmail-support" }),
    /USERNAME_UNAVAILABLE/,
  );
  assert.equal(JSON.parse(await tool(bot.token, "get_inbox")).status, "unregistered");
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
  assert.match(await tool(bot.token, "register_inbox", credentials), /invalid/i);
  assert.match(await tool(bot.token, "register_inbox", { ...registration, bot_name: " " }), /invalid/i);
  const stale = JSON.parse(await tool(bot.token, "register_inbox", registration));
  const pending = JSON.parse(await tool(bot.token, "register_inbox", registration));
  assert.equal(pending.status, "awaiting_webhook_key");
  assert.match(pending.setup_url, /^https:\/\/gbot\.email\/setup\/[a-f0-9-]{36}$/);
  assert.equal(JSON.parse(await tool(bot.token, "get_inbox")).setup_url, pending.setup_url);
  assert.ok(!requests.some((r) => r.url === hook || r.url.endsWith("/inboxes")));
  const path = "bots" + new URL(pending.setup_url).pathname;
  assert.equal((await request("bots" + new URL(stale.setup_url).pathname, undefined, owner)).status, 404);
  assert.equal((await request(path)).status, 401);
  assert.equal((await request(path, keyBody, mcpHeaders(bot.token))).status, 401);
  assert.equal((await request(path, undefined, other)).status, 404);
  assert.equal((await request(path, keyBody, other)).status, 404);
  assert.equal((await request(path, keyBody, { ...owner, origin: "https://other.example" })).status, 403);
  assert.equal((await request(path, { ...keyBody, webhook_url: hook }, owner)).status, 400);
  assert.deepEqual(await (await request(path, undefined, owner)).json(), {
    bot_name: registration.bot_name,
    address: "alfred@gbot.email",
    webhook_url: hook,
    action: "register",
  });
  const [dashboard] = await (await request("bots", undefined, owner)).json();
  assert.equal(dashboard.name, registration.bot_name);
  assert.equal(dashboard.setup_id, pending.setup_url.split("/").at(-1));
  online = false;
  assert.match(await (await request(path, keyBody, owner)).text(), /did not accept/);
  online = true;
  assert.ok(!requests.some((r) => r.url.endsWith("/inboxes")));
  assert.deepEqual(await (await request(path, keyBody, owner)).json(), { address: "alfred@gbot.email" });
  assert.equal((await request(path, keyBody, owner)).status, 404);
  assert.equal((await request(path, undefined, owner)).status, 404);
  const status = JSON.parse(await tool(bot.token, "get_inbox"));
  assert.equal(status.bot_name, registration.bot_name);
  assert.equal(status.setup_url, undefined);
  assert.equal(status.address, "alfred@gbot.email");
  assert.match(await tool(bot.token, "register_inbox", registration), /alfred@gbot.email/);
  assert.equal(requests.filter((r) => r.url.endsWith("/inboxes")).length, 1);
  const replace = async () =>
    "bots" +
    new URL(JSON.parse(await tool(bot.token, "set_webhook", { webhook_url: hook })).setup_url).pathname;
  const change = await replace();
  online = false;
  assert.equal((await request(change, { webhook_key: "wrong" }, owner)).status, 400);
  online = true;
  assert.equal(
    unseal(bot.id, (await db().query("SELECT webhook FROM bots WHERE id=$1", [bot.id])).rows[0].webhook)
      .webhook_key,
    keyBody.webhook_key,
  );
  assert.equal((await request(change, { webhook_key: "new-key" }, owner)).status, 200);
  assert.equal(
    unseal(bot.id, (await db().query("SELECT webhook FROM bots WHERE id=$1", [bot.id])).rows[0].webhook)
      .webhook_key,
    "new-key",
  );
  const expired = await replace();
  await db().query('UPDATE verification SET "expiresAt"=now() WHERE identifier=$1', [
    expired.split("/").at(-1),
  ]);
  assert.equal((await request(expired, keyBody, owner)).status, 404);
  const oldGrant = await replace();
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
  assert.ok(!JSON.stringify(saved).includes(keyBody.webhook_key));
  assert.equal((await request("bots/" + bot.id + "/threads", undefined, other)).status, 404);
  assert.equal((await request("bots/" + bot.id + "/threads", undefined, owner)).status, 200);
  const thread = await request("bots/" + bot.id + "/threads/" + threadId, undefined, owner);
  assert.equal(thread.status, 200);
  assert.deepEqual((await thread.json()).data, [{ id: messageId, text: "Hello" }]);
  const beforeInvalid = requests.length;
  assert.match(await tool(bot.token, "list_threads", { inboxId: randomUUID() }), /invalid/i);
  assert.equal(requests.length, beforeInvalid);
  await tool(bot.token, "list_threads");
  assert.ok(requests.at(-1)?.url.includes("/inboxes/" + inboxId + "/threads"));
  const out = { to: "recipient@example.org", subject: "Hello", text: "Hello!", request_id: randomUUID() };
  assert.match(await tool(bot.token, "send_email", out), /"id"/);
  assert.ok(requests.at(-1)?.url.endsWith("/inboxes/" + inboxId + "/drafts/" + inboxId + "/send"));
  assert.match(await tool(bot.token, "send_email", out), /limit reached/);
  const keyPath = "bots/" + bot.id + "/key";
  const rotated = await (await request(keyPath, { action: "rotate" }, owner)).json();
  assert.equal((await request("mcp", {}, mcpHeaders(bot.token))).status, 401);
  assert.match(await tool(rotated.token, "get_inbox"), /alfred/);
  assert.equal((await request(oldGrant, keyBody, owner)).status, 404);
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
    seal(bot.id, credentials),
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
  assert.equal(new Headers(runs[0].init?.headers).get("Authorization"), "Bearer " + keyBody.webhook_key);
  assert.deepEqual(JSON.parse(String(runs[0].init?.body)), {
    event: event.type,
    bot_uuid: botId,
    thread_id: threadId,
    email_id: messageId,
  });
});

test("routine credentials are bound to a single connection and endpoint format", () => {
  const id = randomUUID();
  const ciphertext = seal(id, credentials);
  assert.throws(() => unseal(randomUUID(), ciphertext));
  assert.equal(unseal(id, ciphertext).webhook_key, keyBody.webhook_key);
  for (const url of [
    hook.replace("https:", "http:"),
    hook + "/extra",
    hook.replace("webhook", "admin"),
    hook + "#fragment",
  ]) {
    assert.throws(() => seal(id, { ...credentials, webhook_url: url }));
  }
});

test("OAuth approval, PKCE, per-bot isolation, rotation and revocation", async () => {
  const email = "oauth@example.org";
  const owner = await signIn(email);
  const redirect_uri = "https://www.cursor.com/agents/mcp/oauth/callback";
  assert.equal(
    (await request("oauth/register", { redirect_uris: ["https://other.example/callback"] })).status,
    400,
  );
  const { client_id } = await (await request("oauth/register", { redirect_uris: [redirect_uri] })).json();
  const verifier = randomBytes(32).toString("base64url");
  const params = (id: string) => ({
    client_id,
    redirect_uri,
    state: "state-value",
    response_type: "code",
    scope: "mcp",
    code_challenge_method: "S256",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    resource: origin + "/api/mcp/" + id,
  });
  const idA = randomUUID(),
    idB = randomUUID();
  const consent = (id: string, allow = true, replace?: string) =>
    request("oauth/consent", { email, allow, request: params(id), replace }, owner);
  const tokenRequest = (data: Record<string, string>) =>
    app.request(origin + "/api/oauth/token", {
      method: "POST",
      body: new URLSearchParams({ client_id, ...data }),
    });
  async function exchange(id: string, replace?: string) {
    const approval = await consent(id, true, replace);
    assert.equal(approval.status, 200);
    const result = new URL((await approval.json()).redirect);
    assert.equal(result.searchParams.get("state"), "state-value");
    assert.equal(result.origin + result.pathname, redirect_uri);
    return {
      grant_type: "authorization_code",
      code: result.searchParams.get("code")!,
      code_verifier: verifier,
      redirect_uri,
      resource: params(id).resource,
    };
  }

  const approve = { email, allow: true, request: params(idA) };
  assert.equal((await request("oauth/consent", approve)).status, 401);
  assert.equal(
    (await request("oauth/consent", approve, { ...owner, origin: "https://other.example" })).status,
    403,
  );
  for (const bad of [
    { redirect_uri: "https://other.example/" },
    { client_id: "bad" },
    { resource: "https://other.example" },
    { code_challenge_method: "plain" },
  ]) {
    assert.equal(
      (await request("oauth/consent", { ...approve, request: { ...approve.request, ...bad } }, owner)).status,
      400,
    );
  }
  assert.match((await (await consent(idA, false)).json()).redirect, /access_denied/);
  assert.equal((await tokenRequest({ ...(await exchange(idA)), code_verifier: "x".repeat(43) })).status, 400);
  assert.equal(
    (await tokenRequest({ ...(await exchange(idA)), resource: params(idB).resource })).status,
    400,
  );
  const first = await exchange(idA);
  assert.deepEqual(await (await request("bots", undefined, owner)).json(), []);
  const a = await (await tokenRequest(first)).json();
  assert.equal((await tokenRequest(first)).status, 400);
  const b = await (await tokenRequest(await exchange(idB))).json();
  const pathA = "mcp/" + idA,
    pathB = "mcp/" + idB;
  const canAccess = async (path: string, token: string) =>
    (await request(path, { jsonrpc: "2.0", id: 1, method: "tools/list" }, mcpHeaders(token))).status;
  assert.equal(await canAccess(pathB, a.access_token), 401);
  assert.equal(await canAccess(pathA, b.access_token), 401);
  assert.equal(await canAccess("mcp", a.access_token), 401);
  assert.equal(await canAccess(pathA, a.refresh_token), 401);
  assert.equal(await canAccess(pathA, a.access_token), 200);
  assert.match(
    await tool(a.access_token, "register_inbox", { ...registration, bot_uuid: idB }, pathA),
    /does not match/,
  );
  const setupArgs = { bot_name: registration.bot_name, username: "one", webhook_url: hook };
  assert.match(
    await tool(a.access_token, "request_inbox_setup", { ...setupArgs, username: "Grok_Security" }, pathA),
    /USERNAME_UNAVAILABLE/,
  );
  for (const extra of [{ bot_uuid: idB }, keyBody]) {
    assert.match(
      await tool(a.access_token, "request_inbox_setup", { ...setupArgs, ...extra }, pathA),
      /invalid/i,
    );
  }
  assert.equal(JSON.parse(await tool(a.access_token, "get_inbox", {}, pathA)).status, "unregistered");
  for (const [id, path, token, username] of [
    [idA, pathA, a.access_token, "one"],
    [idB, pathB, b.access_token, "two"],
  ]) {
    const result =
      id === idA
        ? await tool(token, "request_inbox_setup", setupArgs, path)
        : await tool(token, "register_inbox", { ...registration, bot_uuid: id, username }, path);
    const pending = JSON.parse(result);
    assert.equal(pending.requested_address, username + "@gbot.email");
    const pathToSetup = "bots" + new URL(pending.setup_url).pathname;
    const response = await request(pathToSetup, keyBody, owner);
    assert.equal((await response.json()).address, username + "@gbot.email");
  }
  const {
    rows: [one],
  } = await db().query("SELECT * FROM bots WHERE bot_uuid=$1", [idA]);
  const {
    rows: [two],
  } = await db().query("SELECT * FROM bots WHERE bot_uuid=$1", [idB]);
  assert.notEqual(one.inbox_id, two.inbox_id);
  assert.equal((await consent(idB, true, one.id)).status, 403);
  const ids = { thread_id: threadId, email_id: messageId };
  const beforeBadCall = requests.length;
  assert.match(
    await tool(a.access_token, "get_email", { ...ids, inbox_id: two.inbox_id }, pathA),
    /invalid/i,
  );
  assert.equal(requests.length, beforeBadCall);
  const denied = await tool(a.access_token, "get_email", ids, pathA);
  assert.match(denied, /not found/);
  assert.ok(
    requests
      .at(-1)
      ?.url.endsWith("/inboxes/" + one.inbox_id + "/threads/" + threadId + "/emails/" + messageId),
  );
  await tool(b.access_token, "get_thread", { thread_id: threadId }, pathB);
  assert.ok(requests.at(-1)?.url.includes("/inboxes/" + two.inbox_id + "/threads/" + threadId + "/emails"));
  const renew = { grant_type: "refresh_token", refresh_token: a.refresh_token, resource: first.resource };
  assert.equal((await tokenRequest({ ...renew, resource: params(idB).resource })).status, 400);
  const refreshed = await (
    await tokenRequest({ grant_type: renew.grant_type, refresh_token: renew.refresh_token })
  ).json();
  assert.equal(await canAccess(pathA, refreshed.access_token), 200);
  assert.equal((await tokenRequest(renew)).status, 400);
  assert.equal(await canAccess(pathA, refreshed.access_token), 401);
  assert.equal(await canAccess(pathB, b.access_token), 200);
  const replacement = await (await tokenRequest(await exchange(idA, one.id))).json();
  assert.equal(
    JSON.parse(await tool(replacement.access_token, "get_inbox", {}, pathA)).address,
    "one@gbot.email",
  );
  await request("bots/" + one.id + "/key", { action: "revoke" }, owner);
  assert.equal(await canAccess(pathA, replacement.access_token), 401);
  assert.equal((await tokenRequest({ ...renew, refresh_token: replacement.refresh_token })).status, 400);
});
