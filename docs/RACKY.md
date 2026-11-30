# Racky

Racky is a self-hosted notes app. **Save to Racky**
sends any Dendrop message, with its files, to your own Racky notes as a new note.

## Setting it up

1. In Racky: **Settings → Capture → Chat apps → New chat address**. Copy the address it shows
   once (it looks like `https://notes.example.com/api/capture/chat/rkc_...`).
2. In Dendrop: **Settings → Racky**, paste it, **Save**, then **Test**. Racky's reply shows under
   the buttons, and a "Test from Dendrop" note appears in Racky.
3. Hover a message (tap it on a phone) and press 🗒️ **Save to Racky**. A line under the chat says
   "Saved to Racky" with a link to the new note, or what went wrong.

## How it works

- **Each person sets their own address, on each device.** It's a secret (anyone with it can add
  notes), so it's kept only in that device's storage. Dendrop has no per-person settings store on
  the server, and it never sees or shares the address. **Remove** forgets it.
- **Straight from your device to Racky.** The app posts JSON to the address with `fetch`, without
  cookies: `text` (the message with mentions and custom emoji written out), `author`, `channel`
  (the chat's name, or `Server #channel`) and `attachments` (`[{ filename, contentType, content }]`,
  base64). Racky answers CORS for any origin on that address.
- **Encrypted chats work.** Files are downloaded with your normal session and, in end-to-end
  encrypted chats, decrypted on your device the same way they are for viewing. The Dendrop server
  never sees the text or files you send to Racky. Files over 25 MB are left out, and at most 20 go.
- **Not for kid accounts.** The button doesn't show for kids, so nothing leaves the family's
  oversight that way.
- **No message links yet.** Dendrop has no link to a single message, so no `url` is sent.

Desktop (Electron), Android and iPhone apps load the same web client, so the button works there
too. Dendrop's web client sets no Content-Security-Policy, so nothing needs allowing. One catch: a
Dendrop opened over `https://` can't send to a Racky on plain `http://` (browsers block mixed
content), so give Racky an `https://` address.
