import { useEffect, useState } from "react";
import { api, failure, type Bot } from "./client";
import type { authorization } from "../server/oauth";

export type ConnectionRequest = NonNullable<Awaited<ReturnType<typeof authorization>>>;

export default function Consent({ email, request }: { email: string; request: ConnectionRequest }) {
  const [existing, setExisting] = useState<Bot | null>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    api<Bot[]>("bots")
      .then((bots) => {
        if (active) setExisting(bots.find((b) => b.bot_uuid === request.botUuid) ?? null);
      })
      .catch((err) => {
        if (active) setError(failure(err));
      });
    return () => {
      active = false;
    };
  }, [request.botUuid]);

  async function decide(allow: boolean) {
    setBusy(true);
    setError("");
    try {
      const { redirect } = await api<{ redirect: string }>("oauth/consent", {
        request,
        allow,
        email,
        replace: existing?.id,
      });
      window.location.replace(redirect);
    } catch (err) {
      setError(failure(err));
      setBusy(false);
    }
  }
  return (
    <section className="panel stack">
      <h1>{existing ? "Reconnect Grok Bot?" : "Authorize Grok Bot?"}</h1>
      <p>
        Signed in as <strong>{email}</strong>
      </p>
      {request.botUuid && (
        <div>
          <label>Grok Bot UUID</label>
          <code>{request.botUuid}</code>
        </div>
      )}
      {existing ? (
        <p>
          This will replace the previous connection for <strong>{existing.username}@gbot.email</strong>.
        </p>
      ) : (
        <p>This bot can register one new @gbot.email address. It won’t have access to your other inboxes.</p>
      )}
      <p>
        It can read, send, forward and organize its mail, and manage the routine that handles incoming
        messages.
      </p>
      <small>Only approve a connection you started. You can revoke access in your dashboard.</small>
      {error && <p role="alert">{error}</p>}
      <div className="row">
        <button className="secondary" disabled={busy} onClick={() => decide(false)}>
          Deny
        </button>
        <button className="primary" disabled={busy || existing === undefined} onClick={() => decide(true)}>
          {existing ? "Reconnect bot" : "Authorize bot"}
        </button>
      </div>
    </section>
  );
}
