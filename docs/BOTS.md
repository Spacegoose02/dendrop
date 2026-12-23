# Bots

A bot is an account a program uses to post into server channels, with buttons people can
click. It's what lets Den Duty put **Approve** and **Send back** on a "Kit finished the dishes"
message, or answer a helpdesk ask in chat.

Incoming webhooks ([Server settings → Webhooks](../packages/web/src/Webhooks.tsx)) are still the
simplest way to post a one-way alert. Use a bot when something needs to answer, edit its
messages later, or hear clicks.

## Safety rules

- **Bots only live in server channels.** They can't sign in, can't be friends, and so are never
  in DMs, group chats, calls or anything end-to-end encrypted. Asking to friend one is refused.
- **Grown-ups only.** Kid accounts can't make bots. Making one needs a super admin, someone
  allowed to make servers, or someone who already owns or admins a server.
- **A server's owner or admins add a bot**, the way they'd add a member, and kick it the same
  way. They can add bots they own, bots marked *public*, or (super admins) any bot. A bot is
  always a plain member: it can't be made an admin or given the server. Locked channels stay
  hidden from it unless it's picked for them.
- **Reading is off by default, and each server decides.** A bot only hears about clicks on its
  own buttons, its own messages, and messages that speak to it: ones that @mention it or reply
  to one of its messages (not `@everyone`). Someone who does that is talking to the bot. Its owner can turn on *reads messages*, which means it
  **asks** to read; it then gets the text of what's said in the channels it can see only in
  servers whose owner or admins allow it. They tick that when adding it, or later under the bot
  in the Bots tab, and can take it back any time. A bot added before it asked doesn't start
  reading there until the server allows it.
- **Same rules as everyone.** Its messages go through the server's automod, and it can post
  30 times a minute in each server (300 a minute across all of them). Kids can click buttons only during their allowed hours, and people timed
  out can't click. A reply to a kid's click that trips their family filter isn't shown.
- **Tokens are secret.** Only a hash is stored; the token is shown once, and *New token* closes
  the old one's connections at once. Deleting a bot takes it out of every server; its messages
  stay.

## For super admins

Instance admin → **Bots** lists every bot on this Dendrop, with who made it, how many servers
it's in, and whether it's public or asks to read messages.

- **Public bots** (on by default): anyone who runs a server can add bots marked *public*. Off,
  bots only go in their maker's servers; ones already added stay.
- **Suspend** a bot: its token stops working at once (gateway connections close), it gets no
  events, its buttons say it isn't running, and it can't be added anywhere. It stays in its
  servers, so **Let back** undoes it. Both show in the instance audit log.

API: `GET /api/admin/bots`, `PUT /api/admin/bots` `{ publicBots }`,
`PUT /api/admin/bots/:id/suspended` `{ on }`.

## Making one

Server settings → **Bots** → *Make a bot*. It's added to that server and its token is shown
once. *Settings* on the bot sets its picture, description, events address, *reads messages* and
*public*, shows its signing secret, and makes a new token.

### Invite link

Each bot has a link: `https://<your dendrop>/add-bot/<bot id>`, shown in its *Settings*. Anyone
who owns a server, or can manage bots in one, opens it to see the bot, who made it, whether it
asks to read messages, and a list of their servers it isn't in yet; they pick one and tick
whether it may read messages there. It works for *public* bots, and for your own private bots
in your own servers. Adding (and later changing what it can do) shows in that server's audit
log. `GET /api/bots/:id/invite` gives what the page shows.

A bot's picture (PNG, JPEG, GIF or WebP, same size limit as people's) shows next to its messages
and in member lists. Only its owner can set it: `PUT /api/bots/:id/avatar` with the picture as
multipart form data, and `DELETE /api/bots/:id/avatar` to take it off.

## The bot API

Base: `https://<your dendrop>/api/bot/v1`, with the header `Authorization: Bot <token>`.
A session cookie never counts here, and a bot token counts nowhere else.

