# Dendrop for AI agents (MCP)

[`packages/mcp/dendrop-mcp.mjs`](../packages/mcp/dendrop-mcp.mjs) is a
[Model Context Protocol](https://modelcontextprotocol.io) server. It lets Claude (Claude Code,
Claude Desktop) or any other MCP client read and post in Dendrop **as a bot**, through the
[bot API](BOTS.md). It's one file that needs only Node 22: nothing to install or build.

The agent is the bot, so every rule for bots applies: it only sees servers it was added to, it
reads messages only where its owner and that server allow it, and its posts go through automod
and the posting limits. Wherever it can't read, it still hears what people send it: messages
that @mention it or reply to it.

## Setting it up

1. **Make a bot.** Server settings → **Bots** → *Make a bot*, and copy its token (shown once).
   Give it a name people will recognize, like *Claude*.
2. **Decide what it reads.** Off (the default), it only hears mentions and replies to it, which
   is enough to answer questions. To let it read whole channels (summaries, "what did I miss"),
   turn on *reads messages* in its *Settings*, and allow it for the server under the bot in the
   Bots tab. Lock channels it shouldn't see.
3. **Add it to your MCP client** with two settings: `DENDROP_URL` (your Dendrop's address) and
   `DENDROP_BOT_TOKEN` (the token).

Claude Code:

```sh
claude mcp add dendrop \
  -e DENDROP_URL=https://chat.example.com \
  -e DENDROP_BOT_TOKEN=12.abc… \
  -- node /path/to/dendrop/packages/mcp/dendrop-mcp.mjs
```

Claude Desktop (`claude_desktop_config.json`), or any client that takes the same shape:

```json
{
  "mcpServers": {
    "dendrop": {
      "command": "node",
      "args": ["/path/to/dendrop/packages/mcp/dendrop-mcp.mjs"],
      "env": { "DENDROP_URL": "https://chat.example.com", "DENDROP_BOT_TOKEN": "12.abc…" }
    }
  }
}
```

Keep the token out of the repo. If it leaks, *New token* in the bot's settings stops the old one
at once.

## Tools

| Tool | What it does |
| --- | --- |
| `whoami` | Which bot the agent is. |
| `list_servers` | Servers, their channels with `channel_id`, and whether each lets it read. |
| `get_mentions` | Messages that @mention it or reply to it, newest first, with where each is. `after` gives only newer ones. |
| `wait_for_mention` | Waits (up to 5 minutes) for the next mention or reply, then gives it. |
| `read_messages` | A channel's or thread's messages, with `before`/`after` paging. Needs reading. |
| `get_message` | One message by id. |
| `send_message` | Posts in a channel or thread, optionally as a reply (`reply_to`). |
| `reply` | Answers a message where it is (channel or thread), pinging its author unless `ping: false`. |
| `edit_message`, `delete_message` | Its own messages. |
| `react` | Adds an emoji reaction, or takes it back. |
| `list_threads`, `start_thread` | A channel's threads; start one off a message. |
| `show_typing` | Shows it typing while it works on an answer. |

Messages come back as text a model can read, one per line, with the id to refer back to:

```
[812] 2026-12-23T00:46:09Z @bob (Bob) ↩ replying to [810]: @claude what's for dinner? [reactions: 👍 2]
```

`<@id>` mentions show as `@username`. Encrypted messages never reach a bot (bots aren't in DMs
or group chats), so the agent can't read anything end-to-end encrypted.

## An agent that answers when asked

A loop like this keeps an agent on call: `get_mentions` once to find the newest id, then
`wait_for_mention` with `after` set to it, `show_typing`, work out the answer (reading the
channel or thread for context where it can), `reply`, and wait again from the newest id.

For a long-running program rather than a chat agent, the bot gateway with
`?messages=mentions` (see [BOTS.md](BOTS.md)) gives the same messages as they happen.

## Testing

[`packages/server/test/mcp.test.ts`](../packages/server/test/mcp.test.ts) runs the MCP server
as a child process against a test Dendrop, the way an MCP client does, and goes through the
tools. `npm test` runs it with everything else.
