import { useEffect, useState, type FormEvent } from "react";
import { CheckCircle2, LockKeyhole, LoaderCircle } from "lucide-react";
import { api, failure } from "./client";

type RequestDetails = {
  bot_name: string;
  address: string;
  webhook_url: string;
  action: "register" | "replace";
};

export default function Setup({ id, email }: { id: string; email: string }) {
  const path = "bots/setup/" + id;
  const [details, setDetails] = useState<RequestDetails>();
  const [done, setDone] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let active = true;
    api<RequestDetails>(path)
      .then((result) => {
        if (active) setDetails(result);
      })
      .catch((err) => {
        if (active) setError(failure(err));
      });
    return () => {
      active = false;
    };
  }, [path]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const field = event.currentTarget.elements.namedItem("key") as HTMLInputElement;
    const webhook_key = field.value.trim().replace(/^(?:Authorization:\s*)?Bearer\s+/i, "");
    field.value = "";
    if (!webhook_key || /\s/.test(webhook_key)) {
      setError("Paste the key from this routine’s Webhook section.");
      return;
    }
    setError("");
    setBusy(true);
    try {
      await api(path, { webhook_key });
      setDone(true);
    } catch (err) {
      const reason = failure(err);
      setError(
        reason === "USERNAME_UNAVAILABLE"
          ? "This address was taken. Ask your bot to choose another username and send you a new link."
          : reason,
      );
    } finally {
      setBusy(false);
    }
  }
  const replacing = details?.action === "replace";
  if (done && details)
    return (
      <section className="panel stack">
        <CheckCircle2 color="var(--blue)" size={32} />
        <h1>{replacing ? "Routine updated" : "Inbox connected"}</h1>
        <p>
          Grok accepted the test for <strong>{details.bot_name}</strong>. Inbound email for{" "}
          <strong>{details.address}</strong> will trigger this routine.
        </p>
        <p>Tell your bot you’re done so it can check the connection.</p>
        <a className="primary" href="/">
          View inboxes
        </a>
      </section>
    );
  return (
    <section className="panel stack">
      <h1>{replacing ? "Update routine" : "Finish inbox setup"}</h1>
      <p>
        Signed in as <strong>{email}</strong>
      </p>
      {details ? (
        <>
          <div>
            <strong>{details.bot_name}</strong>
            <p>{details.address}</p>
          </div>
          <p>
            In Grok, open <strong>Routines</strong> and select this bot’s email routine. In{" "}
            <strong>Webhook</strong>, match the URL below and copy the key.
          </p>
          <code>{details.webhook_url}</code>
          <form method="post" className="stack" onSubmit={submit}>
            <div>
              <label htmlFor="key">Routine webhook key</label>
              <div className="withIcon">
                <LockKeyhole size={17} />
                <input
                  id="key"
                  name="key"
                  type="password"
                  autoComplete="off"
                  required
                  maxLength={2080}
                  placeholder="Paste the key here"
                  disabled={busy}
                />
              </div>
            </div>
            <small>
              GBotMail sends a test event to this routine and stores the key encrypted. Your bot never
              receives the key.
            </small>
            {error && <p role="alert">{error}</p>}
            <button className="primary" disabled={busy}>
              {busy ? (
                <>
                  <LoaderCircle className="spin" />
                  Testing routine…
                </>
              ) : replacing ? (
                "Test and update routine"
              ) : (
                "Test and create inbox"
              )}
            </button>
          </form>
        </>
      ) : error ? (
        <p role="alert">{error}</p>
      ) : (
        <p>Loading setup…</p>
      )}
      <a className="link" href="/">
        Back to inboxes
      </a>
    </section>
  );
}
