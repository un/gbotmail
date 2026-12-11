import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { jwtVerify, SignJWT } from "jose";
import { z } from "zod";
import { auth } from "./auth";
import { createConnection, type Bot } from "./bots";
import { db, origin, required } from "./config";
import { hash } from "./security";

// Pinned Grok/Cursor cloud redirects. Their DCR request may also list native
// clients. Never issue authorization codes to native or loopback callbacks.
const callbacks = [
  "https://www.cursor.com/agents/mcp/oauth/callback",
  "https://www.cursor.com/bot/mcp/oauth/callback",
  "https://grok.com/connectors-oauth-exchange-code/",
];
const native = new Set([
  "cursor://anysphere.cursor-mcp/oauth/callback",
  "http://localhost:8787/callback",
  "http://127.0.0.1:8787/callback",
]);
const clientDocument = "https://cursor.com/oauth/mcp-client.json";
const grants = ["authorization_code", "refresh_token"];
const scope = "mcp";
const lifetime = 3600;
const uuid = z.uuid().toLowerCase();
export const resource = (bot?: string) => origin() + "/api/mcp" + (bot ? "/" + uuid.parse(bot) : "");
const key = () => createHmac("sha256", required("BETTER_AUTH_SECRET")).update("gbotmail-oauth-v1").digest();
const random = () => randomBytes(32).toString("base64url");

function sign(type: string, audience: string, claims: Record<string, unknown>, seconds?: number) {
  const jwt = new SignJWT(claims)
    .setProtectedHeader({ alg: "HS256", typ: type })
    .setIssuer(origin())
    .setAudience(audience)
    .setIssuedAt()
    .setJti(randomUUID());
  if (seconds) jwt.setExpirationTime(Math.floor(Date.now() / 1000) + seconds);
  return jwt.sign(key());
}

async function verify(type: string, audience: string | undefined, token: string) {
  try {
    return (
      await jwtVerify(token, key(), {
        typ: type,
        algorithms: ["HS256"],
        issuer: origin(),
        audience,
        requiredClaims: type === "client+jwt" ? ["jti"] : ["jti", "exp"],
      })
    ).payload;
  } catch {
    return null;
  }
}

export const oauth = new Hono();

export const discovery = new Hono().basePath("/.well-known");
discovery.on("GET", ["/oauth-protected-resource", "/oauth-protected-resource/api/mcp/:bot?"], (c) =>
  c.json({
    resource: resource(c.req.param("bot")),
    resource_name: "GBotMail",
    authorization_servers: [origin()],
    scopes_supported: [scope],
    bearer_methods_supported: ["header"],
  }),
);
discovery.get("/oauth-authorization-server", (c) =>
  c.json({
    issuer: origin(),
    authorization_endpoint: origin() + "/authorize",
    registration_endpoint: origin() + "/api/oauth/register",
    token_endpoint: origin() + "/api/oauth/token",
    response_types_supported: ["code"],
    grant_types_supported: grants,
    scopes_supported: [scope],
    token_endpoint_auth_methods_supported: ["none"],
    code_challenge_methods_supported: ["S256"],
    authorization_response_iss_parameter_supported: true,
  }),
);

oauth.post("/register", async (c) => {
  const input = z.object({ redirect_uris: z.array(z.string()).min(1).max(10) }).safeParse(await c.req.json());
  if (!input.success || input.data.redirect_uris.some((uri) => !callbacks.includes(uri) && !native.has(uri)))
    return c.json({ error: "invalid_redirect_uri" }, 400);
  const redirect_uris = callbacks.filter((uri) => input.data.redirect_uris.includes(uri));
  if (!redirect_uris.length) return c.json({ error: "invalid_redirect_uri" }, 400);
  // A signed registration binds the approved callback set without a public DB write endpoint.
  const client_id = await sign("client+jwt", origin(), { redirect_uris });
  return c.json(
    {
      client_id,
      redirect_uris,
      client_name: "Grok Bot",
      grant_types: grants,
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope,
    },
    201,
  );
});

const paramsSchema = z.object({
  client_id: z.string().min(1).max(2048),
  response_type: z.literal("code"),
  redirect_uri: z.enum(callbacks),
  code_challenge_method: z.literal("S256"),
  code_challenge: z.string().regex(/^[\w-]{43}$/),
  state: z.string().max(2048).optional(),
  resource: z.string().optional(),
  scope: z.literal(scope).optional(),
});

