# GitHub MCP

A remote MCP server, running as a Cloudflare Worker at `https://github-mcp.example.com/mcp`, that lets AI apps such as
claude.ai read and edit the text files of the GitHub repositories of the token. Every change is a commit authored by the owner of the token,
with a `Co-Authored-By:` line naming the app that made it.

The server offers one tool, `github`, which takes the name of an action and the parameters of that action. The action
`list_actions` describes all the others (`read_file`, `replace_text`, `search`, `move_files`, `list_commits` and so on).
Every action that works on files takes the repository as `owner/name`, and works on its default branch. The Claude app
resets the "always allow" permission of a tool whenever its definition changes, so the name, description and schema of
the tool, and the instructions of the server, in `src/tools.ts`, are fixed text that must never change; actions are added
and changed in `createActions` instead.

The read-only actions over a whole repository (`search`, `count` and `find_notes`) run in a Durable Object,
`RepositoryCache` (`src/repository-cache.ts`), one per repository, which keeps a copy of each text blob of the repository
in its SQLite storage, keyed by blob SHA, with the front matter of each note already parsed. Each query reads the tree
from GitHub, fetches only the blobs that the cache lacks, and drops the cached blobs that the branch no longer has; the
writes of the server hand their new blobs to the cache. A blob SHA names one exact content, so the cache never goes
stale.

The actions whose names start with `test_` (`src/long-call-test.ts`) are a temporary test for the Claude Bridge, added
2026-11-25: whether one tool call from voice Claude can stay open for many minutes and still deliver its result, and
whether the user can keep talking while it waits. `test_wait_quietly` and `test_wait_with_heartbeats` hold the call open
(the second sends a progress notification every 10 s, when the client gives a progress token), `test_mark` writes a
note at once, and `test_log` shows the log, kept in the Durable Object `LongCallTestLogObject`, with an entry every
10 s while a wait runs. When the test is over, the actions, the Durable Object and its binding go, with a migration
that deletes the class.

Designation: claude-first. Claude commits and pushes changes here without asking.

| Command | What it does |
| --- | --- |
| `npm run check` | Type-checks the code with `tsc`. |
| `npm test` | Runs the tests with Vitest. |
| `npm run deploy` | Type-checks, tests, then deploys with Wrangler. |

| Secret | What it is |
| --- | --- |
| `GITHUB_TOKEN` | Fine-grained personal access token of `owner`: all repositories, Contents read and write (plus the mandatory Metadata read), nothing else, no expiry. Without the Administration permission it cannot delete a repository or change its settings, such as branch protection. The action `create_repository` needs Administration (read and write), which the token does not have yet (as of 2026-11-24); with it, the token could delete repositories too, but the server offers no action that does. |
| `GITHUB_OAUTH_CLIENT_ID`, `GITHUB_OAUTH_CLIENT_SECRET` | The GitHub OAuth App "GitHub MCP", whose callback is `https://github-mcp.example.com/callback`; used only to learn who signs in. |
