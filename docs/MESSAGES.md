# Search, replies, mentions, send later, disappearing messages, notifications, formatting and link previews

Everyday message features. Everything here respects end-to-end encryption: the server never
reads an encrypted chat to make any of it work.

## Notes to self

**Notes to self** sits under *Saved messages* in the Direct messages sidebar. It's a private chat
with only you in it: jot things down, or pass links, pictures and files between your phone and
PC. It works like any DM (replies, edits, search, reminders, end-to-end encryption once you've set
it up), it's made the first time you open it, and it never counts as unread. There are no calls
in it. In the API, `POST /api/conversations` with your own `userId` opens it, and the
conversation comes back with `isNotes: true`.

## Send later

Type a message and press **🕒** next to Send to schedule it: in 20 minutes, in 1 or 3 hours, this
evening, tomorrow morning, next week, or any date and time up to a year ahead. A line above the
message box says what's waiting in that chat; **See scheduled** lists them, where you can edit the
words or time, send one right now, or cancel it. Only you see a scheduled message until it goes
out, and then it's a normal message, sent as you.

- **Text only** for now: messages with files can't be scheduled yet. A reply stays a reply.
- **Encrypted chats stay encrypted.** The app encrypts the message when you schedule it and the
  server keeps only the ciphertext. If the chat's key changes before it goes out, it can't be sent;
  edit it (the app encrypts it again) and it goes at its time.
- **Same rules as sending now.** When its time comes it's checked like any message: you're still in
  the chat, nobody blocked anyone, kids' chat hours and family filter, read-only and closed
  channels, and automod. If one says no, it stays in the list with why, your phone gets a ping,
  and it waits for you to edit, retry (**Send now**) or cancel it. Slowmode just makes it wait.
- Up to 100 scheduled messages per person. They're checked every 15 seconds, so one can go out a
  few seconds after its minute.

API: `GET /api/scheduled` (`?conversationId=` for one chat), `POST /api/conversations/:id/scheduled`
with `{ body, keyVersion?, mentions?, mentionsEveryone?, replyToId?, sendAt }`,
`PATCH /api/scheduled/:id` (`{ body, keyVersion, ... }` together and/or `sendAt`; clears an error),
`POST /api/scheduled/:id/send` and `DELETE /api/scheduled/:id`. Your devices hear
`scheduled.updated` and `scheduled.removed` on the gateway.

## Disappearing messages

The ⏳ in a DM's or group chat's header sets how long new messages last: 5 minutes, 1 hour,
8 hours, 1 day, 1 week or 4 weeks, or off. Anyone in the chat can change it, and everyone sees
a line above the message box while it's on.

- Each message gets its own timer when it's sent, so changing the setting doesn't touch
  messages already sent, and turning it off keeps the ones still counting down on their timer.
- When the time is up the server deletes the message for everyone, with its files, reactions
  and earlier versions, within about 15 seconds. The apps hide it at that moment.
- Encrypted chats work the same way: the server only knows when, never what.
- Not in a chat with a kid account, since parents' oversight relies on messages staying
  ([KIDS.md](KIDS.md)). Linking a kid to a parent turns it off in that kid's chats.
- Like any app, it can't stop someone from taking a screenshot or copying a message first.

## Search