export async function authorization(input: unknown) {
  const result = paramsSchema.safeParse(input);
  if (!result.success) return null;
  const p = result.data;
  const registered =
    p.client_id === clientDocument
      ? callbacks
      : (await verify("client+jwt", origin(), p.client_id))?.redirect_uris;
  if (!Array.isArray(registered) || !registered.includes(p.redirect_uri)) return null;
  const target = p.resource ?? resource();
  const id = target === resource() ? undefined : target.split("/").at(-1);
  if (target !== resource() && (!id || !uuid.safeParse(id).success || target !== resource(id))) return null;
  return { ...p, resource: target, botUuid: id };
}

type Approval = {
  owner: string;
  client: string;
  redirect: string;
  challenge: string;
  resource: string;
  botUuid?: string;
  replace?: string;
  previous?: string;
};

// Only the signed-in owner's explicit same-origin approval can produce a short-lived code.
oauth.post("/consent", async (c) => {
  if (c.req.header("origin") !== origin()) return c.json({ error: "Invalid origin." }, 403);
  const session = await auth().api.getSession({ headers: c.req.raw.headers });
  if (!session?.user.emailVerified) return c.json({ error: "Sign in again to continue." }, 401);
  const { request, allow, replace, email } = z
    .object({ request: z.unknown(), allow: z.boolean(), replace: uuid.optional(), email: z.string() })
    .parse(await c.req.json());
  if (email !== session.user.email)
    return c.json({ error: "Your signed-in account changed. Reload before approving." }, 403);
  const p = await authorization(request);
  if (!p) return c.json({ error: "Invalid authorization request." }, 400);
  const redirect = new URL(p.redirect_uri);
  if (p.state !== undefined) redirect.searchParams.set("state", p.state);
  redirect.searchParams.set("iss", origin());
  if (!allow) redirect.searchParams.set("error", "access_denied");
  else {
    const owner = session.user.id;
    if (!replace && p.botUuid) {
      const existing = await db().query("SELECT 1 FROM bots WHERE bot_uuid=$1", [p.botUuid]);
      if (existing.rowCount)
        return c.json(
          { error: "This bot already has a connection. Sign in as its owner to reconnect." },
          409,
        );
    }
    const approval: Approval = {
      owner,
      client: p.client_id,
      redirect: p.redirect_uri,
      challenge: p.code_challenge,
      resource: p.resource,
      botUuid: p.botUuid,
    };
    if (replace) {
      const {
        rows: [bot],
      } = await db().query("SELECT bot_uuid, token_hash FROM bots WHERE id=$1 AND owner_id=$2", [
        replace,
        owner,
      ]);
      if (!bot || !p.botUuid || bot.bot_uuid !== p.botUuid)
        return c.json({ error: "Bot does not match this inbox." }, 403);
      approval.replace = replace;
      approval.previous = hash(bot.token_hash ?? "");
    }
    const code = random();
    const { internalAdapter } = await auth().$context;
    const saved = await internalAdapter.createVerificationValue({
      identifier: "mcp-code:" + hash(code),
      value: JSON.stringify(approval),
      expiresAt: new Date(Date.now() + 120000),
    });
    if (!saved) throw new HTTPException(500);
    redirect.searchParams.set("code", code);
  }
  return c.json({ redirect: redirect.href });
});

const invalid = { error: "invalid_grant" };
const tokenParams = z.object({
  client_id: z.string().min(1).max(2048),
  resource: z.string().optional(),
  scope: z.literal(scope).optional(),
});
const exchange = tokenParams.extend({
  grant_type: z.literal("authorization_code"),
  code: z.string().regex(/^[\w-]{43}$/),
  redirect_uri: z.string(),
  code_verifier: z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/),
});
const refresh = tokenParams.extend({
  grant_type: z.literal("refresh_token"),
  refresh_token: z.string().max(4096),
});

async function tokens(id: string, grant: string, client: string, audience: string) {
  const claims = { sub: id, grant, client_id: client, scope };
  const access_token = await sign("at+jwt", audience, claims, lifetime);
  const refresh_token = await sign("rt+jwt", audience, claims, 90 * 86400);
  return { access_token, refresh_token, token_type: "Bearer", expires_in: lifetime, scope };
}

