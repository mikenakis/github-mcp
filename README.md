# GitHub MCP

A remote MCP server, running as a Cloudflare Worker, that lets AI apps such as claude.ai read, search and edit the
files of every GitHub repository that its token reaches, on their default branches. Every change is a commit authored by
the app that made it, with a `Co-Authored-By:` line that also names the app.

> [!WARNING]
> **Anyone allowed to sign in can edit every repository that the token reaches.** The GitHub account named in
> `ALLOWED_GITHUB_LOGIN` signs in once per app, and from then on that app reads, changes, moves and deletes files, and
> creates repositories if the token allows it, in every repository that the token reaches, without asking anyone. Give
> the token only the repositories and permissions you accept that for. Mistakes can be undone from the git history,
> because every change is a commit.

Designation: claude-first. (Claude commits and pushes changes here without asking.)

## What it offers

The server offers one tool, `multitool`, which takes the name of an action and the parameters of that action. The
action `list_actions` describes all the others:

- `read_file`, `read_files` and `read_folder` read files, many in one call, at most 80,000 bytes, about what claude.ai
  and Claude Code accept as one tool result.
- `write_files` applies a list of operations (create, write, replace, insert, delete) in one commit, all or nothing.
- `move_file` and `move_files` move files and folders in one commit, without changing any link; a repository can bring
  its own move workflow, which then makes the moves, e.g. to fix the links too (see "Move workflows" below).
- `list_files` lists a folder, or with `recurse` everything under it, binary files included.
- `search` and `count` find lines by the phrases they contain; `find_files` and `count_files` find files by the values
  of their `field: value` lines; `find_by_name` and `count_by_name` find files by their paths with a glob pattern, in
  one repository or in many.
- `list_commits`, `show_commit_files` and `show_commit` show the history; `list_workflow_runs` and
  `show_workflow_run` show GitHub Actions runs and their jobs, and `show_job_logs` the end of the log of a failed
  step; `start_workflow` starts a workflow that has a `workflow_dispatch` trigger, without waiting for its outcome.
- `list_repositories` lists the repositories that the token reaches; `create_repository` creates one,
  empty, with no commits; the first `write_files` call on it makes its first commit.
- `batch` runs a list of calls of the actions that change something (`write_files`, `move_file`, `move_files`,
  `start_workflow` and `create_repository`), one after another, and stops at the first that fails. Those actions run only this way, even a
  single one. With `wait` false, it answers at once and runs the calls in the background; a failure is told with a line
  `NOTICE:` at the start of the answer to the next call of any action.

Every action that works on files takes the repository as `owner/name`.

## Setting up

You need a Cloudflare account with a domain whose DNS it manages, a GitHub account, Node.js 24 or later, and a claude.ai
plan that allows custom connectors. The Workers Free plan is enough.

1. Clone the repository and run `npm install`.
2. Copy `wrangler.example.jsonc` to `wrangler.jsonc`, which is not committed, and put in it the domain of the server
   (both in `routes` and in `DOMAIN`, e.g. `github-mcp.example.com`), the GitHub account that may sign in
   (`ALLOWED_GITHUB_LOGIN`), and the time zone of the dates (`TIME_ZONE`, an IANA name; UTC if left out).
3. Give Wrangler access to Cloudflare: either run `npx wrangler login`, or set `CLOUDFLARE_API_TOKEN` to an API token
   made from the template "Edit Cloudflare Workers", which may also edit the DNS of the zone of the domain. If the
   token reaches more than one account, also set `CLOUDFLARE_ACCOUNT_ID`. There is no storage to make by hand: the
   first deploy creates the Workers KV namespace `github-mcp-OAUTH_KV`, which keeps the sign-ins, and the SQLite storage
   of the Durable Object `RepositoryCache`, which keeps copies of the files.
4. Deploy with `npm run deploy`, which also attaches the domain to the Worker.
5. Make the GitHub OAuth app through which people sign in: on GitHub, Settings → Developer settings → OAuth Apps → New
   OAuth App, with the homepage `https://<domain>` and the callback URL `https://<domain>/callback`; then generate a
   client secret. The server uses this app only to learn who signs in.
