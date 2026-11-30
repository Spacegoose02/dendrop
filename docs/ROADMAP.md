# Dendrop roadmap

Dendrop is a self-hosted chat app (text, voice, video, screen share) with a raccoon theme,
first-class kid-safe controls, and single sign-on through TinyAuth. This roadmap turns the
feature board into a build order.

**Top priority:** private direct messaging (text and calls) between people you trust, so Dendrop can replace Discord DMs first.

**Current state:** every phase has landed, and work has moved on to extras beyond the original
board. Open pull requests are listed under [In progress](#in-progress), and what's left under
[Still to do](#still-to-do): mostly forward secrecy, encrypting server channels, and checks on
real phones. The card status table is kept up to date as pieces land.

---

## Proposed stack

These are recommendations, not commitments. Each one is picked for "runs well in one Docker
Compose stack on Unraid" and "one codebase for Windows, Linux, and Android".

| Layer | Choice | Why |
| --- | --- | --- |
| Server API + realtime | TypeScript, Node, Fastify, WebSocket gateway | One language across server and clients |
| Database | SQLite (built into Node), in the /data volume | One container to run and back up, like LootDen; Postgres only if it ever outgrows a family server |
| Presence / typing | In memory in the server process | One server process per instance; Redis only if it ever needs several |
| Voice, video, screen share | LiveKit (self-hosted SFU) | Handles WebRTC rooms, simulcast, screen share, game streaming |
| File storage | Local volume, or MinIO (S3 API) | Uploads, avatars, custom emoji, banners |
| Auth | TinyAuth as OIDC provider, app sessions in SQLite | SSO and MFA handled by TinyAuth |
| Web client | React + Vite + TypeScript | Shared UI for every platform |
| Desktop (Windows 11, Linux) | Electron (or Tauri) | Electron matches LootDen's desktop app, so tray, autostart, auto-update and packaging code can be reused; Tauri gives smaller binaries |
| Android | Capacitor wrapping the same React app | APK builds, push notifications, native plugins for bubbles |
| Push notifications | ntfy / UnifiedPush (self-hosted), FCM as an opt-in fallback | Phone notifications without depending on the desktop app |
| Deployment | `docker-compose.yml` + Unraid template | One-command self-host |

Repo layout (npm workspaces, the same shape as LootDen):

```
packages/shared   # types and limits shared by the server and every client
packages/theme    # design tokens (tokens.css) and theme ids; clients style only with these
packages/server   # Fastify API, WebSocket gateway, SQLite, TinyAuth OIDC
packages/web      # React client, also wrapped by the desktop and Android apps
packages/desktop  # Electron app for Windows 11 and Linux
packages/android  # Capacitor app (APK)
packages/ios      # Capacitor iPhone app (TestFlight), CallKit calls, APNs pushes
```

---

## Privacy principles

Dendrop exists to replace Discord and take privacy back, so these apply to every phase:
- **Self-hosted, no third-party dependencies by default.** Everything runs in your own Docker stack. Anything that talks to an outside service (GIF search, FCM push, link previews) is opt-in and off by default.
- **End-to-end encryption for DMs.** Message content is encrypted on the device so the server only stores ciphertext. Shipped for DMs and group DMs (text and files), see [ENCRYPTION.md](ENCRYPTION.md). Calls in encrypted conversations use LiveKit's media E2EE. Still to come: forward secrecy (a Signal-style or MLS ratchet). Server channels can start unencrypted and adopt it later.
- **Minimal data.** No analytics or tracking, no message scanning on the server for DM content; filtering for kid accounts runs on the client.
- **Encrypted at rest and backups you control.** The SQLite database and uploads live in the /data volume (put it on an encrypted disk), with documented backup and restore ([BACKUPS.md](BACKUPS.md)).
- **Push notifications without content.** Notifications say "new message" and the app fetches the content, so ntfy/FCM never sees it.

Note: E2EE and the kid-safe "parent sees deleted messages / ghost admin" features pull against each other. The plan is to scope oversight to kid accounts only, done on the kid's device with the family's consent, and never applied to adult DMs.

## Phases

Each phase ends with something usable, so it can be self-hosted and tried before moving on.

### Phase 0: Foundation
Goal: an empty but running stack.
- Monorepo, CI, Docker Compose with the server (SQLite inside it) and LiveKit.
- **Systems → Server: docker / Unraid hosting** (initial compose file; Unraid template later).

### Phase 1: Accounts and direct messages (top priority)
Goal: you and your wife can log in and chat privately, replacing Discord DMs first.
- **Systems → SSO with TinyAuth**, **Backbone → Users / TinyAuth for SSO**, **Systems → MFA usable** (MFA enforced in TinyAuth; the app just respects it).
- **Backbone → Super admin who oversees the whole server** (instance-level role, set from config on first boot).
- **Backbone → Friend invites**, **Private chat / direct message** (1:1 and small group DMs).
- **Systems → New Chat** (start a DM or group DM).
- Real-time text: send, edit, delete, typing indicators, history.
- **Features → Message read receipts**, **Activity privacy** (hide online status / current activity).
- **Features → Emojis**, **File uploading**.
- **1:1 voice and video calls in DMs** (pulled forward from Phase 4, LiveKit with end-to-end encrypted media).
- End-to-end encryption for DMs and group DMs, including call audio and video: done (see [ENCRYPTION.md](ENCRYPTION.md)).

### Phase 2: Phone and PC apps
Pulled up right after DMs, because chatting happens mostly from a phone and a PC.
- **Systems → Android APK** (Capacitor build of the web client, sideloaded APK).
- **Backbone → Phone notifications**, **Sounds → Notifications for incoming calls and messages** (content-free pushes through self-hosted ntfy/UnifiedPush; full-screen incoming call screen on Android).
- **Features → Android chat bubbles for DMs** (native Bubbles API through a small Capacitor plugin).
- **Systems → Windows 11**, **Linux** (desktop builds, installer, tray, auto-update).
- **Systems → Automatically open when PC starts** (off by default).
- **Systems → Keybinds** (push-to-talk, mute, deafen; global shortcuts on desktop).
- **Features → Pop-out chats that separate from the main window**.

### Phase 3: Chat servers
- **Backbone → User needs to be approved to create chat servers** (super admin approval queue).
- **Backbone → Ability for chat servers**, **Individual chat servers others can join, with ability to make private**, **Creator is owner of chat server**.
- **Backbone → Lock channels, or owner chooses members** (per-channel permissions).
- **Features → Invite links to chat servers**, **Backbone → Ability to browse other chat servers** (public server directory; private servers hidden).
- **Features → GIFs** (off by default, since GIF search sends queries to a third party; can be proxied through the server).
- **Threads, forum channels and a pinned board**: done, see [THREADS.md](THREADS.md).

### Phase 4: Voice channels, screen share, and audio quality
- **Backbone → Voice chat** in server channels, **Screen sharing**, **Game streaming** (LiveKit rooms).
- **Backbone → Microphone settings**, **Speaker settings** (device pickers, volume, test tone).
- **Systems → Automatically adjust input sensitivity**, **Noise suppression with various levels** (browser built-in, plus RNNoise for stronger levels).
- **Systems → Advanced audio**: automatic gain control, advanced voice activity, bypass system audio processing, "no audio device detected" warnings, quality-of-service, "when I speak / when others speak" ducking.
- **Sounds → Sounds for deafen, undeafen, mute, unmute** and other events.
- **Servers → Scheduled events and stage channels.** Done: events with RSVPs, reminders and weekly repeats, and stage channels where moderators pick who speaks ([EVENTS.md](EVENTS.md)).

### Phase 5: Kid-safe chat
Built on Phase 1 accounts, so it can start earlier if it becomes the priority. Started: see [KIDS.md](KIDS.md) for how it works with end-to-end encryption.
- **Link kid accounts with parents** (parent account owns one or more child accounts; can reuse LootDen's kid profiles, see Phase 8).
- **Parental controls** dashboard: who the kid can DM, which servers they can join, friend request approval.
- **Time-based controls** (allowed hours, daily limits).
- **Profanity filters** (per-account, stricter for kids, configurable word lists).
- **Messages deleted by a kid are sent to the parent** (soft delete with parent copy).
- **Parents are ghost admins of kids' groups/chats when alerted** (read-only oversight, triggered by an alert, with an audit log).
- **Send webhook alerts from integrations, like the screenshot** (alert types: profanity hit, deleted message, new contact, time limit reached; delivered as webhooks and in-app).

### Phase 6: Moderation
- **Automod → Automod settings**: per-server rules (blocked words, spam / mention flooding, link filtering, suspicious-account checks), each with actions (block, alert, timeout) and exempt roles/channels. Shares its filter engine with the kid-safe profanity filter.

### Phase 7: Customization and polish
- **Features → Custom emoji upload, emoji sections**.
- **Features → Server chat profile, with ability to change server name** (per-server nickname/avatar), **Server chat banner**.
- **Features → Custom app icons** (desktop + Android alternate icons).
- **Features → Themes**: a theme token system, then theme packs (10 dark, 10 nuclear, 10 gaming, 10 laser), with the raccoon theme as the default.

### Phase 8: Integrations
- **Integrations → LootDen integration.** [LootDen](https://github.com/Spacegoose02/lootden) is the family's self-hosted game library. It already signs in with TinyAuth OIDC, runs on Docker/Unraid, tracks who is playing what on which PC, has kid profiles, game nights and a family screenshot wall, and today sends Discord status and Apprise alerts. Dendrop can take over the Discord parts:
  - **Same sign-in:** both apps use the same TinyAuth users, so a LootDen profile and a Dendrop account line up by OIDC subject.
  - **"Playing now" status:** LootDen's presence shows in Dendrop as your activity ("Playing Stardew Valley on Den-PC"), respecting Activity privacy. Replaces LootDen's Discord status.
  - **Alerts into Dendrop:** LootDen's Apprise alerts (new games, requests, deals) post into a Dendrop channel or DM through an incoming webhook.
  - **Game night:** a planned LootDen game night creates a Dendrop event with a voice channel, and "Surprise us" picks can be shared to chat.
  - **Family wall:** Ctrl+Shift+S screenshots can be shared to a Dendrop channel, kid-safe filtering kept.
  - **Kid accounts:** LootDen's kid profiles and parent links can seed Dendrop's kid-safe accounts (Phase 5), so a parent sets things up once.
  - **Game links:** pasting a LootDen game link shows a card with cover art and a "Send to PC" button.
- **Integrations → Den Duty integration.** [Den Duty](https://github.com/Spacegoose02/den-duty) is the family's chore tracker. Done: kids' chores today under their name for them and their parents, its events posted into a family channel and a grown-ups-only channel, and time-outs that pause chat or hold it until chores are done, plus a "chores first" rule ([DENDUTY.md](DENDUTY.md)). Approving or sending back chores with buttons in the parents channel is done too.
- **Integrations → Racky.** Done: **Save to Racky** on any message sends it and its files (decrypted on your device) to your own Racky notes ([RACKY.md](RACKY.md)).
- A general bot / webhook API, which the LootDen integration and the kid-safe alert webhooks both use. Incoming webhooks are done (Server settings → Webhooks), and so are bots: accounts that post with buttons, hear clicks and answer ([BOTS.md](BOTS.md)).

---

## "Look alike" direction

The two reference screenshots show a familiar layout: server rail on the far left, channel
list, main message pane, member list on the right, user/voice controls bottom-left, and a
settings page with a left nav. Dendrop will use that same **layout and flow** so it feels
instantly usable, but with **its own visual identity**: original raccoon branding, iconography,
color palettes, and naming. No other app's logos, names, or artwork.

---

## Card status

| Column | Card | Phase | Status |
| --- | --- | --- | --- |
| Systems | New Chat | 1 | Done (DMs and group chats) |
| Systems | Windows 11 | 2 | Done: Electron installer with tray, auto-update and background push to talk |
| Systems | Linux | 2 | Done: AppImage and .deb |
| Systems | Android APK | 2 | Done: debug APK on every release; a signed release APK too once the keystore secrets are added ([packages/android/README.md](../packages/android/README.md)) |
| Systems | SSO with TinyAuth | 1 | Done, including linking TinyAuth to an existing account and letting admins move a TinyAuth login between accounts ([SIGN-IN.md](SIGN-IN.md)) |
| Systems | Google sign-in and linked sign-ins | 1 | Done: Google, TinyAuth and a password on one account, with sign-up and each method switched on or off by a super admin ([SIGN-IN.md](SIGN-IN.md)) |
| Systems | Two-step sign-in and passkeys | 1 | Done ([SIGN-IN.md](SIGN-IN.md)) |
| Systems | Audit logs | 3 | Done: an instance log and a log per server ([AUDIT-LOG.md](AUDIT-LOG.md)) |
| Systems | Backups and restore | 0 | Done ([BACKUPS.md](BACKUPS.md)) |
| Systems | Built-in HTTPS | 0 | Done: a self-signed option, plus guides for Tailscale, reverse proxies and Cloudflare Tunnel ([HTTPS.md](HTTPS.md)) |
| Systems | Server health | 0 | Done: CPU, memory, disks, storage, who's connected and message counts in Instance admin |
| Systems | iPhone app | 2 | Done: the same web client and encryption, with iOS's own call screen and APNs notifications ([packages/ios](../packages/ios/README.md)); needs a check on a real phone |
| Systems | App updates | 2 | Done: the PC app and the Android app check GitHub Releases for new versions |
| Systems | Themed PC title bar | 2, 7 | Done: the PC app's title bar takes the theme's colors, in the main window and pop-outs |
| Systems | MFA usable | 1 | Done (enforced in TinyAuth, plus Dendrop's own two-step sign-in) |
| Systems | Automatically adjust input sensitivity | 4 | Done (automatic, manual threshold, or always on) |
| Systems | Noise suppression with levels | 4 | Done: off, smart (RNNoise in an AudioWorklet, the same in every browser) and the browser's own (with voice isolation where it has it) |
| Systems | Advanced audio switches | 4 | Done: echo cancellation, automatic gain control, no-mic warnings, quality of service and ducking ([POP-OUT-AND-AUDIO.md](POP-OUT-AND-AUDIO.md)) |
| Systems | Automatically open when PC starts | 2 | Done (off by default) |
| Systems | Keybinds | 2 | Done: push-to-talk, mute and deafen keys; in the PC app all three also work in the background (push to talk through a keyboard hook that only runs while you're in voice) |
| Systems | Server: Docker / Unraid hosting | 0 | Done, with an Unraid template ([deploy/unraid](../deploy/unraid)) |
| Systems | In-game overlay (PC app) | 2, 8 | Done: who's in voice and talking, last messages, quick chat on Alt+\`; shows while LootDen says you're playing (or whenever in voice) ([WATCH-AND-OVERLAY.md](WATCH-AND-OVERLAY.md)) |
| Backbone | Ability for chat servers | 3 | Done |
| Backbone | Users / TinyAuth for SSO | 1 | Done |
| Backbone | Super admin over whole server | 1 | Done: approves who can make servers, sees and deletes any server (never its messages), handles reports |
| Backbone | Joinable chat servers, can be private | 3 | Done |
| Backbone | Private chat / direct message | 1 | Done: DMs and group DMs, end-to-end encrypted (forward secrecy still to come) |
| Backbone | Screen sharing | 4 | Done in voice channels (browser and PC app; the PC app has its own screen and window picker) |
| Backbone | Game streaming | 4 | Done: "Game" quality (1080p 60 fps) with the game's sound (tab sound in browsers, PC sound in the Windows app) |
| Backbone | Voice chat | 1 (DM calls), 4 (channels) | Done: calls in DMs and group chats, and drop-in voice channels in servers (mute, deafen, camera, who's talking, server mute, move and disconnect) |
| Backbone | Phone notifications | 2 | Done: content-free pushes to the Android app (built in over its own connection to the server, or UnifiedPush) and the iPhone app (APNs) |
| Backbone | Speaker settings | 4 | Done (speaker picker where the browser allows, volume, test sound) |
| Backbone | Microphone settings | 4 | Done (mic picker, mic check with level meter, hear yourself) |
| Backbone | Friend invites | 1 | Done |
| Backbone | Browse other chat servers | 3 | Done (public servers only; private ones are never listed) |
| Backbone | Lock channels / owner chooses members | 3 | Done, plus roles with permissions, read-only channels and who-can-post ([MODERATION.md](MODERATION.md)) |
| Backbone | Creator is owner of chat server | 3 | Done (owner and admin roles, ownership transfer) |
| Backbone | Approval needed to create servers | 3 | Done |
| Safety | Blocking, reporting, sign-in and spam limits | 1 | Done: block people, report messages and people to server moderators or the super admin, sign-in attempts and per-account message, upload and friend-request rates limited ([SAFETY.md](SAFETY.md)) |
| Safety | Delete your account, download your data | 1 | Done ([SAFETY.md](SAFETY.md)) |
| Features | Message read receipts | 1 | Done |
| Features | Unread counts, mark as unread and mark all as read | 1 | Done ([UNREAD-AND-PRESENCE.md](UNREAD-AND-PRESENCE.md)) |
| Features | Do Not Disturb and invisible | 1 | Done ([UNREAD-AND-PRESENCE.md](UNREAD-AND-PRESENCE.md)) |
| Features | Messages on this device | 1 | Done: the newest 300 messages of each chat kept on the device, sealed with a device key, so chats open at once and read offline; on in the apps, a switch in browsers ([SAFETY.md](SAFETY.md)) |
| Features | Add a device by QR code | 1 | Done: a new device shows a QR code or 12-letter code, and one that's unlocked scans or types it to hand over the encryption key, no passphrase needed ([ENCRYPTION.md](ENCRYPTION.md)). The first step towards MLS with a key per device |
| Features | Disappearing messages | 1 | Done: a timer per DM or group chat (5 minutes to 4 weeks), deleted for everyone by the server, never in a kid's chats ([MESSAGES.md](MESSAGES.md)) |
| Features | Message search | 3 | Done: full-text search of channels and plain DMs on the server; encrypted chats searched on the device ([MESSAGES.md](MESSAGES.md)) |
| Features | Replies, @mentions and keyword alerts | 3 | Done: replies with a ping switch, @name and @everyone (a server permission), per-chat and per-server notification settings, keyword alerts (matched on the device in encrypted chats), and a mentions inbox ([MESSAGES.md](MESSAGES.md), [INBOX-AND-FOLDERS.md](INBOX-AND-FOLDERS.md)) |
| Features | Forwarding and saved messages | 3 | Done ([INBOX-AND-FOLDERS.md](INBOX-AND-FOLDERS.md)) |
| Features | Send later (scheduled messages) | 3 | Done: schedule a message for a set time ([MESSAGES.md](MESSAGES.md)) |
| Features | Markdown | 3 | Done: bold, italic, underline, strike, code and syntax-colored code blocks, spoilers, quotes, headings, lists, tables and `[label](url)` links ([MESSAGES.md](MESSAGES.md)) |
| Features | Link previews | 3 | Done: off until a super admin turns them on; fetched by the server, never from the home network; off in encrypted chats unless opted in; kids need a parent's OK ([MESSAGES.md](MESSAGES.md)) |
| Features | Emojis | 1 | Done: searchable picker, `:name:` suggestions, reactions ([EXPRESSIONS.md](EXPRESSIONS.md)) |
| Features | GIFs | 3 | Done: GIPHY search, off until a super admin adds a key; searches and GIFs go through the server; kids need a parent's OK and get G only ([EXPRESSIONS.md](EXPRESSIONS.md)) |
| Features | Custom app icons | 7 | Done: alternate raccoon icons and a "Match theme" icon, per device |
| Features | File uploading | 1 | Done (pictures inline, other files download) |
| Features | Custom emoji upload, sections | 7 | Done: per-server still and animated emoji and stickers, sections per server in the picker, a Manage emoji & stickers permission ([EXPRESSIONS.md](EXPRESSIONS.md)) |
| Features | Themes (dark, nuclear, gaming, laser) | 7 | Done: 42 themes in five packs (Den, Dark, Nuclear, Gaming, Laser) ([packages/theme](../packages/theme/README.md)) |
| Features | Pop-out chats | 2 | Done: any chat or channel in its own window, in the PC app and browsers ([POP-OUT-AND-AUDIO.md](POP-OUT-AND-AUDIO.md)) |
| Features | Android chat bubbles for DMs | 2 | Done: pop a DM out into a bubble, Android 11 and up; needs a check on a real phone ([POP-OUT-AND-AUDIO.md](POP-OUT-AND-AUDIO.md)) |
| Features | Server folders | 3 | Done ([INBOX-AND-FOLDERS.md](INBOX-AND-FOLDERS.md)) |
| Features | Activity privacy | 1 | Done: read receipts and showing what you're playing can each be turned off, and you can appear offline |
| Features | Invite links | 3 | Done (links with expiry and use limits, and invites to friends) |
| Features | Server chat profile / rename | 7 | Done (name, description, per-server nickname) |
| Features | Change your username | 1 | Done: in Settings, with a "Pick your username" step after a first TinyAuth or Google sign-in; renames show in the audit log |
| Features | Name and text colors | 7 | Done: your own name and message colors, adjusted so they stay readable on every theme |
| Features | Polls, quick games, nudges and reminders | 3 | Done: polls, tic-tac-toe, rock paper scissors and dice, raccoon nudges in DMs, and reminders on any message |
| Features | Voice messages | 3 | Done: record up to 5 minutes from the composer with a live level bar and pause/resume; audio files play inline with 1×/1.5×/2× speed |
| Features | Edit history | 3 | Done: click (edited) to see every earlier version, decrypted on your device in encrypted chats |
| Features | Notes to self | 1 | Done: a private chat with only you in it ([MESSAGES.md](MESSAGES.md)) |
| Features | Couples kit | 1 | Done: a private corner of a DM between two adults, switched on per account by a super admin ([COUPLES.md](COUPLES.md)) |
| Features | User profiles | 7 | Done: profile picture, banner, about me, pronouns and a custom status that clears itself, on a profile card with Playing now, roles and raccoon rank; kid profiles follow parents' rules ([PROFILES.md](PROFILES.md)) |
| Features | Server chat banner | 7 | Done (icon and banner) |
| Servers | Categories, slowmode, read-only channels | 3 | Done ([MODERATION.md](MODERATION.md)) |
| Servers | Server templates | 3 | Done: start a server from Family, Gaming or Friends, or copy one of yours |
| Servers | Custom roles with colors | 3, 7 | Done: roles with permissions and a rank order, colored names in the server, and automod exemptions by role ([MODERATION.md](MODERATION.md)) |
| Servers | Levels and raccoon ranks | 7 | Done: XP for chatting, eight raccoon ranks, a leaderboard, and a switch to turn levels off |
| Servers | Welcome screen | 3 | Done: a welcome message, rules members can be asked to agree to, and roles they pick for themselves |
| Servers | Copy channel ID | 8 | Done: right-click a channel for the ID the bot API uses ([BOTS.md](BOTS.md)) |
| Voice | Play together | 4, 8 | Done: a voice channel opens when two or more members play the same game in LootDen, kid-safe and respecting activity privacy |
| Voice | Per-person volume and local mute | 4 | Done: 0–200% volume slider (Web Audio boost above 100%) and Mute for me on each tile ([VOICE-AUDIO.md](VOICE-AUDIO.md)) |
| Servers | Scheduled events and stage channels | 4 | Done: events with RSVPs, reminders, weekly repeats and `.ics` calendar export; stage channels with raised hands ([EVENTS.md](EVENTS.md)) |
| Voice | Watch together | 4 | Done: synced videos in voice and stage channels from the channel's chat or a link, with a queue; YouTube when a super admin turns it on; kids get chat videos only ([WATCH-AND-OVERLAY.md](WATCH-AND-OVERLAY.md)) |
| Integrations | LootDen integration | 8 | Done: playing now, alerts through webhooks, game-link cards with Send to PC, game nights with a voice channel, family wall screenshots (kid-safe) and kid accounts from LootDen's kid profiles, LootDen bedtime and game time in kids' time rules, and "Surprise us" picks shared through a webhook (with LootDen's Share to chat button) ([LOOTDEN.md](LOOTDEN.md)) |
| Integrations | Den Duty integration | 8 | Done: chores line, events in channels, chat pauses from time-outs and chores, and approving chores from chat ([DENDUTY.md](DENDUTY.md)); help asks wait on Den Duty's API |
| Integrations | Bots and webhooks | 8 | Done: incoming webhooks, and bots that post with buttons and answer clicks ([BOTS.md](BOTS.md)) |
| Kid safe chat | Profanity filters | 5 | Done for kid accounts: hidden in what they read and blocked when they send (on their device, and on the server for plain messages), extra words per kid |
| Kid safe chat | Kid's deleted messages sent to parent | 5 | Done: kept (still encrypted, files too) until a parent has looked and marks it done |
| Kid safe chat | Time-based controls | 5 | Done: chat hours and daily minutes, enforced by the server; can follow LootDen's bedtime and share the daily time with games |
| Kid safe chat | Parental controls | 5 | Done: family dashboard with friend approval, chat server permission, word filter and time rules |
| Kid safe chat | Link kid accounts with parents | 5 | Done: link codes (the kid sees what parents can see first) and super admin links; LootDen kid profiles in Phase 8 |
| Kid safe chat | Webhook alert notifications | 5 | Done: in-app alerts and a content-free webhook per parent (ntfy, Apprise, Home Assistant) |
| Kid safe chat | Parents as ghost admins when alerted | 5 | Done: read-only view of an alerted chat, end-to-end encrypted to parents, with an audit log the kid sees |
| Sounds | Sounds for deafen/mute events | 4 | Done (mute, unmute, deafen, undeafen, join, leave; can be turned off) |
| Sounds | Soundboard | 4 | Done ([VOICE-AUDIO.md](VOICE-AUDIO.md)) |
| Sounds | Incoming call / message notifications | 2 | Done: calls ring on Android with Answer and Decline (on the lock screen too, and calls keep going with the screen off) and on iOS's call screen; content-free message notifications on phones and the PC app |
| Automod | Automod settings | 6 | Done (blocked words, spam and mentions, links, new accounts; block, alert, timeout; exempt roles and channels; mod log) |
| Look alike | Layout reference 1 (settings) | 1, 7 | Done: settings is a full page with a left-hand menu (Your account, App, Data); on a phone the menu and each page take turns filling the screen |
| Look alike | Layout reference 2 (main chat) | 1, 7 | Done: server rail, channel list with members, chat, and your controls bottom-left |

## Still to do

- **Forward secrecy** for encrypted DMs (a Signal-style or MLS ratchet), see [ENCRYPTION.md](ENCRYPTION.md).
- **End-to-end encryption for server channels and voice channels.** DM calls are encrypted today; server channels are not yet.
- **Signed Android release:** the build is ready; it needs the keystore secrets added once.
- **Checks on real devices:** Android bubbles, Answer and Decline on the Android lock screen, calls with the screen off, and the iPhone app.
- **Den Duty help asks** from chat, once Den Duty's API has them.
- **Other languages.** Everything is English for now.

## Decisions made

1. Kid-safe chat came in after chat servers and voice, and is done.
2. The desktop app is Electron, sharing tray, autostart and update code with LootDen's app.
