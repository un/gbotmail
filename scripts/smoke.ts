// Exercise the production Next.js routes with an isolated database and local Resend stand-in.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import {
  discoverOAuthServerInfo,
  registerClient,
  startAuthorization,
  exchangeAuthorization,
  refreshAuthorization,
} from "@modelcontextprotocol/sdk/client/auth.js";
import { migrate } from "./migrate";
import { db } from "../server/config";

async function smoke() {
  const pg = new PGlite();
  const postgres = new PGLiteSocketServer({ db: pg, port: 0, maxConnections: 10 });
  await postgres.start();
  let otp = "";
  const mail = createServer(async (req, res) => {
    let data = "";
    for await (const chunk of req) data += chunk;
    if (req.url === "/emails") otp = JSON.parse(data).text.match(/\d{6}/)[0];
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ id: randomUUID() }));
  });
  mail.listen(0, "127.0.0.1");
  await once(mail, "listening");
  const port = 31000 + Math.floor(Math.random() * 10000);
  const origin = "http://127.0.0.1:" + port;
  Object.assign(process.env, {
    DATABASE_URL: `postgres://postgres:postgres@${postgres.getServerConn()}/postgres`,
    RESEND_API_KEY: "re_test",
    BETTER_AUTH_URL: origin,
    RESEND_BASE_URL: "http://127.0.0.1:" + (mail.address() as AddressInfo).port,
    BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
    WEBHOOK_ENCRYPTION_KEY: randomBytes(32).toString("hex"),
  });
  const next = spawn(
    process.execPath,
    ["node_modules/next/dist/bin/next", "start", "-H", "127.0.0.1", "-p", String(port)],
    { stdio: "inherit" },
  );
  try {
    await migrate();
    for (let i = 0; i < 50; i++) {
      if (next.exitCode !== null) throw new Error("Next.js exited unexpectedly");
      try {
        await fetch(origin);
        break;
      } catch {
        await delay(100);
      }
    }
    assert.match(await (await fetch(origin)).text(), /Sign in to GBotMail/);
    let cookie = "";
    async function api(path: string, data?: unknown, headers: Record<string, string> = {}) {
      const res = await fetch(origin + "/api/" + path, {
        method: data ? "POST" : "GET",
        body: data ? JSON.stringify(data) : undefined,
        headers: { origin, cookie, "content-type": "application/json", ...headers },
      });
      if (!res.ok) throw new Error(path + " " + res.status + " " + (await res.text()));
      cookie = res.headers.get("set-cookie")?.split(";")[0] || cookie;
      return res.json();
    }
    const email = "test@example.org";
    await api("auth/email-otp/send-verification-otp", { type: "sign-in", email });
    assert.match(otp, /^\d{6}$/);
    await api("auth/sign-in/email-otp", { email, otp });
    assert.equal((await api("session")).email, email);
    const path = "mcp/" + randomUUID();
    const resource = origin + "/api/" + path;
    const challenge = await fetch(resource, { method: "POST" });
    assert.equal(challenge.status, 401);
    const metadataUrl = origin + "/.well-known/oauth-protected-resource/api/" + path;
    assert.ok(challenge.headers.get("www-authenticate")?.includes(metadataUrl));
    const {
      authorizationServerUrl,
      authorizationServerMetadata: metadata,
      resourceMetadata,
    } = await discoverOAuthServerInfo(resource, { resourceMetadataUrl: new URL(metadataUrl) });
    assert.equal(resourceMetadata?.resource, resource);
    assert.equal(metadata?.issuer, origin);
    const redirectUri = "https://www.cursor.com/agents/mcp/oauth/callback";
    const clientInformation = await registerClient(authorizationServerUrl, {
      metadata,
      clientMetadata: {
        client_name: "Grok Bot",
        redirect_uris: [redirectUri, "http://localhost:8787/callback"],
        token_endpoint_auth_method: "none",
      },
    });
    const options = { metadata, clientInformation, resource };
    const { authorizationUrl, codeVerifier } = await startAuthorization(authorizationServerUrl, {
      ...options,
      redirectUrl: redirectUri,
      state: "smoke",
      scope: "mcp",
    });
    const consentPage = await fetch(authorizationUrl, { headers: { cookie } });
    assert.equal(consentPage.status, 200);
    assert.doesNotMatch(await consentPage.text(), /invalid\. Start a new connection/);
    const approval = await api("oauth/consent", {
      email,
      allow: true,
      request: Object.fromEntries(authorizationUrl.searchParams),
    });
    const callback = new URL(approval.redirect);
    assert.equal(callback.searchParams.get("state"), "smoke");
    const tokens = await exchangeAuthorization(authorizationServerUrl, {
      ...options,
      codeVerifier,
      redirectUri,
      authorizationCode: callback.searchParams.get("code")!,
    });
    const refreshed = await refreshAuthorization(authorizationServerUrl, {
      ...options,
      refreshToken: tokens.refresh_token!,
    });
    const response = await api(
      path,
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      { accept: "application/json, text/event-stream", authorization: "Bearer " + refreshed.access_token },
    );
    const registration = response.result.tools.find((t: { name: string }) => t.name === "register_inbox");
    assert.ok(registration.inputSchema.required.includes("bot_name"));
    assert.ok(!("webhook_key" in registration.inputSchema.properties));
    let callId = 1;
    const call = async (name: string, args: Record<string, string>) => {
      const response = await api(
        path,
        { jsonrpc: "2.0", id: ++callId, method: "tools/call", params: { name, arguments: args } },
        { accept: "application/json, text/event-stream", authorization: "Bearer " + refreshed.access_token },
      );
      return response.result;
    };
    const bot_uuid = path.split("/")[1];
    const username = "smoke";
    const webhook_url = "https://api2.cursor.sh/automations/webhook/" + randomUUID();
    const legacy = await call("register_inbox", { bot_uuid, username, webhook_url, webhook_key: "dummy" });
    assert.equal(legacy.isError, true);
    assert.match(legacy.content[0].text, /bot_name/);
    assert.match(legacy.content[0].text, /webhook_key/);
    const status = JSON.parse((await call("get_inbox", {})).content[0].text);
    assert.equal(status.status, "unregistered");
    assert.equal(status.setup_url, undefined);
    assert.match(status.instructions, /request_inbox_setup/);
    const setup = response.result.tools.find((t: { name: string }) => t.name === "request_inbox_setup");
    const fields = ["bot_name", "username", "webhook_url"];
    assert.deepEqual(Object.keys(setup.inputSchema.properties).sort(), fields);
    assert.deepEqual(setup.inputSchema.required.sort(), fields);
    const args = { bot_name: "Smoke Bot", username, webhook_url };
    const result = await call("request_inbox_setup", args);
    const pending = JSON.parse(result.content[0].text);
    assert.equal(pending.status, "awaiting_webhook_key");
    const active = JSON.parse((await call("get_inbox", {})).content[0].text);
    assert.equal(active.bot_uuid, bot_uuid);
    assert.equal(active.setup_url, pending.setup_url);
    const link = new URL(pending.setup_url);
    assert.equal(link.origin, origin);
    const page = await fetch(link);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Sign in with the account that authorized this bot/);
    const setupPath = "bots" + link.pathname;
    const details = await api(setupPath);
    assert.equal(details.bot_name, "Smoke Bot");
    assert.equal(details.address, "smoke@gbot.email");
    await api("auth/sign-out", {});
    assert.equal((await api("session")).email, null);
    assert.equal((await fetch(origin + "/api/" + setupPath)).status, 401);
    await api("auth/email-otp/send-verification-otp", { type: "sign-in", email });
    await api("auth/sign-in/email-otp", { email, otp });
    assert.deepEqual(await api(setupPath), details);
    console.log("Production HTTP smoke test passed.");
  } finally {
    next.kill();
    mail.close();
    await db().end();
    await postgres.stop();
    await pg.close();
  }
}
smoke().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