6. Make the token through which the server works: on GitHub, Settings → Developer settings → Personal access tokens →
   Fine-grained tokens → Generate new token, owned by the account whose repositories it serves, for all repositories or
   only the ones you choose, with these repository permissions:

   | Permission | Access | Needed for |
   | --- | --- | --- |
   | Contents | Read and write | Every action on files and commits. |
   | Metadata | Read | Always; GitHub adds it by itself. |
   | Actions | Read and write | `list_workflow_runs` and `show_workflow_run` (read), and `start_workflow` and starting move workflows (write). Read is enough when no repository has a move workflow and `start_workflow` is not used. |
   | Administration | Read and write | Only `create_repository`, and only with access to all repositories. It also lets the token delete repositories and change their settings, although the server offers no action that does; leave it out unless you need `create_repository`. |

7. Store the secrets in the Worker; each command asks for the value:

   ```sh
   npx wrangler secret put GITHUB_TOKEN                # the token of step 6
   npx wrangler secret put GITHUB_OAUTH_CLIENT_ID      # the client ID of the OAuth app of step 5
   npx wrangler secret put GITHUB_OAUTH_CLIENT_SECRET  # the client secret of the OAuth app of step 5
   ```

8. In claude.ai, Settings → Connectors → Add custom connector, with the URL `https://<domain>/mcp`; then connect, allow
   the access on the page of the server, and sign in to GitHub with the allowed account. Optionally set the tool
   `multitool` to "always allow".

`https://<domain>/` answers with a line saying what the server is.

## Move workflows

A plain move keeps every file as it was, so links to and from the moved files break. A repository that needs more,
such as an Obsidian vault whose links must follow the moved notes, can bring its own move workflow:
`.github/workflows/github-mcp-move.yml`. When it has one, `move_file` and `move_files` check the moves against the
files, then start the workflow on the default branch, instead of moving anything themselves, and answer at once: they
never wait for the workflow, so the files reach their new paths only once it has run. A run that fails, or that has
not finished 210 seconds after its start, is told with a line `NOTICE:` at the start of the answer to the next call of
any action. The workflow gets these inputs, all strings:

| Input | What it is |
| --- | --- |
| `moves` | The moves, as a JSON list of objects with the fields `from` and `to`, paths relative to the repository. |
| `message` | The commit message, with its `Co-Authored-By:` line. |
| `author_name`, `author_email` | The author of the commit: the app, as with the other commits of the server. |
| `nudge_url` | The address that the workflow must call with `POST` when it is done, after replacing `{run}` with the id of the run (`$GITHUB_RUN_ID`). |

