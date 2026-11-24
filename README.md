# GitHub MCP

A remote MCP server, running as a Cloudflare Worker at `https://github-mcp.example.com/mcp`, that lets AI apps such as
claude.ai read and edit the text files of the GitHub repositories of the token. Every tool takes the repository as
`owner/name`, so the caller picks the repository on every call; the server works on the default branch of that
repository. Every change is a commit authored by the owner of the token, with a `Co-Authored-By:` line naming the app that made it.

Designation: claude-first. Claude commits and pushes changes here without asking.

| Command | What it does |
| --- | --- |
| `npm run check` | Type-checks the code with `tsc`. |
| `npm test` | Runs the tests with Vitest. |
| `npm run deploy` | Type-checks, tests, then deploys with Wrangler. |

| Secret | What it is |
| --- | --- |
| `GITHUB_TOKEN` | Fine-grained personal access token of `owner`: all repositories, Contents read and write (plus the mandatory Metadata read), nothing else, no expiry. Without the Administration permission it cannot delete a repository or change its settings, such as branch protection. The tool `create_repository` needs Administration (read and write), which the token does not have yet (as of 2026-11-24); with it, the token could delete repositories too, but the server offers no tool that does. |
| `GITHUB_OAUTH_CLIENT_ID`, `GITHUB_OAUTH_CLIENT_SECRET` | The GitHub OAuth App "GitHub MCP", whose callback is `https://github-mcp.example.com/callback`; used only to learn who signs in. |
