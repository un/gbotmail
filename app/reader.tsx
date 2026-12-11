import { useEffect, useState } from "react";
import { ArrowLeft, Paperclip, RefreshCw, Search } from "lucide-react";
import type { InboxMessage, InboxThread } from "resend";
import { api, failure, type Bot } from "./client";

type Item = InboxThread | InboxMessage;
type Page = { data: Item[]; has_more: boolean };
const date = (value: string) =>
  new Date(value).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });

function Messages({ path, open }: { path: string; open: (thread: InboxThread) => void }) {
  const [items, setItems] = useState<Item[]>([]);
  const [after, setAfter] = useState("");
  const [busy, setBusy] = useState(true);
  const [more, setMore] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    api<Page>(path + (after ? "&after=" + after : ""))
      .then((page) => {
        if (!active) return;
        setItems((prev) => (after ? [...prev, ...page.data] : page.data));
        setMore(page.has_more);
      })
      .catch((err) => {
        if (active) setError(failure(err));
      })
      .finally(() => {
        if (active) setBusy(false);
      });
    return () => {
      active = false;
    };
  }, [path, after]);

  return (
    <div className="panel">
      {items.map((item) =>
        "email_count" in item ? (
          <button key={item.id} className="thread" onClick={() => open(item)}>
            <strong>{item.from || "Unknown sender"}</strong>
            <span>
              {item.subject || "(No subject)"} {item.email_count > 1 && <small>({item.email_count})</small>}
            </span>
            <small>
              {item.has_attachment && <Paperclip size={14} />} {date(item.received_at)}
            </small>
          </button>
        ) : (
          <article key={item.id}>
            <div className="row between">
              <strong>{item.from}</strong>
              <small>{date(item.received_at)}</small>
            </div>
            <small>To {item.to.join(", ")}</small>
            {!!item.cc.length && <small>Cc {item.cc.join(", ")}</small>}
            <div className="body">{item.text || "(No message body)"}</div>
            {item.attachments.map((file) => (
              <small key={file.id}>
                <Paperclip size={14} /> {file.filename || "Attachment"}
              </small>
            ))}
          </article>
        ),
      )}
      {busy ? (
        <p className="empty">Loading mail…</p>
      ) : error ? (
        <p className="empty" role="alert">
          {error}
        </p>
      ) : !items.length ? (
        <p className="empty">No messages here.</p>
      ) : (
        more && (
          <button
            className="link more"
            onClick={() => {
              setBusy(true);
              setAfter(items.at(-1)!.id);
            }}
          >
            Load more
          </button>
        )
      )}
    </div>
  );
}

export default function Reader({ bot }: { bot: Bot }) {
  const [thread, setThread] = useState<InboxThread>();
  const [folder, setFolder] = useState("inbox");
  const [search, setSearch] = useState("");
  const [q, setQ] = useState("");
  const [version, setVersion] = useState(0);
  const path =
    "bots/" +
    bot.id +
    "/threads" +
    (thread ? "/" + thread.id : "") +
    "?" +
    new URLSearchParams({ folder, q });
  return (
    <>
      <div className="row between title">
        <div>
          <h1>{bot.username}@gbot.email</h1>
          <small>{bot.name} · Read only</small>
        </div>
        <button className="icon" aria-label="Refresh mail" onClick={() => setVersion((v) => v + 1)}>
          <RefreshCw />
        </button>
      </div>
      {thread ? (
        <div className="stack toolbar">
          <button className="link" onClick={() => setThread(undefined)}>
            <ArrowLeft /> Back to {folder}
          </button>
          <h2>{thread.subject || "(No subject)"}</h2>
        </div>
      ) : (
        <div className="row between toolbar">
          <nav>
            {["inbox", "sent", "archive", "spam", "trash"].map((name) => (
              <button key={name} aria-pressed={name === folder} onClick={() => setFolder(name)}>
                {name}
              </button>
            ))}
          </nav>
          <form
            className="withIcon"
            onSubmit={(e) => {
              e.preventDefault();
              setQ(search);
            }}
          >
            <Search size={16} />
            <input
              aria-label="Search mail"
              type="search"
              placeholder="Search mail"
              maxLength={256}
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                if (!e.target.value) setQ("");
              }}
            />
          </form>
        </div>
      )}
      <Messages key={path + ":" + version} path={path} open={setThread} />
    </>
  );
}