| Call | What it does |
| --- | --- |
| `GET /me` | The bot. |
| `GET /servers` | Servers it's in, with the channels it can see (each with its `id`) and `botAccess` `{ readsMessages }`: what that server lets it do. |
| `GET /channels/:channelId/messages?before=&after=&limit=` | History (needs *reads messages*, allowed by that server). Each message has `author` `{ id, username, displayName }`. `after` gives what came after a message, oldest first (`after=0`: from the start), to catch up. |
| `POST /channels/:channelId/messages` | `{ content, buttons?, replyTo? }`: posts in a text channel; `replyTo` (a message id there) makes it a reply. |
| `POST /channels/:channelId/typing` | Shows the bot typing for a few seconds. |
| `GET /channels/:channelId/threads?closed=` | The channel's threads (a forum's posts), most recently active first. `preview` is empty where it doesn't read messages. |
| `GET /threads/:id` | One thread. |
| `GET /threads/:id/messages?before=&after=&limit=` | A thread's history, like a channel's (same *reads messages* rule). |
| `POST /threads/:id/messages` | `{ content, buttons?, replyTo? }`: posts in a thread. Closed threads are read only. |
| `POST /threads/:id/typing` | Shows the bot typing in a thread. |
| `GET /mentions?after=&before=&limit=` | Messages that @mention the bot or reply to it, newest first, in every server, each with `place` (server, channel, thread) and `author`. `after` catches up on what it missed while offline. Needs no *reads messages*. |
| `GET /messages/:id` | One message: its own, one that speaks to it, or any where it reads messages. |
| `POST /messages/:id/reply` | `{ content, buttons?, ping? }`: replies where that message is (channel or thread). Pings its author unless `ping: false`. |
| `POST /messages/:id/thread` | `{ title? }`: starts a thread off a channel message, or gives the one it has. |
| `PUT /messages/:id/reactions/:emoji` | Reacts (`👍` URL-encoded, or a custom emoji token `<:name:id>`). `DELETE` takes it back. Gives the message's reactions. |
| `PATCH /messages/:id` | `{ content?, buttons? }`: edits its own message. `buttons: null` or `[]` removes them. |
| `DELETE /messages/:id` | Deletes its own message. |
| `POST /interactions/:id/reply` | `{ content }`: answers a click; only the clicker sees it. Once per click, within 15 minutes. |
| `GET /gateway?messages=` | WebSocket of events (send `{"type":"ping"}` to keep it alive). `?messages=mentions` sends only messages that speak to the bot, even where it reads everything. |

Posts, edits, replies, reactions and new threads all count toward the posting limit and go through
automod. For AI agents, [MCP.md](MCP.md) wraps all of this as tools.

### Mentions

Write `@username` in `content` to ping someone in the channel, the same as typing it in the app:
it's stored as a real mention (`<@userId>`, which also works if you know the id), so they get a
notification, it shows in their mentions inbox, and their notification settings and Do Not
Disturb are kept. Names that aren't in the channel stay plain text. `@everyone` never pings from
a bot. Edits work the same way, so a `PATCH` can add a mention.

To get a channel's ID, right-click the channel in the server's channel list and pick
**Copy channel ID**, or call `GET /servers` as the bot.

### Buttons

Up to 5 per message:

```json
{
  "content": "⏳ Kit finished 🍽️ Dishes, waiting for a grown-up to check",
  "buttons": [
    { "id": "approve:41", "label": "Approve", "style": "success" },
    { "id": "reject:41", "label": "Send back", "style": "danger" },
    { "url": "https://denduty.example/chores", "label": "Open Den Duty" }
  ]
}
```

`id` is what the bot gets back when it's clicked (letters, numbers, `. : - _`, up to 64).
`style` is `primary`, `secondary` (default), `success` or `danger`. `disabled: true` greys one
out. A button with `url` instead of `id` just opens the link.

