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
