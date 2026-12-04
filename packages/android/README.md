# @dendrop/android

Dendrop for Android: a [Capacitor](https://capacitorjs.com) app that opens the Dendrop web client
from your own server, plus the native bits a phone needs: notifications, the incoming call screen and chat bubbles
(see [POP-OUT-AND-AUDIO.md](../../docs/POP-OUT-AND-AUDIO.md)).

## How it works

- **The chat is the web client your server already serves.** The app saves your server's address
  and loads it in its WebView, with Capacitor's native bridge added. Nothing in `packages/web` is
  forked or changed, the app always matches your server's version (update the server and the
  phone gets the new client on its next launch), and signing in uses the same session cookie a
  browser would, so the gateway's origin check passes unchanged.
- **A small setup page is built into the APK** (`www-src/`, built into `www/`). It shows on first
  launch, when the server can't be reached, and from the launcher shortcut (long-press the icon,
  then **Server settings**). It picks the server and turns notifications on or off. It's styled
  with the `--dd-*` tokens from `packages/theme`, which are inlined at build time. The
  [iPhone app](../ios/README.md) builds the same page, so keep `setup.js` working for both.
- **Single sign-on stays in the app.** Redirects to your identity provider and back load in the
  WebView instead of the browser, so the app is the one that ends up signed in. Links people tap
  in chat still open in the browser.
- **Plain `http://` addresses are allowed** for servers on a home network (for example
  `http://192.168.1.20:8080`). Prefer HTTPS when the server is reachable from outside.
- **Opening the app.** The raccoon launch screen stays up until the page has drawn (at most 8
  seconds), and the page itself starts on the same raccoon before its code has loaded, so there's
  no empty grey screen. The app's code is kept by the WebView for a year (its file names change
  with each version), and the chats you saw last time are kept on the phone and shown at once
  while fresh ones load in the background. Signing out clears them.
- **Back** closes whatever is open in the page first (a dialog or menu, a Settings page, then
  Settings itself, a thread, or a chat on a phone, back to the list; see `web/src/back.ts`), then
  goes back a page, and on the first screen sends the app to the background instead of closing it.
- **The status bar.** Android 15 and newer always draw apps under the status bar and the gesture
  bar. Capacitor passes their sizes to the page as `--safe-area-inset-*`, and the web client keeps
  clear of them through its `--dd-inset-*` variables (in `web/src/styles.css`).

