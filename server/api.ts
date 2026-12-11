import { convert } from "html-to-text";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { auth } from "./auth";
import { addBot, address } from "./bots";
import { db, mail, origin, resend } from "./config";
import { folder, mcp } from "./mcp";
import { hash, newToken, hookSchema } from "./security";
import { completeSetup, lookupSetup, setupJoin } from "./setup";
import { oauth } from "./oauth";
import { receive } from "./webhook";

export const app = new Hono<{ Variables: { owner: string } }>().basePath("/api");

app.onError((error, c) => {
  if (error instanceof HTTPException) return c.json({ error: error.message }, error.status);
  if (error instanceof z.ZodError || error instanceof SyntaxError)
    return c.json({ error: "Invalid input." }, 400);
  console.error("API failure", c.req.path, error.name);
  return c.json({ error: "Something went wrong. Please try again." }, 500);
});

app.use("*", async (c, next) => {
  c.header("Cache-Control", "private, no-store");
  await next();
});

app.post("/webhooks/resend", async (c) => {
  await receive(c.req.raw);
  return c.json({ received: true });
});
app.route("/oauth", oauth);
app.on(["POST", "GET"], "/mcp/:bot?", (c) => mcp(c.req.raw, c.req.param("bot")));

app.use("*", async (c, next) => {
  if (c.req.method !== "GET" && c.req.header("origin") !== origin()) {
    throw new HTTPException(403, { message: "Invalid origin." });
  }
  await next();
});

// Expose only the auth endpoints used by the email-code flow.
app.post("/auth/email-otp/send-verification-otp", async (c) => {
  const { email } = z
    .object({ email: z.email(), type: z.literal("sign-in") })
    .parse(await c.req.raw.clone().json());
  if (email.toLowerCase().endsWith("@gbot.email")) {
    throw new HTTPException(400, { message: "Use your personal email to sign in." });
  }
  return auth().handler(c.req.raw);
});
app.post("/auth/sign-in/email-otp", (c) => auth().handler(c.req.raw));
app.post("/auth/sign-out", (c) => auth().handler(c.req.raw));
app.get("/session", async (c) => {
  const session = await auth().api.getSession({ headers: c.req.raw.headers });
  return c.json({ email: session?.user.email ?? null });
});

app.use("/bots/*", async (c, next) => {
  const session = await auth().api.getSession({ headers: c.req.raw.headers });
  if (!session?.user.emailVerified) throw new HTTPException(401, { message: "Please sign in again." });
  c.set("owner", session.user.id);
  await next();
});

app.get("/bots", async (c) => {
  const { rows } = await db().query(
    `
    SELECT b.id,b.name,b.username,b.bot_uuid,v.identifier AS setup_id, b.inbox_id IS NOT NULL AS connected, token_hash IS NULL AS revoked,
      EXISTS(SELECT 1 FROM deliveries d WHERE d.inbox_id=b.inbox_id AND delivered_at IS NULL AND lease_until<now()) AS failed
    FROM bots b LEFT JOIN verification v ON ${setupJoin} WHERE b.owner_id=$1 ORDER BY b.created_at DESC`,
    [c.get("owner")],
  );
  return c.json(rows);
});
app.get("/bots/setup/:id", async (c) => {
  const { input } = await lookupSetup(c.get("owner"), z.uuid().parse(c.req.param("id")));
  return c.json({
    bot_name: input.bot_name,
    address: address(input.username),
    webhook_url: input.webhook_url,
    action: input.action,
  });
});

app.post("/bots/setup/:id", async (c) => {
  const { webhook_key } = z
    .strictObject({ webhook_key: hookSchema.shape.webhook_key })
    .parse(await c.req.json());
  return c.json(await completeSetup(c.get("owner"), z.uuid().parse(c.req.param("id")), webhook_key));
});

app.post("/bots", async (c) => {
  const { name } = z.object({ name: z.string().trim().min(1).max(60) }).parse(await c.req.json());
  return c.json(await addBot(c.get("owner"), name), 201);
});
app.post("/bots/:id/key", async (c) => {
  const { action } = z.object({ action: z.enum(["rotate", "revoke", "remove"]) }).parse(await c.req.json());
  const token = action === "rotate" ? newToken() : null;
  const params = [z.uuid().parse(c.req.param("id")), c.get("owner")];
  const result =
    action === "remove"
      ? await db().query("DELETE FROM bots WHERE id=$1 AND owner_id=$2 AND username IS NULL", params)
      : await db().query("UPDATE bots SET token_hash=$3 WHERE id=$1 AND owner_id=$2", [
          ...params,
          token && hash(token),
        ]);
  if (!result.rowCount) throw new HTTPException(404, { message: "Connection no longer available." });
  return c.json({ token });
});

app.get("/bots/:id/threads/:thread?", async (c) => {
  const {
    rows: [bot],
  } = await db().query("SELECT inbox_id FROM bots WHERE id=$1 AND owner_id=$2 AND inbox_id IS NOT NULL", [
    z.uuid().parse(c.req.param("id")),
    c.get("owner"),
  ]);
  if (!bot) throw new HTTPException(404, { message: "Inbox not found." });
  const threads = resend().inboxes.threads;
  const thread = c.req.param("thread");
  const page = { inboxId: bot.inbox_id, limit: 25, after: z.uuid().optional().parse(c.req.query("after")) };
  if (thread) {
    const result = await mail(threads.emails.list({ ...page, threadId: z.uuid().parse(thread) }));
    return c.json({
      ...result,
      data: result.data.map(({ html, text, ...message }) => ({
        ...message,
        text:
          text || convert(html ?? "", { wordwrap: false, selectors: [{ selector: "img", format: "skip" }] }),
      })),
    });
  }
  const folders = [folder.default("inbox").parse(c.req.query("folder"))];
  const query = z.string().trim().max(256).optional().parse(c.req.query("q"));
  return c.json(
    query
      ? await mail(threads.search({ ...page, folders, query }))
      : await mail(threads.list({ ...page, folders })),
  );
});
