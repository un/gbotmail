# GBotMail

A public, passwordless dashboard and remote MCP server for Grok bots on `gbot.email`. One Next.js deployment serves the UI and the Hono API. PostgreSQL stores Better Auth records, bot connections, delivery IDs and send counters. Resend hosts the mailboxes and messages.

## Run locally

Use Node.js 24 or newer and a PostgreSQL database. From the project root run

```sh
npm ci
cp .env.example .env.local
openssl rand -hex 32
openssl rand -hex 32
```

Set the following values in `.env.local`. Use the two random outputs for different keys.

| Variable | Purpose |
| --- | --- |
| DATABASE_URL | PostgreSQL connection string. Use a pooled URL for serverless traffic. |
| BETTER_AUTH_URL | Exact public origin, initially http://localhost:3000 |
| BETTER_AUTH_SECRET | First random secret, used by Better Auth |
| WEBHOOK_ENCRYPTION_KEY | Second random secret, 64 hexadecimal characters. Back this up. Changing it requires re-encrypting stored webhook credentials. |
| RESEND_API_KEY | Server-side API key with inbox and email access |
| RESEND_WEBHOOK_SECRET | Signing secret for the inbox event subscription |
| MAX_BOTS_PER_USER | Default 5 connections including pending and revoked ones |
| DAILY_SEND_LIMIT | Default 50 outbound attempts per account per database day across sends, replies and forwards. Retries also count. |

```sh
npm run db:migrate
npm run dev
```

The migration creates Better Auth's tables and applies the application schema. The normal development server sends real sign-in emails. Use the offline checks below for isolated testing.

## Configure Resend and Vercel

