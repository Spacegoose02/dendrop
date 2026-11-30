# End-to-end encryption

Direct messages and group DMs are end-to-end encrypted: text, file names and file contents are
encrypted on your device, and the server only ever stores ciphertext. It's built on the
browser's WebCrypto, so the web, desktop (Electron), Android and iPhone (Capacitor) apps share it.
The code is in `packages/web/src/e2ee.ts`.

Browsers only offer WebCrypto on a secure address (`https://`, or `localhost`), so the web
app has to be opened over HTTPS to turn encryption on or unlock it. On plain `http://` it
says so instead. [HTTPS.md](HTTPS.md) has the ways to set that up.

## How it works

**Your account key.** Turning encryption on makes a P-256 key pair. The public key goes to
the server so others can encrypt to you. The private key is:

- kept on each of your devices in IndexedDB, as a key that can't be exported, and
- stored on the server encrypted with your **chat passphrase** (PBKDF2-SHA256, 600,000 rounds,
  then AES-256-GCM). The server never sees the passphrase, so it can't open it.

On a new phone or PC you type the passphrase once and that device has your key, or you add
it from a device that's already unlocked (below).

**Adding a device by QR code.** On the new device, pick **Use another device** where it asks
for your passphrase. It makes a one-time P-256 key pair and shows a QR code and a 12-letter
code like `4K7Q-M2XR-9PDA`: 4 letters name the request on the server, and 8 are a fingerprint
(SHA-256) of the one-time public key. On a device that's unlocked, **Settings, Encryption, Add
a device** scans the QR code or takes the typed code. It fetches the request, checks the
one-time key against the fingerprint (so the server can't swap in its own key), and seals your
account key to it: an ephemeral ECDH key, HKDF-SHA256 bound to the request, AES-256-GCM. The
new device opens it, checks it's the public key the server lists for your account, and keeps
it like a passphrase unlock does. The server only relays the sealed copy. Requests last 10
minutes, are answered once, are only visible to your own signed-in sessions (5 open at most),
and are dropped when you reset.

So a device can do this, it keeps a second copy of the account key on the device, sealed with
its own non-extractable AES key. A device unlocked before this existed asks you to unlock it
with the passphrase once more before it can add others.

**Conversation keys.** Once everyone in a conversation has turned encryption on, the next
person to send makes a random AES-256 key and wraps a copy for each member (ECIES: an ephemeral
ECDH key, HKDF-SHA256, AES-GCM). From then on the server refuses plain messages in that
conversation, so an old or tampered client can't quietly fall back. Until everyone has set up,
the chat says who it's waiting for and messages stay plain.

**Kid accounts.** Conversation keys are also wrapped for the parents of any kid account in the
conversation, and everyone in it is shown who those parents are. A parent can only fetch the
messages while an alert about that chat is open, and each look is logged for the kid. See
[KIDS.md](KIDS.md).

**Messages and files.** Each message is AES-GCM with a fresh IV. The additional data binds it
to its conversation and author, so the server can't move it to another chat or change who sent
it without decryption failing. Files are encrypted separately; their real name, type and size
travel inside the encrypted message, and the server stores them as `file` /
`application/octet-stream`.

**Couples kit.** Everything in a chat's couples kit is encrypted with the conversation key too,
bound to the kit so it can't be passed off as a message. See [COUPLES.md](COUPLES.md).

**Checking keys.** The 🔒 in a chat's header lists everyone's security code (from a hash of
their public key). If the code you see for someone matches the one they see for themselves in
Settings, nobody, the server included, has swapped their key.

**Calls.** A call in an encrypted conversation is encrypted too, with LiveKit's end-to-end
encryption (insertable streams, run in a worker). Each call's media key is HKDF of the
conversation key, salted with the time the call started, so everyone in the call works out
the same key without sending it anywhere, and every call gets a different one. Your LiveKit
server only forwards encrypted audio and video. A call in an encrypted conversation never falls
back to plain media: if a browser can't encrypt, or this device hasn't been unlocked, it says
so and doesn't join. Calling in a chat where nobody has written yet makes the conversation
key first, when everyone in it has encryption on, so a first call is encrypted too. Calls in
conversations that can't be encrypted yet (someone hasn't turned encryption on) say "Not
end-to-end encrypted" in the call panel.

**Voice channels** in chat servers aren't end-to-end encrypted yet, like server text channels:
the audio, video and shared screens go through your own LiveKit server only (encrypted in transit), and the
voice panel says so. Someone who loses access to a voice channel (removed from the server, or
the channel is locked or deleted) is taken out of its room straight away.

## Resetting

If you forget your passphrase you can reset: that makes a new key pair. Messages encrypted to
your old key can't be read on your account any more. The next message anyone sends in each
conversation makes a new key version that includes your new key, and the older versions stay
readable for everyone else.

## What it doesn't cover yet

- **One key for the whole account.** Every device shares the account key, so there's no
  per-device list to check or revoke one device. This is the first step of the move to MLS
  (a key per device), which will add that.

- **Forward secrecy.** A conversation key is used until someone resets. Someone who gets your
  private key *and* the server's database could read past messages. A ratchet (Signal-style or
  MLS) would fix that; it's on the roadmap.
- **Metadata.** The server still knows who talks to whom and when, file sizes, and presence and
  typing signals, because it has to route them.
- **Reactions** are stored in the clear: the server sees who reacted to which message with which
  emoji (not the message). Custom emoji, stickers and GIF links inside a message are encrypted
  with it, though loading their pictures tells the server which ones are being looked at.
