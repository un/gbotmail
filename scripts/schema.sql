CREATE TABLE IF NOT EXISTS bots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  name text NOT NULL,
  token_hash text UNIQUE,
  bot_uuid uuid UNIQUE,
  username text UNIQUE,
  inbox_id uuid UNIQUE,
  webhook text,
  provisioning_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((bot_uuid IS NULL) = (username IS NULL)),
  CHECK ((username IS NULL) = (webhook IS NULL)),
  CHECK (inbox_id IS NULL OR username IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS bots_owner ON bots(owner_id);
CREATE TABLE IF NOT EXISTS deliveries (
  email_id uuid NOT NULL,
  inbox_id uuid NOT NULL REFERENCES bots(inbox_id) ON DELETE CASCADE,
  lease_until timestamptz NOT NULL,
  delivered_at timestamptz,
  PRIMARY KEY (inbox_id, email_id)
);
CREATE TABLE IF NOT EXISTS send_counts (
  owner_id text PRIMARY KEY REFERENCES "user"(id) ON DELETE CASCADE,
  day date NOT NULL,
  count integer NOT NULL
);
CREATE INDEX IF NOT EXISTS pending_deliveries ON deliveries(inbox_id) WHERE delivered_at IS NULL;
