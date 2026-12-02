# FamilySearch MCP Server

A local [Model Context Protocol](https://modelcontextprotocol.io/) (MCP) server for [FamilySearch](https://www.familysearch.org). Gives AI assistants access to search the Family Tree, view person details, explore ancestors and descendants, and search historical records.

## Features

- **Family Tree search & profiles** — find people and inspect full facts, parents, siblings, spouses, and children
- **Pedigree exploration** — ancestors (up to 8 generations) and descendants (up to 4 generations with spouses)
- **Sources, memories, notes & history** — attached records, photos/stories, research notes, change history, record hints, research suggestions, and data quality
- **Historical records, full-text & catalog** — search indexed records, transcribed handwritten documents, collections, library catalog, and standardized places/dates
- **Record images** — list digitized film frames, view them inline, and download full-resolution JPGs
- **Browser session auth** — log in once with Brave, Chrome, or Edge; no FamilySearch API key required

## How it works

FamilySearch does not approve direct API access for most personal projects. This server reuses your **browser session cookies** and calls the same internal `/service/` endpoints the website uses. Your session is stored locally at `~/.familysearch-mcp/config.json`.

## Prerequisites

- [Node.js](https://nodejs.org/) 18+ and npm
- [Brave](https://brave.com/download/), Google Chrome, or Microsoft Edge — Playwright's bundled Chromium is blocked by FamilySearch bot detection (`BROWSER_PATH` / `BRAVE_PATH` overrides)
- A free FamilySearch account

## Installation

### 1. Clone and build

```bash
git clone https://github.com/JonathanReiss15/familysearch-mcp.git
cd familysearch-mcp
npm install
npm run build
```

### 2. Log in to FamilySearch

```bash
npm run login
```

This opens Brave with a dedicated profile. Sign in when prompted. Your session is saved to `~/.familysearch-mcp/config.json`.

> **Tip:** You can also ask your AI assistant to run the `login-with-browser` tool after the MCP is connected.

### 3. Configure your MCP client

Add the server to your client using **stdio** transport. Replace `/path/to/familysearch-mcp` with the absolute path to this repo.

**Recommended config** (uses `cwd` so you don't need absolute paths in `args`):

```json
{
  "mcpServers": {
    "familysearch": {
      "command": "node",
      "args": ["build/index.js"],
      "cwd": "/path/to/familysearch-mcp"
    }
  }
}
```

Run `npm run build` whenever you pull changes.

---

## MCP client setup

### Cursor

**Project-scoped** — create `.cursor/mcp.json` in your project (or add globally in **Cursor Settings → MCP**):

```json
{
  "mcpServers": {
    "familysearch": {
      "command": "node",
      "args": ["build/index.js"],
      "cwd": "/path/to/familysearch-mcp"
    }
  }
}
```

Restart Cursor or reload MCP servers after saving.

### Claude Desktop

Edit `claude_desktop_config.json`:

| Platform | Config path |
|---|---|
| macOS | `~/Library/Application Support/Claude/claude_desktop_config.json` |
| Windows | `%APPDATA%\Claude\claude_desktop_config.json` |

```json
{
  "mcpServers": {
    "familysearch": {
      "command": "node",
      "args": ["build/index.js"],
      "cwd": "/path/to/familysearch-mcp"
    }
  }
}
```

Restart Claude Desktop after saving.

### Claude Code

From the repo directory:

```bash
claude mcp add familysearch -- node build/index.js
```

Or with an absolute path from anywhere:

```bash
claude mcp add familysearch -- node /path/to/familysearch-mcp/build/index.js
```

Verify with `claude mcp list`.

### Codex

From the repo directory (after `npm run build`):

```bash
codex mcp add familysearch -- node build/index.js
```

Or add to `~/.codex/config.toml`:

```toml
[mcp_servers.familysearch]
command = "node"
args = ["build/index.js"]
cwd = "/path/to/familysearch-mcp"
```

Use `/mcp` in Codex to confirm the server is connected.

This repo also includes `.codex/config.toml` for project-scoped config when the directory is trusted.

### VS Code

Add to your user MCP config (**Command Palette → `MCP: Open User Configuration`**) or `.vscode/mcp.json` in a workspace:

```json
{
  "servers": {
    "familysearch": {
      "command": "node",
      "args": ["build/index.js"],
      "cwd": "/path/to/familysearch-mcp"
    }
  }
}
```

### Windows

If `node` is not found, use the full path to your Node executable. For clients that struggle with direct `node` invocation, wrap with `cmd`:

```json
{
  "mcpServers": {
    "familysearch": {
      "command": "cmd",
      "args": ["/c", "node", "build/index.js"],
      "cwd": "C:\\path\\to\\familysearch-mcp"
    }
  }
}
```

---

## Authentication

### Option 1: Browser login (recommended)

```bash
npm run login
```

Opens Brave (not headless Chromium) to avoid FamilySearch bot detection.

### Option 2: Copy cookies manually

1. Log in at [familysearch.org](https://www.familysearch.org)
2. In DevTools → Console, run: `copy(document.cookie)`
3. Use the `set-session-cookie` MCP tool with the copied string

The full cookie string is required — bot protection cookies like `reese84` and `incap_ses_*` must be included, not just `fssessionid`.

---

## Tools

| Tool | Description |
|---|---|
| `login-with-browser` | Open browser, log in, and save session locally |
| `set-session-cookie` | Authenticate by pasting cookies from your browser |
| `get-current-user` | View your signed-in account (name, email, tree person ID) |
| `search-persons` | Search individuals in the Family Tree |
| `get-person` | Get full facts, parents, siblings, spouses, and children |
| `get-ancestors` | View ancestors (Ahnentafel-numbered, default 4 gens, max 8) |
| `get-descendants` | View descendants with spouses (default 2 gens, max 4) |
| `relationship-to-me` | Explain how you are related to a Family Tree person |
| `get-sources` | List sources attached to a Family Tree person |
| `get-record` | Read a full historical record (persons, facts, relationships) |
| `get-memories` | List memories (photos, stories, documents) for a person |
| `get-notes` | Read research notes on a Family Tree person |
| `get-change-history` | View recent changes on a Family Tree person |
| `get-record-hints` | View suggested historical record matches for a person |
| `get-research-suggestions` | Scan ancestors & children for pending hints and suggestions |
| `get-data-quality` | Check data-quality scores and conflicts for a person |
| `search-records` | Search indexed historical records (with date/place/relative filters) |
| `search-fulltext` | Search transcribed handwritten documents (wills, deeds, etc.) |
| `search-collections` | Find historical record collections by keyword and year |
| `search-catalog` | Search the FamilySearch Library catalog |
| `standardize-place` | Match a place name to FamilySearch standard places |
| `standardize-date` | Interpret a genealogical date into standard form |
| `get-film-images` | List image ARKs and catalog entries of a digitized film (DGS) |
| `view-image` | Show a record image inline for reading/transcribing |
| `download-image` | Save a full-resolution record image JPG (`FAMILYSEARCH_DOWNLOAD_DIR` or `~/Downloads/familysearch/<DGS>/`) |
| `download-film-images` | Save a range of film images (max 200 per call, skips existing) |

> **Note on view-only images:** FamilySearch marks some images view-only (`allowDownload=false`). `download-image` and `download-film-images` refuse those by default and suggest `view-image`; passing `ignoreDownloadRestriction: true` overrides this against FamilySearch's download setting at your own risk.

### Example prompts

```
Search for persons named "John Smith" born in "New York"
```

```
Get person with personId G2KQ-JTH
```

```
Get 4 generations of ancestors for personId G2KQ-JTH
```

```
Search historical records for surname "Reiss" in "Pennsylvania"
```

---

## Troubleshooting

| Problem | Fix |
|---|---|
| "Not authenticated" errors | Run `npm run login` or use `set-session-cookie` |
| Session expired / 401 errors | Re-run `npm run login` |
| "Request blocked by FamilySearch security (error 15)" | Re-run `npm run login` to refresh bot-protection cookies |
| Brave not found | Install [Brave](https://brave.com/download/) or set `BRAVE_PATH` to your Brave executable |
| MCP tools not appearing | Confirm `npm run build` succeeded and restart your MCP client |
| `node` not found | Use the full path to your Node binary in the MCP config |

---

## Security

- Session cookies are stored locally in `~/.familysearch-mcp/config.json`
- They grant the same access as your browser session — **never share this file**
- Sessions expire after inactivity; re-authenticate when tools return auth errors
- This server runs locally over stdio; no data is sent to third parties

## License

MIT
