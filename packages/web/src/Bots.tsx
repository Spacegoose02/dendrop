import { useEffect, useRef, useState, type FormEvent } from "react";
import { BOT_LIMITS, LIMITS, type AdminBots, type Bot, type BotInvite, type ChatServer, type Message, type MessageButton, type NewBotToken } from "@dendrop/shared";
import { api } from "./api.ts";
import { Avatar } from "./Avatar.tsx";
import { Modal } from "./Modal.tsx";

/**
 * Instance admin, Bots: whether public bots can be added by anyone who runs a server, and every
 * bot on this Dendrop with a Suspend button.
 */
export function AdminBotsSection() {
  const [view, setView] = useState<AdminBots | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => void api<AdminBots>("/api/admin/bots").then(setView, (err: Error) => setError(err.message)), []);
  const act = async (fn: () => Promise<AdminBots>) => {
    setError(null);
    try {
      setView(await fn());
    } catch (err) {
      setError((err as Error).message);
    }
  };
  if (!view) return error ? <p className="error">{error}</p> : null;
  return (
    <>
      <div className="section-label">Bots</div>
      <div className="signin-switches">
        <label className="toggle">
          <input
            type="checkbox"
            checked={view.settings.publicBots}
            onChange={(e) => void act(() => api<AdminBots>("/api/admin/bots", { method: "PUT", body: { publicBots: e.target.checked } }))}
          />
          <span>
            <strong>Public bots</strong>
            <span className="muted small">Anyone who runs a server can add bots their makers marked public. Off: bots only go in their maker's servers (ones already added stay).</span>
          </span>
        </label>
        <label className="toggle">
          <input
            type="checkbox"
            checked={view.settings.localAddresses}
            onChange={(e) => void act(() => api<AdminBots>("/api/admin/bots", { method: "PUT", body: { localAddresses: e.target.checked } }))}
          />
          <span>
            <strong>Bots may use local addresses</strong>
            <span className="muted small">Lets a bot's events address be on this server's own network (localhost, your LAN, other containers). Turn on only if everyone who can make bots is trusted: they could reach your router or other machines.</span>
          </span>
        </label>
      </div>
      {error && <p className="error small">{error}</p>}
      {view.bots.length === 0 && <p className="muted small">No bots yet.</p>}
      {view.bots.map((b) => (
        <div key={b.id} className="member-row">
          <Avatar name={b.displayName} src={b.avatar} size={32} />
          <span className="nav-text">
            <span className="ellipsis">
              {b.displayName} <span className="bot-tag">bot</span> {b.suspended && <span className="muted small">· suspended</span>}
            </span>
            <span className="muted small">
              @{b.username} · by {b.owner?.displayName ?? "someone"} · {b.serverCount} {b.serverCount === 1 ? "server" : "servers"}
              {b.isPublic ? " · public" : ""}
              {b.readsMessages ? " · asks to read messages" : ""}
            </span>
          </span>
          <button
            className={`ghost small ${b.suspended ? "" : "danger"}`}
            onClick={() => {
              if (b.suspended || confirm(`Suspend ${b.displayName}? Its token stops working right away and it can't be added anywhere until you let it back.`)) {
                void act(() => api<AdminBots>(`/api/admin/bots/${b.id}/suspended`, { method: "PUT", body: { on: !b.suspended } }));
              }
            }}
          >
            {b.suspended ? "Let back" : "Suspend"}
          </button>
        </div>
      ))}
    </>
  );
}

/** A bot's invite link. Opening it shows AddBotDialog. */
export const botInviteLink = (botId: number) => `${location.origin}/add-bot/${botId}`;

/**
 * Opened from a bot's invite link (/add-bot/:id): who made the bot, what it asks for, and a
 * server to add it to, from the ones you can manage bots in.
 */
