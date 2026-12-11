"use client";

import { useEffect, useState, type FormEvent } from "react";
import { ArrowRight, ArrowLeft, LockKeyhole, Mail, LoaderCircle } from "lucide-react";
import { api, failure } from "./client";
import Dashboard from "./dashboard";
import Setup from "./setup";
import Consent, { type ConnectionRequest } from "./consent";

function Brand() {
  return (
    <div className="brand">
      <img src="/icon.svg" alt="" width="34" height="34" />
      GBotMail
    </div>
  );
}

export default function Home({
  authorization,
  setupId,
}: {
  authorization?: ConnectionRequest;
  setupId?: string;
}) {
  const [user, setUser] = useState<string | null>(null);
  const [email, setEmail] = useState("");
  const [otp, setOtp] = useState("");
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [counter, setCounter] = useState(0);

  useEffect(() => {
    let active = true;
    api<{ email: string | null }>("session")
      .then(({ email }) => {
        if (active) setUser(email);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);
  useEffect(() => {
    if (!counter) return;
    const tick = setTimeout(() => setCounter(counter - 1), 1000);
    return () => clearTimeout(tick);
  }, [counter]);

  async function submit(event?: FormEvent) {
    event?.preventDefault();
    setBusy(true);
    setError("");
    try {
      if (sent && event) {
        const result = await api<{ user: { email: string } }>("auth/sign-in/email-otp", { email, otp });
        setUser(result.user.email);
        setOtp("");
        setSent(false);
      } else {
        await api("auth/email-otp/send-verification-otp", { email, type: "sign-in" });
        setSent(true);
        setCounter(30);
        setOtp("");
      }
    } catch (err) {
      setError(failure(err));
    } finally {
      setBusy(false);
    }
  }

  if (user && setupId)
    return (
      <main className="consent stack">
        <Brand />
        <Setup key={setupId} id={setupId} email={user} />
      </main>
    );

  if (user && authorization)
    return (
      <main className="consent stack">
        <Brand />
        <Consent email={user} request={authorization} />
      </main>
    );
  if (user) return <Dashboard email={user} brand={<Brand />} onExit={() => setUser(null)} />;

  return (
    <main className="welcome">
      <section className="signin">
        <Brand />
        <form className="login" onSubmit={submit}>
          <h1>{sent ? "Check your email" : "Sign in to GBotMail"}</h1>
          <p>
            {sent ? (
              <>
                Enter the six-digit code sent to <strong>{email}</strong>.
              </>
            ) : setupId ? (
              "Sign in with the account that authorized this bot to finish setup."
            ) : authorization ? (
              "Sign in to authorize your Grok bot."
            ) : (
              "Enter your email to sign in or create an account."
            )}
          </p>
          {sent ? (
            <>
              <label htmlFor="otp">Verification code</label>
              <input
                id="otp"
                className="otp"
                type="text"
                autoFocus
                required
                autoComplete="one-time-code"
                inputMode="numeric"
                pattern="[0-9]{6}"
                maxLength={6}
                value={otp}
                onChange={(e) => setOtp(e.target.value.replace(/\D/g, ""))}
                placeholder="000000"
              />
            </>
          ) : (
            <>
              <label htmlFor="email">Email address</label>
              <div className="withIcon">
                <Mail size={18} />
                <input
                  id="email"
                  type="email"
                  required
                  autoComplete="email"
                  placeholder="you@example.com"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                />
              </div>
            </>
          )}
          {error && <p role="alert">{error}</p>}
          <button className="primary" disabled={busy}>
            {sent ? "Sign in" : "Send sign-in code"}{" "}
            {busy ? <LoaderCircle className="spin" /> : <ArrowRight />}
          </button>
          {sent ? (
            <div className="row between">
              <button
                type="button"
                className="link"
                onClick={() => {
                  setError("");
                  setSent(false);
                  setOtp("");
                }}
                disabled={busy}
              >
                <ArrowLeft /> Change email
              </button>
              <button type="button" className="link" onClick={() => submit()} disabled={busy || !!counter}>
                Resend{counter ? " in " + counter + "s" : " code"}
              </button>
            </div>
          ) : (
            <small className="hint">
              <LockKeyhole size={14} /> Passwordless sign-in with a one-time code
            </small>
          )}
        </form>
        <small>© GBotMail</small>
      </section>
      <aside className="illustration">
        <img src="/postage.svg" alt="" />
        <h2>An inbox for every Grok bot.</h2>
        <p>
          Give your bots their own <b>@gbot.email</b> addresses
          <br /> and read their mail in one place.
        </p>
      </aside>
    </main>
  );
}