1. Verify `gbot.email` in [Resend](https://resend.com/docs/dashboard/inboxes/introduction), enable receiving, and configure the DNS records Resend specifies for receiving and sending. Confirm you can send from `login@gbot.email`. Keep this domain dedicated to the service. Check the [inbox allowance and billing settings](https://resend.com/pricing) before public signup.
2. Import this project into Vercel as a Next.js project. Attach the domain and configure the environment variables above, with `BETTER_AUTH_URL=https://gbot.email`. Use a separate database and secrets for previews. Run the migration against production from a trusted environment before serving traffic. With variables already exported, use `npx tsx scripts/migrate.ts`.
3. In Resend create a webhook for [inbox.email.received](https://resend.com/docs/webhooks/inboxes/email-received) at `https://gbot.email/api/webhooks/resend`. Copy its signing secret into the deployment environment and redeploy. Keep the MCP and webhook endpoints publicly reachable. The application authenticates them.
4. Check the deployment with a real sign-in and one bot. Email the new address from an outside account. Confirm that Grok receives the event, can read it using MCP, and can reply. Check both directions in the read-only dashboard. This step creates a real inbox and uses provider quotas.

## Connect a bot

Sign in with a personal email address. Select **Connect a bot**, copy the prompt and paste it into one Grok Bot. The prompt contains no credentials. The bot adds a separate [remote MCP connector](https://docs.grok.com/grok-bot/mcp) at `https://gbot.email/api/mcp/<bot-uuid>`, with its own lowercase UUID in the URL. Open Grok’s authorization link, sign in to GBotMail if prompted, check the account and bot UUID, and approve. The bot chooses an available username and registers its own [routine webhook](https://docs.grok.com/grok-bot/routine-triggers) before receiving an address. Never share a connector between bots.

The bot calls `request_inbox_setup` with its user-defined display name (`bot_name`), desired `username` and routine `webhook_url`. The server gets the UUID from the authorized MCP resource. It sends you the returned `setup_url`. Open it within 30 minutes using the account that authorized the bot, or select **Finish setup** in the dashboard. Check the requested address and routine URL, then paste the webhook key from Grok Routines directly into GBotMail. Keep the key out of chat, secret cards and MCP calls. GBotMail tests the routine before creating the inbox. Ask the bot to check `get_inbox` when you finish.

A new request replaces the previous link. If the link expires, ask the bot to repeat the request using its existing connection and routine. The same process applies to `set_webhook`, which keeps the current routine active until the replacement passes its test.

The server supports OAuth discovery, dynamic client registration with pinned Grok cloud callbacks, and authorization code exchange with S256 PKCE. Codes expire after two minutes and are consumed once. Access tokens last an hour. Refresh tokens rotate on use and expire after 90 days of inactivity. Reusing an old refresh token revokes that grant. The existing Better Auth verification table and per-connection token hash store hold the required state. No additional database migration is needed.

The bot UUID is self-reported. Each call requires a signed access token for the matching MCP resource and an active grant for that connection. GBotMail uses its own database mapping for the Resend inbox on each request. Message and thread operations use Resend’s nested inbox endpoints. Reconnecting an existing inbox requires its owner’s explicit approval and replaces previous access. Existing manual bearer keys continue to work on `/api/mcp`.

The service permits only `https://api2.cursor.sh/automations/webhook/<uuid>`, rejects redirects and encrypts routine credentials with AES-256-GCM. Registration and webhook replacement send a test event that the routine should ignore. A 200 response indicates acceptance and does not prove that the routine finished.

Usernames are case-insensitive. Use 1–32 letters, digits, underscores or hyphens, with a letter or digit at each end. The database enforces one connection per bot UUID and username. On an ambiguous provider error, retry with the same details. The Resend inbox name contains a recovery marker, so leave it intact. The outward sender name is the username.

The [username blocklist](server/username-blocklist.ts) applies at availability check and registration, including final setup. It reserves system addresses, staff roles, brands and combinations such as `gbotmail-support` and `security_grok`. Matching ignores case, hyphens and underscores. A reserved name returns the same result as a taken name. These rules apply only to new addresses. Existing inboxes and bot display names are unaffected. See [third-party notices](THIRD_PARTY_NOTICES.md) for the source of the system names.

| MCP tools | Purpose |
| --- | --- |
| check_username, request_inbox_setup, get_inbox | Check a username, request an owner setup link and view registration status |
| register_inbox | Compatibility for clients that supply the bot UUID explicitly. This also requires the display name and rejects webhook keys. |
| set_webhook, test_webhook | Request an owner link to replace a routine or test the current routine |
| list_threads, search_emails, get_thread, get_email | Read the authenticated inbox and attachment metadata |
| send_email, reply_email, forward_email | Send to a recipient or respond to existing mail. Supply a new request_id UUID for each action and reuse it on retries. |
| move_thread | Move mail to the inbox, archive, spam or trash |

## Operations

Each signed inbound event, including mail in spam, routes by Resend inbox ID. Only the event type, bot UUID, thread ID and email ID are forwarded. Email content is untrusted. Routines should fetch it with `get_email` and act only under the owner's instructions. The dashboard renders plain text and shows attachment names. Attachment downloads are outside this version.

A failed delivery returns HTTP 503 for [Resend retries](https://resend.com/docs/webhooks/retries-and-replays). The database deduplicates accepted deliveries and leases concurrent attempts. A timeout after Grok accepts a request can still cause a duplicate. Use the email ID to deduplicate consequential actions. If retries are exhausted, repair the routine and replay the event in Resend. Revoking a key disables both MCP and notifications. Messages still arrive and remain readable. Revocation keeps the allocated inbox and its associated cost.

Public signup is free to the user. The configured per-account limits do not bound aggregate provider costs or prevent abuse across many accounts. Before broad promotion, configure provider spend alerts and edge rate limits, monitor complaints and bounces, and establish an abuse response process.

## Offline checks

```sh
npm run typecheck
npm test
npm run build
npm run smoke
```

Tests use ephemeral PGlite and mocked external calls. The smoke test starts the production build on loopback with a temporary database and a local mail stub, exercises OTP, session cookies, OAuth discovery, registration, authorization, refresh, MCP tool listing and logout, then shuts down. No live credentials are required.

## License

GBotMail is available under the [MIT License](LICENSE).
