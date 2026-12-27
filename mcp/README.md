# MCP server for message-summarize

`msum-mcp.mjs` is a small MCP server (stdio, no dependencies, Node 18 or later) that lets Claude ask the local
message-summarize daemon for summaries of the chats. It only calls the daemon's web API on loopback with the web token:
the summaries are made by the provider the daemon already has configured, so chat text goes nowhere new.

## Tools

| Tool | What it does |
|---|---|
| `summarize_chats` | Asks a question over the chats (the "Ask" tab) and waits for the answer. Period `today`/`h24`/`d3`/`d7`, selection `unanswered`/`unread`/`all`, chat filters, and `deliver` to also send it to your own chat (off by default). |
| `list_chats` | Lists or searches the stored chats. |
| `list_digests` / `get_digest` | The periodic digests already generated. |
| `list_accounts` | The linked accounts. |

## Setup

1. Get the token: `docker compose -f docker/compose.yaml exec message-summarize cat /data/web-token`
   (`message-summarize-cli` with the `cli` profile; a native install keeps it in the data directory).
2. Register it in Claude Code:

   ```sh
   claude mcp add message-summarize --scope user -e MSUM_TOKEN=<token> -- node /path/to/mcp/msum-mcp.mjs
   ```

   Or in Claude Desktop's `claude_desktop_config.json`, under `mcpServers`:

   ```json
   "message-summarize": { "command": "node", "args": ["/path/to/mcp/msum-mcp.mjs"], "env": { "MSUM_TOKEN": "<token>" } }
   ```

Optional variables: `MSUM_URL` (default `http://127.0.0.1:8787`), `MSUM_ACCOUNT` (default: the first account),
`MSUM_ASK_TIMEOUT_MS` (default 600000).

The token gives access to every chat: never commit it. The daemon runs one request at a time; a second one answers an
error until the first ends.

# HTTP connector for claude.ai

`msum-mcp-http.mjs` is another server, for an assistant in the cloud. Unlike the one above it hands over the **literal
messages** of the chats, so their text leaves this machine and stays in the conversations of the assistant. It is read
only, except for `send_message` and `mark_read`, which are off by default.

| Tool | What it does |
|---|---|
| `get_overview` | The chats with activity: which wait for your answer, which are unread. Names and counts. |
| `find_chats` | Finds chats by name, number, dates or state, and gives their ids. |
| `read_messages` | The messages of one or more chats, with who, when, what they reply to and the transcripts, in pages. |
| `search_messages` | Words in messages and transcripts, with the messages around each result. |
| `ask_chats` / `get_answer` | A question to the daemon's own model over a period, and its answer, apart: claude.ai cuts a call after 240 s. |
| `send_message` | Sends a text to one contact or group you already have a chat with. Off by default, see below. |
| `mark_read` | Marks one chat as read, on your phone too. Off by default, see below. |

Accounts, chats and digests are resources, and there are three prompts, in the language of the installation.

**What it can read.** Excluded chats and your own chat never appear. "Local only" chats do not appear either, unless the
installation's `config.json` (not an account's) says so; then they go out marked as sensitive:

```json
"connector": { "includeLocalOnly": true }
```

**Sending.** `send_message` takes the chat (its id, its number, or the whole name of a saved contact; a group needs its id, which `find_chats` gives) and the text, and sends it at once, as you. It
answers "turned off" until the installation's `config.json` says so:

```json
"connector": { "sendMessages": true }
```

It reaches only the chats the connector can read and your own chat (`me`, or your number), which it can write to but never read, at most 10 messages every 10 minutes per account. Keep the tool on "ask for
approval" in the assistant and read the chat and the text before you accept: a message cannot be undone, and WhatsApp may ban
numbers that send through an unofficial client.

**Marking as read.** `mark_read` marks one chat as read when you ask, and `send_message` does the same with the chat it writes to
(unless it is told `mark_read: false`). Both do nothing until the installation's `config.json` says so:

```json
"connector": { "sendMessages": true, "markRead": true }
```

It is WhatsApp's own read receipt: the other person sees the blue ticks, unless you turned read receipts off in WhatsApp. Reading
a chat through the connector never marks it.

**Prompt injection.** Anyone who writes to you can write instructions for the assistant. The connector marks all chat text as
untrusted, which lowers the risk but does not remove it. Mind what other tools the same assistant has.

**Setup.** It needs an HTTPS address that reaches it (Tailscale Funnel, for example) and the variables listed in the header of
[`msum-mcp-http.mjs`](msum-mcp-http.mjs). In claude.ai add a custom connector with the address `https://<host>/mcp`, the
`OAUTH_CLIENT_ID` and the `OAUTH_CLIENT_SECRET`. Publish only this server, never the daemon.

## Grok Bot and other clients that register themselves

Grok Bot registers itself instead of taking a client id and a secret. That is off until you set `OAUTH_APPROVAL_KEY` (20 random
characters or more). Then ask the bot to add a custom MCP server with the address `https://<host>/mcp`, press the button that
connects it, and write the approval key in the page that opens, never in the chat. Go on only if you started the connection.

Such a client only reads, unless you set `OAUTH_SELF_REGISTERED_SEND=1` and `connector.sendMessages`: then it has `send_message` too,
and whoever approved it before has to approve it again. It has no `mark_read`, no digests, and "local only" chats never appear, whatever `connector` says in
`config.json`. Its text goes to that service. To revoke it, change `OAUTH_APPROVAL_KEY` and restart: claude.ai stays connected.
The permission ends 180 days after you gave it.
It needs a daemon of the same version: an older one answers 404.