The workflow makes the moves and the commit and pushes it. It must have a job named `nudge`, which runs last, whatever
the outcome of the other jobs (`needs` on them and `if: always()`), and calls the nudge address. The server does not
poll: each nudge makes it look at the run once, and once every job but `nudge` has completed, it knows the outcome,
and reports a failure with the end of the log of the failed step. The nudge address needs no sign-in, because a nudge
only makes the server look at a run that it started itself and is watching. The workflow of the Obsidian vault of the owner,
which moves with [vault-links](https://github.com/mikenakis/digital-garden-tooling/tree/master/vault-links), is an
example.

## Settings

| Setting | Where | What it is |
| --- | --- | --- |
| `DOMAIN` | `vars` of `wrangler.jsonc` | The domain of the server, the same as in `routes`. The apps get commit addresses at this domain, such as `claude@<domain>`. |
| `ALLOWED_GITHUB_LOGIN` | `vars` of `wrangler.jsonc` | The only GitHub account that may sign in. |
| `TIME_ZONE` | `vars` of `wrangler.jsonc` | The IANA time zone in which the actions show dates; UTC if left out. |
| `GITHUB_TOKEN` | secret | The fine-grained personal access token through which the server reads and writes. |
| `GITHUB_OAUTH_CLIENT_ID`, `GITHUB_OAUTH_CLIENT_SECRET` | secret | The GitHub OAuth app through which people sign in. |

`wrangler.jsonc` is a copy of `wrangler.example.jsonc` with these values filled in, so a change to the bindings in
`wrangler.example.jsonc` has to be copied into it.

## Commands

| Command | What it does |
| --- | --- |
| `npm run check` | Type-checks the code with `tsc`. |
| `npm test` | Runs the tests with Vitest. |
| `npm run deploy` | Type-checks, tests, then deploys with Wrangler. |

## How it works

The name, description and schema of the tool, and the instructions of the server, in `src/tools.ts`, are fixed text,
because the Claude app resets the "always allow" permission of a tool whenever its definition changes; actions are
added and changed in `createActions` instead. The tool is marked read-only, not destructive and not open-world, although
some actions write, because the voice mode of the Claude app asks for approval on every call of any other tool, despite
"always allow"; every change is a commit, so git history can undo it.

Every change to files goes through `write_files`, as a call of `batch` (`src/files.ts`), which applies its operations in one commit through the
Git Data API, all or nothing: it commits on top of the branch head that it started from, checks the version given for
each file, and if a file or the branch changed in between, it commits nothing and names the files. One call may carry
at most 1,000,000 bytes of text. `list_files` with `recurse` reads the recursive tree of `branch:folder` (or of the
branch for the whole repository) in one request; a listing longer than 1,000,000 bytes shows only its first entries,
after a line `TRUNCATED:` with the totals. `list_workflow_runs` and `show_workflow_run` are in `src/workflows.ts`.

`start_workflow` starts the workflow on the default branch, through the `dispatches` endpoint of GitHub with
`return_run_details`, so that the answer gives the id and the address of the run. The server does not watch the run,
because only a workflow that calls the server back when it ends, as a move workflow does, can be watched without timed
polling; the answer ends instead with a line `REMINDER:` that tells the caller to check the outcome later with
`show_workflow_run`. When the workflow cannot be started, the answer gives the cause in a plain sentence, then the error
message of GitHub word for word, as details for the caller, so that a voice app can say why without reading out the
text of GitHub; GitHub answers 422 for several causes (no `workflow_dispatch` trigger, a disabled workflow, wrong
inputs), which only its error message tells apart.

Wherever GitHub pages a list that an action returns, the action pages it the same way: one call returns one page of
GitHub's, and the caller asks for the next page with another call, so no call joins several pages. When GitHub has a
next page (its `Link` header names one), the result starts with a line `MORE:` that gives the number of the next page.
`list_commits` lists up to 100 commits per page, without their files, because the files of each commit cost a request
of their own; `show_commit_files` gives the files of up to 30 commits that the caller picks, the first 300 files of
each, one request per commit. `show_commit` pages the files of a commit as GitHub does, 300 per page.
`list_workflow_runs` lists up to 100 runs per page. `show_workflow_run` pages the jobs of a run, 100 per page, without
logs; `show_job_logs` gives the last 5,000 lines of the log of the failed step of up to 16 jobs that the caller picks,
three requests per job: one for its steps, which say when the failed step ran, and two for its log. `list_repositories` lists 100 repositories per
page, sorted by GitHub.
The server joins pages only for its own work, such as finding the repositories for `find_by_name`.

The read-only actions over a whole repository (`search`, `count`, `find_files` and `count_files`) run in a Durable
Object, `RepositoryCache` (`src/repository-cache.ts`), one per repository, which keeps a copy of each text blob of the
repository in its SQLite storage, keyed by blob SHA. `find_files` and `count_files` are in `src/field-search.ts`. Each
query reads the tree from GitHub, fetches only the blobs that the cache lacks, and drops the cached blobs that the
branch no longer has; the writes of the server hand their new blobs to the cache. A blob SHA names one exact content, so
the cache never goes stale. `search` shows at most 20,000 lines and cuts a line longer than 30,000 characters down to
the 30,000 characters around the match; `find_files` lists at most 2,000 paths. Both start with a `TRUNCATED:` line
when there are more.

`find_by_name` and `count_by_name` (`src/name-search.ts`) match a glob pattern against the whole path, ignoring case,
reading only the tree. They take one repository, a glob pattern over the names of the repositories, or none for all of
them. The Worker lists the repositories and asks the `RepositoryCache` of each one for its matching paths, so that each
Durable Object makes its own requests to GitHub and the Worker stays within the 50 requests per invocation of the
Workers Free plan. `find_by_name` shows at most 2,000 paths, with a `TRUNCATED:` line and the totals when there are more.

`move_file` and `move_files` (`src/moves.ts`) move files and folders in one commit, as if all moved at the same
moment, and change nothing else: a moved file keeps its blob, so links to and from it stay as they were. In a
repository with a move workflow (`src/move-workflow.ts`), the call starts the run and hands it to a Durable Object,
`MoveRunWaiter` (`src/move-run-waiter.ts`), one per run, which keeps the run in storage until its outcome is known.
Each nudge makes it look at the run once, and an alarm 210 seconds after the start of the run looks one last time, in
case no nudge came; it makes no other request to GitHub. It hands a failure to `BatchRunner`, which keeps it for the
next call of any action.

`batch` (`src/batch.ts`) checks every call against the parameters of its action before any runs. A batch with `wait`
false goes to a Durable Object, `BatchRunner` (`src/batch-runner.ts`), one for the whole server, which stores it and
runs it in an alarm, because a Worker may keep working for only a short time after it has answered, while an alarm may
run for minutes. The batches run one after another, in the order in which they came, each
in an alarm of its own; a batch is removed from storage before it runs, so that a retried alarm never runs it twice.
The failures stay in storage until the next call of any action takes them and puts them before its own result.

## Design decisions

- **Our own server.** claude.ai has no GitHub connector that writes. GitHub's own remote MCP server is not supported as
  a claude.ai custom connector, has dozens of tools, and edits a file only by sending the whole file back. Community
  servers would give code written by strangers write access to the repositories, with every update needing a review.
- **One fixed tool.** All actions sit behind one tool whose definition never changes, so that adding or changing an
  action never resets the "always allow" permission in the Claude app. `list_actions` carries the guidance for the
  model and the JSON schema of the parameters of each action, and every call is checked against that schema.
- **Sign-in through GitHub, work through a token.** claude.ai custom connectors accept only OAuth 2.1 with Dynamic
  Client Registration and PKCE, which the Worker provides through Cloudflare's
  [workers-oauth-provider](https://github.com/cloudflare/workers-oauth-provider). To learn who signs in, it sends the
  browser to GitHub through an OAuth app, lets in one account, and keeps nothing of the GitHub token of the user. The
  actions work with a fine-grained personal access token instead, which is simpler than a GitHub App and limits the
  server to the repositories and permissions of the token.
- **Every change is a commit.** History and undo come from git. The app that made a change is its author, with a name
  made from the name it registered with (`client_name`, see `appFromClientName` in `src/text.ts`), so that the history
  tells the changes of each app apart from those of people. No action deletes a repository, because the git history
  cannot undo that.
- **Small edits are cheap.** `replace` and `insert` change a passage without sending the whole file back, which matters
  most when the client is a voice conversation. Every write can carry the version of the file that it started from, and
  fails instead of overwriting a change made in between.
- **The server reads the files itself.** GitHub code search returned nothing for private repositories when this was
  built, so `search` reads the files: the tree in one request, then the blobs through GraphQL, 250 per request, because
  a Worker on the Free plan may make at most 50 requests per invocation. The blob cache keeps a repeated query to about
  10 to 15 ms of CPU, where fetching every file each time cost hundreds of milliseconds.
- **Dates in a chosen time zone.** The Worker runs in UTC, and results are often read aloud, so dates are shown in the
  time zone of `TIME_ZONE`, with its abbreviation.
- **Logs without contents.** Workers Logs keeps one line for every failed request to GitHub (method, URL, status,
  GitHub request ID, response headers and sizes), never the commit message or the content of a file.

## License

GitHub MCP is licensed under the Apache License 2.0 (`LICENSE`).