- **New app versions.** When the app comes to the front it looks at the latest
  [GitHub release](https://github.com/Spacegoose02/dendrop/releases/latest) (at most twice a day)
  and, if it's newer, offers to download the APK of the same kind (debug or release). Android asks
  before installing it. *Not now* waits a day; *Skip this version* waits for the next one. The
  release workflow sets the app's version from the tag (`DENDROP_VERSION`), so each release
  installs over the last; local builds stay `0.1.0`.

## Notifications, privately

Notifications are **built in**: no Google, and no other app to install. When they're on, the app
keeps one quiet connection open to your own Dendrop server (`push/PushStreamService`), and the
server writes each wake-up straight down it. Android only allows that while the app shows a
notification, so there's a silent "Notifications are on" one on its own **Connected to your
server** channel; tap it to hide that channel, and notifications keep working. The setup page
also asks once to let Dendrop run in the background (Android's battery optimization), or the
connection pauses while the phone sleeps and notifications arrive late.

- The server sends a keep-alive every 50 seconds, which keeps phone networks from dropping the
  connection and costs about as much battery as ntfy does. After 150 seconds of silence, or as
  soon as the phone changes network, the app reconnects (with a growing delay while the server
  can't be reached). It starts again after the phone restarts and after app updates.
- Wake-ups that come while the phone is offline wait on the server (one per kind, a call for 45
  seconds, a message for a day) and arrive when it reconnects.
- Signed out, or a server from before built-in notifications: the app looks again every half
  hour, and at once when it's opened or someone signs in.

**ntfy is still an option.** If a [UnifiedPush](https://unifiedpush.org) app such as
[ntfy](https://ntfy.sh) is installed, the setup page offers **Use ntfy instead** (and **Use
built-in instead** to switch back). Phones that turned notifications on through ntfy before this
keep using it until someone switches.

**A push never carries what was said.** Either way, the server sends only a wake-up, at most
`{"type":"message"}`, `{"type":"mention"}` or `{"type":"call"}`, and the app shows "Dendrop: You
have a new message", "Someone mentioned you" or "Incoming call". No text, no sender name, no
conversation. Through ntfy, pushes are also encrypted with Web Push keys (RFC 8291), so ntfy only
ever sees ciphertext. The message notification is skipped while the app is open, and cleared
when it's opened.

Channels: **Messages**, **Calls** (rings like a phone call, with Answer and Decline, and opens the
full-screen call screen), **Call in progress** (quiet; keeps a call going with the screen off, with
Hang up) and **Chat bubbles** (only chats you popped out yourself), all changeable in Android's
settings for the app.

A call push doesn't say who is calling either. When one arrives, the app asks your own server
(`GET /api/me`, `GET /api/calls`, `GET /api/conversations/:id`, with the WebView's session cookie)
which call it is and who started it, and shows their name on the notification. Decline posts
`/api/conversations/:id/call/decline` the same way, and Hang up posts `.../call/leave`. See
[POP-OUT-AND-AUDIO.md](../../docs/POP-OUT-AND-AUDIO.md).

### What the server does

The server side is in `packages/server` (PR #10). The app talks to:

| Request | Body | Meaning |
| --- | --- | --- |
| `GET /api/push/config` | none, public | Optional. `{"vapidPublicKey": "<base64url P-256 key>"}` if the server signs pushes with VAPID. A 404 is fine. |
| `POST /api/push/subscriptions` | `{"endpoint": "https://ntfy.sh/up…", "keys": {"p256dh": "…", "auth": "…"}, "provider": "unifiedpush", "deviceName": "Google Pixel 8"}` | Sent with the session cookie. Save or update the subscription for the signed-in user (keyed by `endpoint`). Return 2xx. 401 when signed out. |
| `DELETE /api/push/subscriptions` | `{"endpoint": "…"}` | Sent with the session cookie when notifications are turned off. |
| `GET /api/push/stream?device=<id>` | none | Built in. A Server-Sent Events stream with the session cookie; each event is `data: {"type":"…"}`, with a `: ping` comment every 50 seconds. 404 when the phone isn't subscribed as this person (it subscribes again), 401 when signed out. |

Built in, the endpoint the app subscribes is `dendrop://stream/<device id>` (a random id per
install) with `"provider": "builtin"` and no keys, and `GET /api/push/config` says
`"stream": true`. A server from before then answers 400, and the setup page says it needs an update.

To notify, the server POSTs to the endpoint: a Web Push message (RFC 8291 `aes128gcm`, using the
keys above) whose plaintext is `{"type":"message"}` or `{"type":"call"}`. Encryption is
recommended but optional; a plain POST with that JSON body also works. Send it when a user gets a
DM (or a mention) and has no gateway connection open, and drop subscriptions whose endpoint
answers 404 or 410. The server sends `{"type":"call"}` to every phone when a call starts (urgency
high, 45 second TTL), and `{"type":"message"}` (or `"mention"`) only when none of the person's apps is in front of
them: no gateway connection open, or every one says `{"type":"active","active":false}`. Push endpoints must be `https://`; set `DENDROP_PUSH_ALLOW_HTTP=true` on the server to
allow a plain-HTTP ntfy server on your home network. On a server without these routes, the setup page says "your server doesn't
send phone notifications yet", and the app retries on its own once it's updated.

## Building the APK

GitHub Actions builds it on every change to this package: open the **Android** workflow run and
download the `dendrop-debug-apk` artifact. To build it yourself you need Node 22, JDK 21 and the
Android SDK (Android Studio installs it):

```sh
cd packages/android
npm ci
npm run apk          # builds www/, syncs Capacitor, runs ./gradlew assembleDebug
# APK: android/app/build/outputs/apk/debug/app-debug.apk
```

Install it by opening the APK on the phone (allow installing from your browser or Files app
once). `npx cap open android` opens the project in Android Studio.

### Signing and updates

Android only installs an update over an app signed with the same key.

- **Debug builds** (`io.github.spacegoose02.dendrop.debug`, shown as "Dendrop (debug)") are signed
  with `android/app/debug.keystore`, committed on purpose so every debug APK, from any machine or
  CI run, installs over the last one. Anyone with that file can sign a debug build, which is fine
  for a private repo and family sideloading.
- **Release builds** (`io.github.spacegoose02.dendrop`) are signed with your own key. Make one
  once and keep it safe forever (losing it means uninstalling and reinstalling to update):

  ```sh
  keytool -genkeypair -keystore dendrop-release.keystore -alias dendrop -keyalg RSA -keysize 4096 -validity 36500
  ```

  Then add repository secrets `ANDROID_KEYSTORE_BASE64` (`base64 -w0 dendrop-release.keystore`),
  `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS` and `ANDROID_KEY_PASSWORD`. Then the Android
  workflow also produces `dendrop-release-apk`, and each tagged release attaches
  `Dendrop-X-android.apk` next to the debug one, which phones on the release build update from. Locally, set `DENDROP_KEYSTORE_FILE`,
  `DENDROP_KEYSTORE_PASSWORD`, `DENDROP_KEY_ALIAS` and `DENDROP_KEY_PASSWORD` and run
  `npm run apk:release`.

The two builds have different package names, so they can be installed side by side.

## Layout

```
capacitor.config.json   app id, bundled page, error page
www-src/                the setup page (HTML, CSS, JS), built into www/ by scripts/build-www.mjs
android/                the Android Studio project
  app/src/main/java/io/github/spacegoose02/dendrop/
    MainActivity.java       loads the saved server, keeps sign-in redirects in the app, back button
    ServerSettings.java     the saved server address
    DendropPlugin.java      the setup page's native calls (server check, notifications)
    push/PushStreamService.java   built-in notifications: the connection to the server
    push/BootReceiver.java        starts it again after a restart or an app update
    push/Wakeups.java             what a wake-up does, however it arrived
    push/DendropPushService.java  receives UnifiedPush messages (ntfy)
    push/PushRegistrar.java       tells the server where to push
    push/Notifier.java            the content-free notifications and their channels
```

The launcher icon, splash and notification icon are vectors drawn from the raccoon in
`packages/web/public/favicon.svg`; when the theme work replaces that mark, update
`res/drawable/ic_launcher_*.xml` and `ic_stat_dendrop.xml` to match.

## Incoming call screen and chat bubbles

Details for users are in [POP-OUT-AND-AUDIO.md](../../docs/POP-OUT-AND-AUDIO.md).

- **Incoming call screen.** A `{"type":"call"}` push posts an insistent notification on the
  `calls_ringing` channel (ringtone, vibration) with a full-screen intent
  (`USE_FULL_SCREEN_INTENT`) to `MainActivity` (action `…CALL`). That activity shows over the lock
  screen and turns the screen on while it's in front, and the web client's own ringer does
  Answer / Decline. **Silence** (`push/CallActionReceiver`) only stops this phone. The push still
  carries no call id, names or text.
  Still to come: a native Answer / Decline screen (`CallStyle.forIncomingCall`), which needs the
  call id in the push, and a `phoneCall` foreground service so a call keeps going with the screen
  off.
- **Chat bubbles.** The web client calls the plugin's `bubble({ conversationId, title })` when
  someone pops a DM or group out. That pushes a long-lived conversation shortcut and a
  `MessagingStyle` notification on the `bubbles` channel with `BubbleMetadata`, whose bubble is
  `BubbleActivity`: a WebView on `<server>/?popout=c<id>`, sharing the app's cookies. Names
  come from the page, never from a push, so bubbles don't appear for new messages by themselves.