export function AddBotDialog({ botId, onClose, onAdded }: { botId: number; onClose: () => void; onAdded: (serverId: number) => void }) {
  const [invite, setInvite] = useState<BotInvite | null>(null);
  const [serverId, setServerId] = useState<number | null>(null);
  const [reads, setReads] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api<BotInvite>(`/api/bots/${botId}/invite`).then(
      (inv) => {
        setInvite(inv);
        setServerId(inv.servers[0]?.id ?? null);
      },
      (err: Error) => setError(err.message),
    );
  }, [botId]);

  const add = async () => {
    if (!invite || serverId === null) return;
    setBusy(true);
    setError(null);
    try {
      await api(`/api/servers/${serverId}/bots`, { body: { botId, readsMessages: invite.bot.readsMessages && reads } });
      onAdded(serverId);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const bot = invite?.bot;
  return (
    <Modal title={bot ? `Add ${bot.displayName} to a server` : "Add a bot"} onClose={onClose}>
      {error && <p className="error">{error}</p>}
      {!invite && !error && <p className="muted">Looking up the bot…</p>}
      {bot && (
        <div className="add-bot">
          <div className="member-row">
            <Avatar name={bot.displayName} src={bot.avatar} size={48} />
            <span className="nav-text">
              <span className="ellipsis">
                {bot.displayName} <span className="bot-tag">bot</span>
              </span>
              <span className="muted small">
                @{bot.username} · made by {bot.owner?.displayName ?? "someone"} · in {bot.serverCount} {bot.serverCount === 1 ? "server" : "servers"}
              </span>
            </span>
          </div>
          {bot.description && <p>{bot.description}</p>}
          <p className="muted small">
            It joins as a plain member: it can post and add buttons in channels it can see, never in DMs or encrypted chats, and you can remove it any time.
          </p>
          {invite.servers.length === 0 ? (
            <p className="muted">There's no server you can add it to. You need to own or manage bots in a server it isn't in yet.</p>
          ) : (
            <>
              <label>
                Server
                <select value={serverId ?? ""} onChange={(e) => setServerId(Number(e.target.value))}>
                  {invite.servers.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </select>
              </label>
              {bot.readsMessages && (
                <label className="check bot-ask">
                  <input type="checkbox" checked={reads} onChange={(e) => setReads(e.target.checked)} />
                  It asks to read messages. Let it read everything said in the channels it can see there
                </label>
              )}
              <button className="primary wide" disabled={busy || serverId === null} onClick={() => void add()}>
                Add to server
              </button>
            </>
          )}
        </div>
      )}
    </Modal>
  );
}

interface ServerBots {
  bots: Bot[];
  addable: Bot[];
  canMake: boolean;
}

const when = (iso: string) => new Date(iso).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

/**
 * Server settings, Bots (owner and admins): make a bot, add one to this server, and manage the
 * ones you own. A bot posts through the bot API with its token, which is shown once.
 */
export function BotsTab({ server }: { server: ChatServer }) {
  const [data, setData] = useState<ServerBots | null>(null);
  const [fresh, setFresh] = useState<NewBotToken | null>(null);
  const [username, setUsername] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);

  const load = () => void api<ServerBots>(`/api/servers/${server.id}/bots`).then(setData, (err: Error) => setError(err.message));
  useEffect(load, [server.id]);

  const run = async (fn: () => Promise<unknown>) => {
    setError(null);
    try {
      await fn();
      load();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const create = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const made = await api<NewBotToken>("/api/bots", { body: { username: username.trim(), displayName: displayName.trim() || undefined } });
      await api(`/api/servers/${server.id}/bots`, { body: { botId: made.bot.id } });
      setFresh(made);
      setCopied(null);
      setUsername("");
      setDisplayName("");
    });
  };

  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(text);
    } catch {
      /* select it by hand */
    }
  };

  return (
    <div className="server-settings">
      <p className="muted small">
        A bot is an account a program uses to post here, with buttons people can click (approve a chore, answer a question). Bots only live in server
        channels: they can't be friends, so they never see DMs or encrypted chats. A bot only gets the text of what people say here when it asks to
        read messages and you allow it below; otherwise it only hears about clicks on its own buttons.
      </p>
      {error && <p className="error">{error}</p>}

      {fresh && (
        <div className="webhook-fresh">
          <strong>Copy {fresh.bot.displayName}'s token now. It won't be shown again.</strong>
          <div className="webhook-url">
            <input readOnly value={fresh.token} onFocus={(e) => e.target.select()} aria-label="Bot token" />
            <button className="primary small-button" onClick={() => void copy(fresh.token)}>
              {copied === fresh.token ? "Copied" : "Copy"}
            </button>
          </div>
          <p className="muted small">
            The bot sends it as <code>Authorization: Bot &lt;token&gt;</code> to <code>{location.origin}/api/bot/v1</code>. See docs/BOTS.md for the API.
          </p>
          <button className="ghost small" onClick={() => setFresh(null)}>
            Done
          </button>
        </div>
      )}

      {data && data.bots.length === 0 && <p className="muted">No bots in this server yet.</p>}
      {data?.bots.map((b) => <BotRow key={b.id} bot={b} server={server} run={run} onToken={setFresh} />)}

      {data && data.addable.length > 0 && (
        <>
          <h4>Add a bot</h4>
          {data.addable.map((b) => (
            <AddableBot key={b.id} bot={b} add={(readsMessages) => run(() => api(`/api/servers/${server.id}/bots`, { body: { botId: b.id, readsMessages } }))} />
          ))}
        </>
      )}

      {data?.canMake && (
        <>
          <h4>Make a bot</h4>
          <form className="webhook-new" onSubmit={create}>
            <input value={username} onChange={(e) => setUsername(e.target.value)} maxLength={LIMITS.usernameLength} placeholder="username" aria-label="Bot username" required />
            <input value={displayName} onChange={(e) => setDisplayName(e.target.value)} maxLength={LIMITS.displayNameLength} placeholder="Display name" aria-label="Bot name" />
            <button className="primary small-button" disabled={username.trim().length < 2}>
              Make bot
            </button>
          </form>
        </>
      )}
    </div>
  );
}