### Events

Events come over the gateway and, if the bot has an **events address**, are POSTed there too:
`ready`, `message.created`, `message.updated`, `server.updated`, `server.removed` and
`interaction.created`. `message.created` comes for its own messages, messages that @mention it or
reply to it, and (where it reads messages) everyone else's, in channels and their threads. Each POST is JSON with these headers:

- `X-Dendrop-Event`: the event type
- `X-Dendrop-Timestamp`: Unix seconds
- `X-Dendrop-Signature`: `sha256=` + hex HMAC-SHA256 of `<timestamp>.<body>` with the signing secret

Check the signature (and that the timestamp is recent) before trusting a POST.

The events address has to be on the public internet unless a super admin turns on **Bots may use
local addresses** (Instance admin, Bots). Off, Dendrop refuses addresses like `localhost`,
`192.168.x.x`, `10.x.x.x`, Docker names like `http://mybot:3000`, and names that point at
them. That keeps people who can make bots from using Dendrop to reach your router or other
machines. Redirects aren't followed. A bot on the gateway (WebSocket) works from anywhere.

`server.updated` comes when the bot is added to a server and whenever a server changes what it
lets the bot do; `server.botAccess.readsMessages` says whether it reads messages there.

### For server admins

`POST /api/servers/:id/bots` takes `{ botId, readsMessages? }` (left out: allowed if the bot asks),
and `PATCH /api/servers/:id/bots/:botId` takes `{ readsMessages }`. Both need *Manage webhooks &
bots*. Each bot in `GET /api/servers/:id/bots` has `readsHere`.

### Clicks

A click sends the bot an `interaction.created` event:

```json
{ "type": "interaction.created", "interaction": {
  "id": 12, "botId": 5, "messageId": 301, "conversationId": 9, "serverId": 1, "channelId": 2,
  "buttonId": "approve:41", "role": "owner",
  "user": { "id": 1, "username": "mom", "displayName": "Mom" }, "createdAt": "…" } }
```

`role` is the clicker's role in the server, so a bot can, say, only let grown-ups approve.

- **Over the gateway**, answer with `POST /interactions/:id/reply` and edit the message with
  `PATCH /messages/:id`.
- **Over the events address**, Dendrop waits up to 3 seconds for the answer, which can be:

  ```json
  { "reply": "Approved. Kit gets +5 ✨", "update": { "content": "✅ Approved by Mom", "buttons": [] } }
  ```

If the bot has neither a gateway connection nor an events address, the click says the bot
isn't running.

## Example: a tiny gateway bot (Node)

```js
import WebSocket from "ws";
const BASE = "https://chat.example.net/api/bot/v1";
const headers = { authorization: `Bot ${process.env.TOKEN}`, "content-type": "application/json" };

const ws = new WebSocket(BASE.replace("http", "ws") + "/gateway", { headers });
setInterval(() => ws.send(JSON.stringify({ type: "ping" })), 25_000);
ws.on("message", async (raw) => {
  const e = JSON.parse(raw);
  if (e.type !== "interaction.created") return;
  const { id, messageId, user, role } = e.interaction;
  if (role === "member") {
    await fetch(`${BASE}/interactions/${id}/reply`, { method: "POST", headers, body: JSON.stringify({ content: "Only grown-ups can approve" }) });
    return;
  }
  await fetch(`${BASE}/messages/${messageId}`, { method: "PATCH", headers, body: JSON.stringify({ content: `✅ Approved by ${user.displayName}`, buttons: [] }) });
});
```

## Next

- Den Duty: post chore checks with Approve / Send back buttons and helpdesk answers through a
  bot instead of the plain "Den Duty" posts ([DENDUTY.md](DENDUTY.md)).
- Slash commands, and bots holding custom server roles once those land.
- Retrying events POSTed to an events address that didn't answer (for now, a bot catches up with
  `GET /mentions?after=` and history's `?after=`), and files from bots.
