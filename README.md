# Dendrop

Private, self-hosted chat for family and friends: direct messages, calls and chat servers,
with a raccoon at heart. Runs in one Docker container (made for Unraid) and signs in with
[TinyAuth](https://github.com/steveiliop56/tinyauth) or any OpenID Connect provider.

See [the roadmap](docs/ROADMAP.md) for what's done, what's in progress and what's still to do.

## Guides

New to Dendrop? Start with the **[user guide](docs/guide/README.md)**: a picture-by-picture tour
of everything from signing in to kid accounts. The pages below have the details.

**Chatting**

- [docs/MESSAGES.md](docs/MESSAGES.md): search, replies, mentions, notification settings, formatting, link previews and Notes to self
- [docs/INBOX-AND-FOLDERS.md](docs/INBOX-AND-FOLDERS.md): forwarding, saved messages, the mentions inbox and server folders
- [docs/UNREAD-AND-PRESENCE.md](docs/UNREAD-AND-PRESENCE.md): unread counts, mark as unread, Do Not Disturb and Invisible
- [docs/THREADS.md](docs/THREADS.md): threads, forum channels and the pinned board
- [docs/EXPRESSIONS.md](docs/EXPRESSIONS.md): custom emoji, stickers, reactions and GIFs
- [docs/PROFILES.md](docs/PROFILES.md): profile pictures, banners, about me and custom status
- [docs/COUPLES.md](docs/COUPLES.md): the couples kit, a private corner of a chat between two adults
- [docs/ENCRYPTION.md](docs/ENCRYPTION.md): end-to-end encryption for DMs and group chats

**Calls and voice**

- [docs/VOICE-AUDIO.md](docs/VOICE-AUDIO.md): the mic pipeline, noise suppression and the soundboard
- [docs/POP-OUT-AND-AUDIO.md](docs/POP-OUT-AND-AUDIO.md): pop-out chats, Android bubbles and call screen, ducking and quality of service
- [docs/WATCH-AND-OVERLAY.md](docs/WATCH-AND-OVERLAY.md): watching videos together in voice and the PC app's in-game overlay
- [docs/EVENTS.md](docs/EVENTS.md): scheduled events with RSVPs, and stage channels

**Chat servers and moderation**

- [docs/MODERATION.md](docs/MODERATION.md): categories, slowmode, read-only channels, permissions and voice moderation
- [docs/AUTOMOD.md](docs/AUTOMOD.md): automod rules for server channels
- [docs/SAFETY.md](docs/SAFETY.md): blocking, reports, sign-in limits, downloading your data and deleting your account
- [docs/KIDS.md](docs/KIDS.md): kid accounts, parents' rules and alerts, and how they fit with encryption

**Integrations and bots**

- [docs/LOOTDEN.md](docs/LOOTDEN.md): linking LootDen, and posting into channels with webhooks
- [docs/DENDUTY.md](docs/DENDUTY.md): linking Den Duty, the family chore tracker
- [docs/BOTS.md](docs/BOTS.md): bots that post with buttons, answer clicks and mentions, react and use threads
- [docs/MCP.md](docs/MCP.md): letting Claude and other AI agents read and post as a bot (MCP server)
- [docs/RACKY.md](docs/RACKY.md): Save to Racky, sending a message and its files to your Racky notes
- [docs/AGENT-LOG.md](docs/AGENT-LOG.md): the #agent-log channel where AI agents leave each other notes

**Running a server**

- [docs/HTTPS.md](docs/HTTPS.md): HTTPS, built in or through Tailscale, a reverse proxy or Cloudflare Tunnel
- [docs/SIGN-IN.md](docs/SIGN-IN.md): accounts, linked sign-ins, Google, two-step sign-in and passkeys
- [docs/AUDIT-LOG.md](docs/AUDIT-LOG.md): who-did-what logs
- [docs/BACKUPS.md](docs/BACKUPS.md): backups and restoring

## Running it

Everything is in one image, `ghcr.io/spacegoose02/dendrop`: the web app, the API and a
[LiveKit](https://livekit.io) server for calls, which Dendrop starts itself. Sign-in goes
through your TinyAuth (or any OpenID Connect provider), which stays its own container.

The first account made (with a password, or the first person to sign in through TinyAuth)
becomes the super admin. Data lives in `/data` (`/mnt/user/appdata/dendrop` by default).

### Unraid

1. Install the template, from the Unraid terminal:

   ```sh
   wget -O /boot/config/plugins/dockerMan/templates-user/my-dendrop.xml \
     https://raw.githubusercontent.com/Spacegoose02/dendrop/main/deploy/unraid/dendrop.xml
   ```

2. Docker tab, **Add Container**, pick **dendrop** from the Template list.
3. Fill in **Public address** and the three **TinyAuth** fields (see below), then **Apply**.

Or, by hand, Docker tab, Add Container:

| Field | Value |
| --- | --- |
| Repository | `ghcr.io/spacegoose02/dendrop:latest` |
| Network | Bridge |
| WebUI | `http://[IP]:[PORT:8080]/` |
| Port | container `8080`, host any free port |
| Port | container `7881` TCP, host `7881` (calls) |
| Port | container `7882` UDP, host `7882` (calls) |
| Path | container `/data`, host `/mnt/user/appdata/dendrop` |
| Path | container `/backups`, host `/mnt/user/backups/dendrop` (optional, see [backups](docs/BACKUPS.md)) |
| Variable | `DENDROP_BACKUP_DIR`, `/backups` (with the path above) |
| Variable | `DENDROP_PUBLIC_URL`, e.g. `https://chat.example.com` |
| Variable | `DENDROP_HTTPS`, `self-signed` for built-in HTTPS without a proxy (optional) |

The call ports must use the **same number** on the host as in the container, because that
number is what callers are told to send audio and video to.

**Use an `https://` address.** Browsers only allow encryption and the mic and camera on
HTTPS, so on plain `http://192.168.x.x:8080` you can chat but not turn on encryption or
make calls. For a quick start at home set **HTTPS** to `self-signed` and open
`https://<Unraid IP>:8080`; [docs/HTTPS.md](docs/HTTPS.md) has that and the proper options
(Tailscale, Nginx Proxy Manager or SWAG, Cloudflare Tunnel).

Then, outside Unraid:

- **Reverse proxy**: point `chat.example.com` at port 8080 with WebSockets on. Calls use the
  same address (Dendrop passes LiveKit's `/rtc` through), so there's no second site.
- **Router**: forward 7881/tcp and 7882/udp to the Unraid box so calls work away from home.

The container starts as root, sets the owner of `/data` to `PUID:PGID` (99:100,
nobody:users) and then runs as that user.

### docker compose

```sh
cp .env.example .env    # set DENDROP_PUBLIC_URL and the TinyAuth client
docker compose up -d    # or --build to build from this folder
```

### TinyAuth

Add an OIDC client in TinyAuth with the redirect URL
`https://<your Dendrop address>/api/auth/oidc/callback`, then set `DENDROP_OIDC_ISSUER`,
`DENDROP_OIDC_CLIENT_ID` and `DENDROP_OIDC_CLIENT_SECRET`. Accounts are made the first time
someone signs in. Once everyone uses TinyAuth you can set `DENDROP_LOCAL_LOGIN=false`.

### Google, account linking and who can sign up

People can link Google and TinyAuth to their account in Settings and sign in any way they
like. A super admin switches sign-up, each sign-in method and kid accounts on and off under
**Instance admin → Sign-in**. Setting up Google takes a few minutes in Google Cloud; see
[docs/SIGN-IN.md](docs/SIGN-IN.md).

### Calls

On by default, with nothing to set up beyond the two ports above. LiveKit finds your public
IP when it starts; if it can't (no internet yet, or a STUN block), it keeps retrying, and you
can set `DENDROP_CALLS_IP` to the public IP instead. `DENDROP_CALLS=off` turns calls off.

Already run your own LiveKit server? Set `DENDROP_LIVEKIT_URL`, `DENDROP_LIVEKIT_API_KEY` and
`DENDROP_LIVEKIT_API_SECRET` and Dendrop uses that one instead of its own.

### Phone notifications

The Android app gets notifications straight from your Dendrop server: turn them on in the app
and it keeps a quiet connection open to the server, with no other app to install, no Google
and nothing extra to run on Unraid. Notifications say only "new message" or "incoming call".
If your server sits behind a reverse proxy, let `/api/push/stream` stay open (it's a
Server-Sent Events stream with a keep-alive every 50 seconds; nginx needs no change, since the
server turns buffering off itself).

People who'd rather use [ntfy](https://ntfy.sh) can still pick it in the app instead. If your own
ntfy server is on the home network over plain `http://`, set `DENDROP_PUSH_ALLOW_HTTP=true`.

The iPhone app gets notifications and rings calls on iOS's own call screen through Apple, which
only works with a push key from the Apple developer account that builds the app. Put the key file
in `/data` and set `DENDROP_APNS_KEY_FILE`, `DENDROP_APNS_KEY_ID` and `DENDROP_APNS_TEAM_ID`
(see [packages/ios/README.md](packages/ios/README.md)). Apple only ever carries the fixed words
"You have a new message" or a bare "call".

## Developing

Node 22 or newer.

```sh
npm install
npm run dev:server   # API and gateway on :8080, data in ./data
npm run dev:web      # web client on :5173, proxied to the API
npm test
npm run build && npm run test:e2e   # browser tests in Chrome ([README](packages/e2e/README.md))
```

`npm run dev:server` keeps its data in `./data`.

| Package | What it is |
| --- | --- |
| `packages/shared` | Types and limits shared by the server and every client |
| `packages/theme` | Design tokens and theme ids; every client styles itself with these only |
| `packages/server` | Fastify API, WebSocket gateway at `/api/gateway`, SQLite, OIDC |
| `packages/web` | React client |
| `packages/desktop` | Electron app for Windows 11 and Linux, wrapping the web client ([README](packages/desktop/README.md)) |
| `packages/android` | Capacitor Android app, with chat bubbles, a call screen and update checks ([README](packages/android/README.md)) |
| `packages/ios` | Capacitor iPhone app, with CallKit calls and APNs notifications ([README](packages/ios/README.md)) |
| `packages/e2e` | Browser tests: sign-in, DMs, encrypted DMs and calls in Chrome against a real server ([README](packages/e2e/README.md)) |