/** A bot you could add, with what it asks for. Reading messages is only allowed if you tick it. */
function AddableBot({ bot, add }: { bot: Bot; add: (readsMessages: boolean) => Promise<void> }) {
  const [reads, setReads] = useState(false);
  return (
    <div className="bot-row">
      <div className="member-row">
        <Avatar name={bot.displayName} src={bot.avatar} size={32} />
        <span className="nav-text">
          <span className="ellipsis">
            {bot.displayName} <span className="bot-tag">bot</span>
          </span>
          <span className="muted small">
            @{bot.username} · by {bot.owner?.displayName ?? "someone"}
            {bot.description ? ` · ${bot.description}` : ""}
          </span>
        </span>
        <button className="primary small-button" onClick={() => void add(bot.readsMessages && reads)}>
          Add
        </button>
      </div>
      {bot.readsMessages && (
        <label className="check bot-ask">
          <input type="checkbox" checked={reads} onChange={(e) => setReads(e.target.checked)} />
          It asks to read messages. Let it read everything said in the channels it can see here
        </label>
      )}
    </div>
  );
}

function BotRow({ bot, server, run, onToken }: { bot: Bot; server: ChatServer; run: (fn: () => Promise<unknown>) => Promise<void>; onToken: (t: NewBotToken) => void }) {
  const [open, setOpen] = useState(false);
  const [eventsUrl, setEventsUrl] = useState(bot.eventsUrl ?? "");
  const [description, setDescription] = useState(bot.description);
  const mine = bot.signingSecret !== undefined;
  const patch = (body: object) => run(() => api(`/api/bots/${bot.id}`, { method: "PATCH", body }));
  const pictureInput = useRef<HTMLInputElement>(null);
  const setPicture = (file: File | null) =>
    run(async () => {
      if (!file) return api(`/api/bots/${bot.id}/avatar`, { method: "DELETE" });
      const form = new FormData();
      form.append("file", file);
      const res = await fetch(`/api/bots/${bot.id}/avatar`, { method: "PUT", credentials: "same-origin", body: form });
      if (!res.ok) throw new Error(((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? res.statusText);
    });

  return (
    <div className="bot-row">
      <div className="member-row">
        <Avatar name={bot.displayName} src={bot.avatar} size={32} />
        <span className="nav-text">
          <span className="ellipsis">
            {bot.displayName} <span className="bot-tag">bot</span> {bot.readsMessages && bot.readsHere && <span className="muted small">· reads messages here</span>}
          </span>
          <span className="muted small">
            @{bot.username} · by {bot.owner?.displayName ?? "someone"} · {bot.suspended ? "suspended by a super admin" : bot.online ? "running" : "not connected"}
            {bot.lastSeenAt ? ` · last seen ${when(bot.lastSeenAt)}` : ""}
          </span>
        </span>
        {mine && (
          <button className="ghost small" onClick={() => setOpen(!open)} aria-expanded={open}>
            {open ? "Close" : "Settings"}
          </button>
        )}
        <button
          className="ghost small danger"
          onClick={() => {
            if (confirm(`Take ${bot.displayName} out of ${server.name}? Its messages stay.`)) void run(() => api(`/api/servers/${server.id}/bots/${bot.id}`, { method: "DELETE" }));
          }}
        >
          Remove
        </button>
      </div>
      {bot.readsMessages && (
        <label className="check bot-ask">
          <input
            type="checkbox"
            checked={!!bot.readsHere}
            onChange={(e) => void run(() => api(`/api/servers/${server.id}/bots/${bot.id}`, { method: "PATCH", body: { readsMessages: e.target.checked } }))}
          />
          It asks to read messages. Let it read everything said in the channels it can see here
        </label>
      )}
      {open && mine && (
        <div className="bot-settings">
          <div className="bot-picture">
            <Avatar name={bot.displayName} src={bot.avatar} size={56} />
            <button className="ghost small" onClick={() => pictureInput.current?.click()}>
              {bot.avatar ? "Change picture" : "Add picture"}
            </button>
            {bot.avatar && (
              <button className="ghost small" onClick={() => void setPicture(null)}>
                Remove picture
              </button>
            )}
            <input
              ref={pictureInput}
              type="file"
              accept="image/png,image/jpeg,image/gif,image/webp"
              hidden
              aria-label="Bot picture"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) void setPicture(file).then(() => (e.target.value = ""));
              }}
            />
          </div>
          <label>
            Description
            <input value={description} maxLength={BOT_LIMITS.description} onChange={(e) => setDescription(e.target.value)} onBlur={() => description !== bot.description && void patch({ description })} />
          </label>
          <label>
            Events address <span className="muted small">(optional: events and clicks are POSTed here, signed)</span>
            <input
              value={eventsUrl}
              placeholder="https://…"
              onChange={(e) => setEventsUrl(e.target.value)}
              onBlur={() => eventsUrl !== (bot.eventsUrl ?? "") && void patch({ eventsUrl: eventsUrl.trim() || null })}
            />
          </label>
          <label>
            Invite link <span className="muted small">({bot.isPublic ? "anyone who runs a server here can add it with this" : "for your own servers; make it public to share it"})</span>
            <input readOnly value={botInviteLink(bot.id)} onFocus={(e) => e.target.select()} />
          </label>
          {bot.signingSecret && (
            <label>
              Signing secret
              <input readOnly value={bot.signingSecret} onFocus={(e) => e.target.select()} />
            </label>
          )}
          <label className="check">
            <input type="checkbox" checked={bot.readsMessages} onChange={(e) => void patch({ readsMessages: e.target.checked })} />
            Asks to read messages: each server it's in decides whether to allow it
          </label>
          <label className="check">
            <input type="checkbox" checked={bot.isPublic} onChange={(e) => void patch({ isPublic: e.target.checked })} />
            Anyone who runs a server here can add it
          </label>
          <div className="row-actions">
            <button
              className="ghost small"
              onClick={() => {
                if (confirm(`Give ${bot.displayName} a new token? The old one stops working right away.`)) {
                  void run(async () => onToken(await api<NewBotToken>(`/api/bots/${bot.id}/token`, { body: {} })));
                }
              }}
            >
              New token
            </button>
            <button
              className="ghost small danger"
              onClick={() => {
                if (confirm(`Delete ${bot.displayName}? It leaves every server; its messages stay.`)) void run(() => api(`/api/bots/${bot.id}`, { method: "DELETE" }));
              }}
            >
              Delete bot
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/** The window event Shell fires when a bot replies to one of your clicks later. */
export const BOT_REPLY_EVENT = "dendrop:bot-reply";
export interface BotReplyDetail {
  messageId: number;
  content: string;
}

/** A bot message's buttons. A click tells the bot; its reply shows here, only to you. */
export function MessageButtons({ m }: { m: Message }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [reply, setReply] = useState<{ text: string; error?: boolean } | null>(null);

  useEffect(() => {
    const on = (e: Event) => {
      const d = (e as CustomEvent<BotReplyDetail>).detail;
      if (d.messageId === m.id) setReply({ text: d.content });
    };
    window.addEventListener(BOT_REPLY_EVENT, on);
    return () => window.removeEventListener(BOT_REPLY_EVENT, on);
  }, [m.id]);

  if (!m.buttons?.length && !reply) return null;
  const click = async (b: MessageButton) => {
    if (!b.id) return;
    setBusy(b.id);
    setReply(null);
    try {
      const r = await api<{ reply: string | null }>(`/api/messages/${m.id}/buttons/${encodeURIComponent(b.id)}`, { body: {} });
      if (r.reply) setReply({ text: r.reply });
    } catch (err) {
      setReply({ text: (err as Error).message, error: true });
    } finally {
      setBusy(null);
    }
  };
  return (
    <>
      {!!m.buttons?.length && (
      <div className="msg-buttons">
        {m.buttons.map((b, i) =>
          b.url ? (
            <a key={i} className={`msg-button ${b.style}`} href={b.url} target="_blank" rel="noopener noreferrer">
              {b.label} ↗
            </a>
          ) : (
            <button key={b.id} className={`msg-button ${b.style}`} disabled={b.disabled || busy !== null} onClick={() => void click(b)}>
              {busy === b.id ? "…" : b.label}
            </button>
          ),
        )}
      </div>
      )}
      {reply && (
        <p className={`msg-bot-reply small ${reply.error ? "error" : ""}`}>
          {reply.text} <span className="muted">· only you can see this</span>
        </p>
      )}
    </>
  );
}