// One revocable grant per connection. Its random ID survives refresh, while
// only the latest refresh token's digest is valid. Legacy hashes are plain hex.
const prefix = (grant: string) => "oauth:" + grant + ":";
oauth.post("/token", async (c) => {
  const body = new URLSearchParams(await c.req.text());
  if (new Set(body.keys()).size !== body.size) return c.json({ error: "invalid_request" }, 400);
  const result = z.discriminatedUnion("grant_type", [exchange, refresh]).safeParse(Object.fromEntries(body));
  if (!result.success) return c.json({ error: "invalid_request" }, 400);
  const data = result.data;
  if (data.grant_type === "authorization_code") {
    const { internalAdapter } = await auth().$context;
    const record = await internalAdapter.consumeVerificationValue("mcp-code:" + hash(data.code));
    if (!record) return c.json(invalid, 400);
    const approved: Approval = JSON.parse(record.value);
    if (
      approved.client !== data.client_id ||
      approved.redirect !== data.redirect_uri ||
      (data.resource && data.resource !== approved.resource) ||
      createHash("sha256").update(data.code_verifier).digest("base64url") !== approved.challenge
    )
      return c.json(invalid, 400);
    const id = approved.replace ?? randomUUID();
    const grant = randomUUID();
    const pair = await tokens(id, grant, approved.client, approved.resource);
    const digest = prefix(grant) + hash(pair.refresh_token);
    if (approved.replace) {
      const {
        rows: [bot],
      } = await db().query("SELECT token_hash FROM bots WHERE id=$1 AND owner_id=$2 AND bot_uuid=$3", [
        id,
        approved.owner,
        approved.botUuid,
      ]);
      if (!bot || hash(bot.token_hash ?? "") !== approved.previous) return c.json(invalid, 400);
      const updated = await db().query(
        "UPDATE bots SET token_hash=$1 WHERE id=$2 AND token_hash IS NOT DISTINCT FROM $3",
        [digest, id, bot.token_hash],
      );
      if (!updated.rowCount) return c.json(invalid, 400);
    } else {
      try {
        await createConnection(approved.owner, "Grok Bot", id, digest);
      } catch (e) {
        if (e instanceof HTTPException && e.status === 429)
          return c.json({ error: "access_denied", error_description: e.message }, 400);
        throw e;
      }
    }
    return c.json(pair);
  }

  // A refresh can omit resource. Preserve the original signed audience in all cases.
  const claims = await verify("rt+jwt", data.resource, data.refresh_token);
  if (
    !claims?.sub ||
    typeof claims.aud !== "string" ||
    typeof claims.grant !== "string" ||
    claims.client_id !== data.client_id
  )
    return c.json(invalid, 400);
  const pair = await tokens(claims.sub, claims.grant, data.client_id, claims.aud);
  const family = prefix(claims.grant);
  // An already-used refresh token revokes its own family, never a replacement grant.
  const {
    rows: [bot],
  } = await db().query(
    `UPDATE bots SET token_hash=CASE WHEN token_hash=$2 THEN $3 ELSE NULL END
      WHERE id=$1 AND starts_with(token_hash,$4) RETURNING token_hash`,
    [claims.sub, family + hash(data.refresh_token), family + hash(pair.refresh_token), family],
  );
  if (!bot?.token_hash) return c.json(invalid, 400);
  return c.json(pair);
});

export async function authenticatedBot(request: Request, botUuid?: string) {
  const token = request.headers.get("authorization")?.match(/^Bearer (\S+)$/i)?.[1];
  if (!token) return;
  if (!botUuid && /^gbm_[\w-]{43}$/.test(token))
    return (await db().query<Bot>("SELECT * FROM bots WHERE token_hash=$1", [hash(token)])).rows[0];
  const claims = await verify("at+jwt", resource(botUuid), token);
  if (!claims?.sub || typeof claims.grant !== "string" || claims.scope !== scope) return;
  const {
    rows: [bot],
  } = await db().query<Bot>("SELECT * FROM bots WHERE id=$1 AND starts_with(token_hash,$2)", [
    claims.sub,
    prefix(claims.grant),
  ]);
  if (bot && (!botUuid || !bot.bot_uuid || bot.bot_uuid === botUuid)) return bot;
}
