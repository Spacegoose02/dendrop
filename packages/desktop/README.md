# @dendrop/desktop

The Windows 11 and Linux app. It's a small Electron shell around the web client: it opens your
Dendrop server's own pages (the built `packages/web` the server serves), so the app always
matches the server and nothing in the web client is forked.

## What it does

- **Server setup.** The first start asks for your server's address (`https://chat.example.com`,
  or `tower:8080` on the LAN) and checks a Dendrop server answers there before saving it.
  If the server can't be reached later, a "the den is quiet" page retries every 30 seconds.
- **Sign-in** happens in the window, including TinyAuth single sign-on. Links in messages open
  in your normal browser, never inside the app.
- **Private notifications.** The app keeps its own connection to the gateway (with the window's
  sign-in), so new messages notify even while the window is closed to the tray. Notifications
  **never include the message text**. They say "New message", or "New message from Sam" if you
  turn on *Show who messages are from*. The page's own `Notification` API is blocked so the
  web client can't show message text by accident. Bursts in one chat notify once per 15 seconds,
  and the tray icon, taskbar overlay (Windows) and launcher badge (Linux) show unread messages.
  Clicking a notification opens the chat, channel or thread it's about (a friend request opens
  Friends), even when the window was closed to the tray.
- **Tray.** Closing the window keeps Dendrop in the tray. Right-click the raccoon for:
  open, open when this PC starts, keep running when closed, message notifications,
  show who messages are from, install updates automatically, change server, check for updates, quit.
- **Open when the PC starts** (off by default) starts hidden in the tray. On Windows it's the
  usual Run entry (removed by the uninstaller); on Linux it's `~/.config/autostart/dendrop.desktop`.
- **Updates.** Every few hours the app looks at the latest
  [GitHub release](https://github.com/Spacegoose02/dendrop/releases/latest), downloads a
  newer build of the same kind (installer, portable .exe or AppImage), checks it against the
  `SHA256SUMS` on that version's GitHub release, and installs it when the window is closed or you
  choose *Restart to update*. The .deb updates through your package manager instead.
- `window.dendrop` (from `src/preload.ts`) lets the web client read and change these settings later,
  for a desktop section in its own settings page. It only answers the configured server's pages.
- **Keybinds in the background.** Push to talk, mute and deafen keys work while another window
  has focus (push to talk through a keyboard hook that only runs while you're in voice).
- **Pop-out chats** open a DM, group or channel in a small window of its own
  ([docs/POP-OUT-AND-AUDIO.md](../../docs/POP-OUT-AND-AUDIO.md)).
- **In-game overlay** shows who's in voice and the last messages over a game
  ([docs/WATCH-AND-OVERLAY.md](../../docs/WATCH-AND-OVERLAY.md)).
- **Themed title bar.** The title bar takes the app's theme colors, in the main window and pop-outs.

Keys: Ctrl + / Ctrl − / Ctrl 0 zoom, F5 or Ctrl R reload, Esc backs out of a sign-in page.

## Developing

```sh
npm install                 # from the repository root
npm run dev:server          # a server on :8080 to point the app at
npm run dev:desktop         # builds and starts the app
npm test -w @dendrop/desktop
```

Settings live in `settings.json` in the app's data folder (`%APPDATA%\Dendrop` or `~/.config/Dendrop`).
`allowUnverifiedUpdates: true` there installs updates that aren't on a GitHub release (your own builds).

The icons in `build/` are the theme's Classic raccoon (`packages/theme/src/icons.ts`). When the
mark changes, redraw them with `NODE_PATH=$(npm root -g) node scripts/icons.mjs` (needs Playwright).

## Building installers

```sh
npm run dist:win -w @dendrop/desktop     # Dendrop-Setup-x.y.z.exe and Dendrop-x.y.z-portable.exe (on Windows)
npm run dist:linux -w @dendrop/desktop   # Dendrop-x.y.z-linux-x86_64.AppImage and Dendrop-x.y.z-linux-amd64.deb
```

Pushing a `v*` tag runs `.github/workflows/release.yml`, which builds both on GitHub, writes
`SHA256SUMS` and attaches everything to a release. The builds aren't code-signed, so Windows
SmartScreen asks once ("More info", "Run anyway").
