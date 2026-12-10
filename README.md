# GitHub MCP

A remote MCP server, running as a Cloudflare Worker at `https://github-mcp.example.com/mcp`, that lets AI apps such as
claude.ai read and edit the text files of the GitHub repositories of the token. Every change is a commit authored by the owner of the token,
with a `Co-Authored-By:` line naming the app that made it.

The server offers one tool, `github`, which takes the name of an action and the parameters of that action. The action
`list_actions` describes all the others (`read_files`, `write_files`, `search`, `move_files`, `list_commits` and so on).
Every action that works on files takes the repository as `owner/name`, and works on its default branch. The Claude app
resets the "always allow" permission of a tool whenever its definition changes, so the name, description and schema of
the tool, and the instructions of the server, in `src/tools.ts`, are fixed text that must never change; actions are added
and changed in `createActions` instead.

Every change to files goes through `write_files` (`src/files.ts`), which applies a list of operations (create, write,
replace, insert, delete) in one commit through the Git Data API, all or nothing: it commits on top of the branch head
that it started from, checks the version given for each file, and if a file or the branch changed in between, it
commits nothing and names the files. One call may carry at most 1,000,000 bytes of text. `read_files` and
`read_folder` read many files in one call, at most 80,000 bytes, about what claude.ai and Claude Code accept as one
tool result. `list_files` lists the files and folders directly under a folder, or, with `recurse`, every file and
folder under it at any depth, binary files included, in one request (GitHub's recursive tree of `branch:folder`, or
of the branch for the whole repository), so that it finds files that `search` cannot, such as icons; a listing longer
than 80,000 bytes shows only its first entries, after a line `TRUNCATED:` with the totals. `list_repositories` lists the repositories of the account of the token; `list_workflow_runs` and
`show_workflow_run` (`src/workflows.ts`) show GitHub Actions runs and the end of the log of a failed step.

The read-only actions over a whole repository (`search`, `count`, `find_files` and `count_files`) run in a Durable
Object, `RepositoryCache` (`src/repository-cache.ts`), one per repository, which keeps a copy of each text blob of the
repository in its SQLite storage, keyed by blob SHA. `search` and `count` find lines by the phrases they contain;
`find_files` and `count_files` find files by the values of their `field: value` lines (`src/field-search.ts`),. Each query reads the tree
from GitHub, fetches only the blobs that the cache lacks, and drops the cached blobs that the branch no longer has; the
writes of the server hand their new blobs to the cache. A blob SHA names one exact content, so the cache never goes
stale.

`find_by_name` and `count_by_name` (`src/name-search.ts`) find files by their paths with a glob pattern matched
against the whole path, ignoring case, binary files included, reading only the tree. They take one repository, a glob
pattern over the names of the repositories of the account, or none for all of them. The Worker lists the repositories
and asks the `RepositoryCache` of each one for its matching paths, so that each Durable Object makes its own requests
to GitHub and the Worker stays within the 50 requests per invocation of the Workers Free plan. `find_by_name` shows at
most 200 paths, with a `TRUNCATED:` line and the totals when there are more, as `search` does.

Designation: claude-first. Claude commits and pushes changes here without asking.

The action `move_files` resolves and rewrites wiki links relative to the root of the Obsidian vault, which is the nearest
folder above the note that holds a `.obsidian` folder (the root of the repository in
`owner/repository`), or the root of the repository when no `.obsidian` folder exists; notes outside every vault have no wiki links, and moves into or out of a
vault are refused.

| Command | What it does |
| --- | --- |
| `npm run check` | Type-checks the code with `tsc`. |
| `npm test` | Runs the tests with Vitest. |
| `npm run deploy` | Type-checks, tests, then deploys with Wrangler. |

| Secret | What it is |
| --- | --- |
| `GITHUB_TOKEN` | Fine-grained personal access token of `owner`, named `GitHub MCP` in GitHub's list of tokens: all repositories, Contents and Actions read and write (plus the mandatory Metadata read; Actions since 2026-12-10), nothing else, no expiry. Without the Administration permission it cannot delete a repository or change its settings, such as branch protection. The action `create_repository` needs Administration (read and write), which the token does not have yet (as of 2026-11-24); with it, the token could delete repositories too, but the server offers no action that does. |
| `GITHUB_OAUTH_CLIENT_ID`, `GITHUB_OAUTH_CLIENT_SECRET` | The GitHub OAuth App "GitHub MCP", whose callback is `https://github-mcp.example.com/callback`; used only to learn who signs in. |