Press **Ctrl+F** (or Ctrl+K, or the 🔍 in a chat's header). Search covers:

- **Server channels and threads** you can see (locked channels follow who can see them), and
  **DMs and group chats that aren't end-to-end encrypted** (yet). The server keeps a full-text
  index (SQLite FTS5) of plain messages only. Filters: where (this chat, this server, or
  everywhere), who sent it, and whether it has a link, a file or a picture. The last word you
  type matches as a prefix, and `"quoted words"` must appear together.
- **Encrypted chats are searched on your device.** Searching an encrypted chat downloads its
  history (up to the latest 3000 messages), decrypts it in the app and looks there, so the server
  never sees the words or the results. Decrypted history is kept in memory only, for the session.
  In "Everywhere", tick *Also search my encrypted chats on this device* to include them.

Click a result to jump to it: the chat opens, loads older messages until it reaches it, and
highlights it. Kids' results are masked by their family filter, like everything they read.

API: `GET /api/search?q=&conversationId=&serverId=&authorId=&has=link|file|image&before=`
returns `{ hits: SearchHit[], next }` (pass `next` as `before` for the next page).

## Replies and @mentions

Hover a message and press ↩ to reply. The reply shows a line with what it answers; click it to
jump there. By default the person you answer is pinged; the **@ On / @ Off** switch above the
composer turns that off for one reply.

Type `@` for a list of people in the chat, or `@everyone`. Mentions are stored as `<@userId>`
so they keep working when someone changes their name, and show as `@Name`. Messages that ping
you are highlighted.

- In **group chats** anyone can use `@everyone`.
- In **servers**, `@everyone` only pings when the sender has the new **Mention @everyone**
  permission (the owner and admins always do). Without it, the message still posts but pings no
  one.
- **Encrypted chats:** the server can't read the text, so the app tells it who the message pings
  (just the user ids), and the reply's message id. Nothing else about the content leaves the
  device. Pings are always kept to people in the conversation.

API: `POST /api/conversations/:id/messages` takes `replyToId`, `replyPing` (default true) and,
for encrypted messages, `mentions` (user ids) and `mentionsEveryone`. Messages carry `replyTo`,
`mentions` and `mentionsEveryone`.

## Notification settings

The 🔔 in a chat's header sets how much you hear about it:

| Setting | What you get |
| --- | --- |
| All messages | A notification for every message (the default) |
| Only @mentions | Only when someone pings you, replies to you, or uses @everyone |
| Nothing (muted) | No notifications and no unread dot (a ping still shows its highlight) |

In a server you can set the **whole server** too; a channel with no setting of its own follows
the server, and a thread follows its channel. Settings apply everywhere: phone pushes, the PC
app's notifications and unread dots. The gateway's `message.created` event says, per person,
`notify`, `mentioned` and `muted`; pushes still never include any message text.

API: `GET /api/notification-settings`, `PUT /api/notification-settings` with
`{ conversationId | serverId, level: "all" | "mentions" | "nothing" | null }`.

## Phone and browser notifications

- **Android and iPhone apps** notify on their own (see their READMEs).
- **A phone or PC browser** (Chrome, Edge, Firefox, Safari): Settings → **Notifications on this
  device**. It uses the browser's own Web Push and the server's VAPID key, so there's nothing to
  set up on the server, but the page has to be on `https://`. On an iPhone or iPad, Apple only
  allows it after **Share → Add to Home Screen**, opened from the Home Screen icon.
- A push says only **"You have a new message"** or **"Someone mentioned you"** (and "Incoming
  call", "Event starting"): never who or what. A burst of messages updates one notification.
- **When pushes go out:** whenever none of your apps is in front of you. An app tells the server
  when it goes to the background (phone screen off, another app or tab in front) or has been
  left alone for 5 minutes, so a PC sitting idle at home doesn't stop your phone from buzzing.
  The PC app's tray connection counts as in the background too.

## Formatting

| Type | Shows as |
| --- | --- |
| `**bold**` | **bold** |
| `*italic*` or `_italic_` | *italic* |
| `__underline__` | underline |
| `~~strike~~` | ~~strike~~ |
| `` `code` `` | `code` |
| ```` ```js ```` … ```` ``` ```` | a code block with a Copy button, colored when a language is named |
| `\|\|spoiler\|\|` | hidden until clicked |
| `> quote` | a quote |
| `# Heading`, `## …`, `### …` | headings |
| `- item`, `1. item` | lists |
| `[label](https://…)` | a link showing *label* |
| `\| a \| b \|` then `\| --- \| --: \|` | a table (`:--`, `:-:`, `--:` align a column) |

A backslash shows the next character as typed (`\*not italic\*`). Formatting is turned into
page elements directly, never HTML, so a message can't inject markup; links are only ever
http(s) and open in a new tab.

- **Links can't pretend to be somewhere else.** Hovering any link shows the site it goes to. If a
  labelled link's text names a different site than the real one (`[paypal.com](https://evil.example)`),
  or the real site is spelled with look-alike letters (punycode `xn--`), the real site is shown in
  brackets right after it. Links with a user name in them (`https://bank.com@evil.example`) aren't
  links at all.
- **Code coloring** covers comments, strings, numbers, keywords and function names for common
  languages: JavaScript/TypeScript, C, C++, C#, Java, Go, Rust, Kotlin, Swift, PHP, CSS, JSON,
  Python, shell, Ruby, YAML, TOML, PowerShell, SQL, Lua, HTML and XML. Other languages, and blocks
  over 20,000 characters, stay plain. Colors come from the theme; a theme can set `--dd-code-*`.
- **Tables** scroll sideways on narrow screens and show up to 20 columns and 200 rows.

## Link previews

Cards with a page's title, a line of text and a picture under links. **Off until a super admin
turns them on** (Admin → Link previews), because the server fetches outside pages.

- The **server fetches** the page and its picture and caches both (a day for pages, an hour for
  pages with nothing to show), so people's devices never contact the site just by opening a chat.
  Pictures are only kept if their bytes really are PNG, JPEG, GIF or WebP (up to 3 MB).
- **It never reaches your own network** (server-side request forgery): only http and https on
  ports 80 and 443, no links with passwords, no single-word or `.local` names, and every address
  a name resolves to must be public. Private, loopback, link-local (cloud metadata), carrier NAT,
  multicast and reserved ranges are refused, including IPv4 hidden inside IPv6. It connects to the
  address it checked, so a name can't switch to a private address between the check and the
  connection, and every redirect is checked the same way. Pages are read up to 512 KB with a short
  timeout.
- **Encrypted chats** get no previews unless you turn on *Link previews in encrypted chats* in
  Settings (on that device only), since asking for one shows the server the link.
- **Kids** get none until a parent turns on *Link previews* in their rules. Words their filter
  blocks are masked in cards too.
