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
    const bot = await api("bots", { name: "Smoke" });
    const response = await api(
      "mcp",
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      { accept: "application/json, text/event-stream", authorization: "Bearer " + bot.token },
    );
    assert.ok(response.result.tools.some((t: { name: string }) => t.name === "register_inbox"));
    await api("auth/sign-out", {});
    assert.equal((await api("session")).email, null);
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
