# GitHub MCP

A remote MCP server, running as a Cloudflare Worker at `https://github-mcp.example.com/mcp`, that lets AI apps such as
claude.ai read and edit the Markdown files of the private GitHub repository `owner/repository`. Every change is a commit authored by the owner of the token, with a `Co-Authored-By:` line
naming the app that made it.

Designation: claude-first. Claude commits and pushes changes here without asking.

The design, with the alternatives that were examined and the decisions behind it, is in the Claude Doc
[GitHub MCP: Design](https://claude.ai/artifact/M5mvK6r22oECRPKNf9L2zy).

| Command | What it does |
| --- | --- |
| `npm run check` | Type-checks the code with `tsc`. |
| `npm test` | Runs the tests with Vitest. |
| `npm run deploy` | Type-checks, tests, then deploys with Wrangler. |

| Secret | What it is |
| --- | --- |
| `GITHUB_TOKEN` | Fine-grained personal access token of `owner`: only the repository `owner/repository`, Contents read and write, no expiry. |
| `GITHUB_OAUTH_CLIENT_ID`, `GITHUB_OAUTH_CLIENT_SECRET` | The GitHub OAuth App "GitHub MCP", whose callback is `https://github-mcp.example.com/callback`; used only to learn who signs in. |
