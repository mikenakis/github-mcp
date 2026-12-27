import { assert, ToolFailure } from "./failure.ts";

export interface FileVersion {
	path: string;
	text: string;
	/** [Claude] The blob SHA of the file, which a later write passes back to prove it started from this version. */
	version: string;
}

export interface DirectoryEntry {
	path: string;
	kind: "file" | "directory";
}

/**
 * [Claude] Represents a file of the repository as the git tree lists it.
 */
export interface TreeFile {
	path: string;
	mode: string;
	sha: string;
	size: number;
}

/**
 * [Claude] Represents the branch at one commit: its files, and the paths of anything else in the tree that is not a
 * file or a folder, such as a submodule.
 */
export interface Snapshot {
	commit: string;
	tree: string;
	files: TreeFile[];
	otherPaths: string[];
}

/**
 * [Claude] Represents one entry of a commit made with `commitChanges`: a file that gets the given blob or text, or a
 * file that is deleted (`sha: null`).
 */
export type TreeChange = { path: string; mode: string; sha: string | null } | { path: string; mode: string; content: string };

/**
 * [Claude] GraphQL can return the text of many blobs in one request; the batches stay small enough for GitHub to answer
 * each one well within its timeout of 10 seconds.
 */
const blobsPerQuery = 250;

/**
 * [Claude] A Worker has 128 MB of memory and little CPU time, so a request that would read more text than this
 * fails before it starts.
 */
export const maximumTextBytes = 24_000_000;

export function requireReadableSize( files: readonly TreeFile[] ): void {
	const totalSize = files.reduce( ( sum, file ) => sum + file.size, 0 );
	if( totalSize > maximumTextBytes )
		throw new ToolFailure( `That is ${Math.round( totalSize / 1e6 )} MB of files, more than this server can read in one call.` );
}

/**
 * [Claude] Returns the SHA that git gives to a blob with the text, encoded as UTF-8, which is the SHA that the tree
 * lists for a file with that text.
 */
export async function gitBlobSha( text: string ): Promise<string> {
	const content = new TextEncoder().encode( text );
	const header = new TextEncoder().encode( `blob ${content.length}\0` );
	const bytes = new Uint8Array( header.length + content.length );
	bytes.set( header );
	bytes.set( content, header.length );
	const digest = new Uint8Array( await crypto.subtle.digest( "SHA-1", bytes ) );
	return [ ...digest ].map( byte => byte.toString( 16 ).padStart( 2, "0" ) ).join( "" );
}

export interface CommitFile {
	path: string;
	/** [Claude] The path that the file had before the commit, for a renamed or copied file; otherwise `undefined`. */
	previousPath: string | undefined;
	/** [Claude] The status that GitHub reports: "added", "removed", "modified", "renamed", "copied" or "changed". */
	status: string;
	/** [Claude] The unified diff of the file, or `undefined` when GitHub gives none, as for a binary or a huge file. */
	patch: string | undefined;
}

export interface Commit {
	id: string;
	/** [Claude] The author date, in the ISO 8601 form that GitHub reports. */
	date: string;
	authorName: string;
	message: string;
	files: CommitFile[];
}

/**
 * [Claude] Each listed commit costs one request to GitHub on top of the list itself, because the list does not include
 * the files of each commit.
 * A Worker on the Workers Free plan may make at most 50 such requests per invocation
 * (https://developers.cloudflare.com/workers/platform/limits/), so the count stays well below that.
 */
export const maximumCommitCount = 20;

export type Fetcher = ( input: string, init?: RequestInit ) => Promise<Response>;

const apiOrigin = "https://api.github.com";
const commitIdPattern = /^[0-9a-f]{4,40}$/i;
const repositoryNamePattern = /^([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)$/;

interface GitHubCommit {
	sha: string;
	commit: { author: { name: string; date: string }; message: string };
	files?: { filename: string; previous_filename?: string; status: string; patch?: string }[];
}

function commitFromGitHubCommit( body: GitHubCommit ): Commit {
	const files = ( body.files ?? [] ).map( file => ( {
		path: file.filename,
		previousPath: file.previous_filename,
		status: file.status,
		patch: file.patch
	} ) );
	return { id: body.sha, date: body.commit.author.date, authorName: body.commit.author.name, message: body.commit.message, files };
}

function textFromBase64( base64: string ): string {
	const binary = atob( base64.replace( /\s/g, "" ) );
	const bytes = Uint8Array.from( binary, character => character.charCodeAt( 0 ) );
	return new TextDecoder( "utf-8", { fatal: true, ignoreBOM: false } ).decode( bytes );
}

function base64FromText( text: string ): string {
	const bytes = new TextEncoder().encode( text );
	let binary = "";
	for( const byte of bytes )
		binary += String.fromCharCode( byte );
	return btoa( binary );
}

function requestHeaders( token: string, accept: string ): Record<string, string> {
	return {
		"Authorization": `Bearer ${token}`,
		"Accept": accept,
		"User-Agent": "github-mcp",
		"X-GitHub-Api-Version": "2022-11-28"
	};
}

/**
 * [Claude] Writes one line about a request to GitHub that failed to the log of the Worker, which Workers Logs keeps
 * for a few days, so that an error such as an HTTP 500 with an empty body can be traced afterwards.
 * The line names the fields of the request body but never their values, so that no commit message or file content
 * reaches the log; of the file content, only the length is logged.
 */
function logFailedRequest( method: string, url: string, body: unknown, serializedBody: BodyInit | null | undefined,
	started: number, response: Response | undefined, error: unknown ): void {
	const fields = typeof body === "object" && body !== null ? body as Record<string, unknown> : {};
	const entry: Record<string, unknown> = {
		event: "github-request-failed",
		method,
		url,
		milliseconds: Date.now() - started,
		requestBytes: typeof serializedBody === "string" ? new TextEncoder().encode( serializedBody ).length : 0,
		bodyKeys: Object.keys( fields )
	};
	if( typeof fields["content"] === "string" )
		entry["contentBase64Length"] = fields["content"].length;
	if( response !== undefined ) {
		entry["status"] = response.status;
		entry["statusText"] = response.statusText;
		entry["requestId"] = response.headers.get( "X-GitHub-Request-Id" );
		entry["responseHeaders"] = Object.fromEntries( response.headers );
	}
	if( error !== undefined )
		entry["error"] = error instanceof Error ? `${error.name}: ${error.message}` : String( error );
	console.error( JSON.stringify( entry ) );
}

function encodedPath( path: string ): string {
	return path.split( "/" ).map( encodeURIComponent ).join( "/" );
}

const repositoryShortNamePattern = /^[A-Za-z0-9._-]+$/;

export interface CreatedRepository {
	fullName: string;
	defaultBranch: string;
	isPrivate: boolean;
}

/**
 * [Claude] Creates an empty repository, with no commits, owned by the account of the token.
 * GitHub answers 403 when the token lacks the Administration permission, so the failure names that permission.
 */
export async function createRepository( token: string, name: string, description: string | undefined, isPrivate: boolean,
	fetcher: Fetcher ): Promise<CreatedRepository> {
	const trimmed = name.trim();
	if( !repositoryShortNamePattern.test( trimmed ) || trimmed === "." || trimmed === ".." )
		throw new ToolFailure( `"${name}" is not a valid repository name; use only letters, digits, ".", "-" and "_".` );
	const body: Record<string, unknown> = { name: trimmed, private: isPrivate };
	if( description !== undefined && description.trim() !== "" )
		body["description"] = description.trim();
	const response = await fetcher( `${apiOrigin}/user/repos`, {
		method: "POST",
		headers: requestHeaders( token, "application/vnd.github+json" ),
		body: JSON.stringify( body )
	} );
	if( response.status === 422 )
		throw new ToolFailure( `GitHub refused to create the repository "${trimmed}", probably because one with that name ` +
			`already exists: ${( await response.text() ).slice( 0, 500 )}` );
	if( response.status === 403 )
		throw new ToolFailure( "GitHub refused to create the repository: the token of this server lacks the Administration " +
			"(read and write) permission." );
	if( !response.ok )
		throw new Error( `GitHub refused to create the repository "${trimmed}": HTTP ${response.status} ${( await response.text() ).slice( 0, 500 )}` );
	const created = await response.json() as { full_name: string; default_branch: string; private: boolean };
	return { fullName: created.full_name, defaultBranch: created.default_branch, isPrivate: created.private };
}

export interface RepositorySummary {
	fullName: string;
	isPrivate: boolean;
	description: string | undefined;
	defaultBranch: string;
	/** [Claude] The date of the last push, in the ISO 8601 form that GitHub reports, or `undefined` for none. */
	pushedAt: string | undefined;
	isArchived: boolean;
	isFork: boolean;
}

/**
 * [Claude] Each page of the repository list is one request, and a Worker on the Workers Free plan may make at most 50
 * requests per invocation, so the list stops after this many pages of 100.
 */
const maximumRepositoryPages = 20;

/**
 * [Claude] Returns every repository that the account of the token owns and the token reaches.
 */
export async function listRepositories( token: string, fetcher: Fetcher ): Promise<RepositorySummary[]> {
	const repositories: RepositorySummary[] = [];
	for( let page = 1; page <= maximumRepositoryPages; page++ ) {
		const url = `${apiOrigin}/user/repos?affiliation=owner&per_page=100&page=${page}`;
		const response = await fetcher( url, { method: "GET", headers: requestHeaders( token, "application/vnd.github+json" ) } );
		if( !response.ok )
			throw new Error( `GitHub refused to list the repositories: HTTP ${response.status} ${( await response.text() ).slice( 0, 500 )}` );
		const body = await response.json() as { full_name: string; private: boolean; description: string | null;
			default_branch: string; pushed_at: string | null; archived: boolean; fork: boolean }[];
		for( const entry of body )
			repositories.push( {
				fullName: entry.full_name,
				isPrivate: entry.private,
				description: entry.description ?? undefined,
				defaultBranch: entry.default_branch,
				pushedAt: entry.pushed_at ?? undefined,
				isArchived: entry.archived,
				isFork: entry.fork
			} );
		if( body.length < 100 )
			return repositories;
	}
	throw new ToolFailure( `There are more than ${maximumRepositoryPages * 100} repositories, more than this server lists.` );
}

export class EmptyRepositoryFailure extends ToolFailure {
	constructor( fullName: string ) {
		super( `The repository "${fullName}" has no commits yet.` );
	}
}

/**
 * [Claude] Represents the refusal of GitHub to move the branch to a new commit, because a commit landed on the branch
 * after the new commit was based on it.
 */
export class BranchMovedFailure extends ToolFailure {
	constructor() {
		super( "The repository changed while the commit was being made. Nothing was changed; try again." );
	}
}

export interface WorkflowRun {
	id: number;
	workflowName: string;
	/** [Claude] The title that GitHub shows for the run, usually the first line of the commit message. */
	title: string;
	branch: string;
	event: string;
	/** [Claude] "queued", "in_progress", "completed" and so on, as GitHub reports it. */
	status: string;
	/** [Claude] "success", "failure", "cancelled" and so on, as GitHub reports it, or `undefined` while the run is not completed. */
	conclusion: string | undefined;
	commit: string;
	createdAt: string;
	updatedAt: string;
	attempt: number;
	url: string;
}

export interface WorkflowStep {
	number: number;
	name: string;
	status: string;
	conclusion: string | undefined;
	startedAt: string | undefined;
	completedAt: string | undefined;
}

export interface WorkflowJob {
	id: number;
	name: string;
	status: string;
	conclusion: string | undefined;
	steps: WorkflowStep[];
}

interface GitHubWorkflowRun {
	id: number;
	name: string | null;
	display_title: string;
	head_branch: string | null;
	event: string;
	status: string | null;
	conclusion: string | null;
	head_sha: string;
	created_at: string;
	updated_at: string;
	run_attempt?: number;
	html_url: string;
}

interface GitHubWorkflowJob {
	id: number;
	name: string;
	status: string;
	conclusion: string | null;
	steps?: { number: number; name: string; status: string; conclusion: string | null; started_at?: string | null;
		completed_at?: string | null }[];
}

function workflowRunFromGitHubRun( run: GitHubWorkflowRun ): WorkflowRun {
	return {
		id: run.id,
		workflowName: run.name ?? "(unnamed workflow)",
		title: run.display_title,
		branch: run.head_branch ?? "",
		event: run.event,
		status: run.status ?? "unknown",
		conclusion: run.conclusion ?? undefined,
		commit: run.head_sha,
		createdAt: run.created_at,
		updatedAt: run.updated_at,
		attempt: run.run_attempt ?? 1,
		url: run.html_url
	};
}

/** [Claude] A workflow run that `dispatchWorkflow` started: its id and its page on GitHub. */
export interface StartedRun {
	id: number;
	url: string;
}

/** [Claude] The name and email address of a person or app, as a commit names its author. */
export type Signature = { name: string; email: string };

/** [Claude] The message and the author of a commit to make. */
export type CommitDescription = { message: string; author: Signature };

/**
 * [Claude] Reads and writes the files of one GitHub repository on one branch, through the GitHub REST API.
 * Every write is one commit, authored by the author that the caller gives; GitHub makes the author the committer too.
 */
export class GitHubRepository {
	readonly #token: string;
	readonly #owner: string;
	readonly #name: string;
	readonly #branch: string;
	readonly #fetcher: Fetcher;

	/**
	 * [Claude] Opens the repository that the caller names as `owner/name`, on its default branch.
	 * GitHub answers 404 both for a repository that does not exist and for one that the token cannot reach, so the
	 * failure names both causes.
	 */
	static async open( token: string, fullName: string, fetcher: Fetcher ): Promise<GitHubRepository> {
		const match = repositoryNamePattern.exec( fullName.trim() );
		if( match === null || match[2] === "." || match[2] === ".." )
			throw new ToolFailure( `"${fullName}" is not a repository name; give it as owner/name, e.g. "octocat/hello-world".` );
		const owner = match[1]!;
		const name = match[2]!;
		const response = await fetcher( `${apiOrigin}/repos/${owner}/${name}`, { method: "GET", headers: requestHeaders( token, "application/vnd.github+json" ) } );
		if( response.status === 404 )
			throw new ToolFailure( `There is no repository "${owner}/${name}", or this server has no access to it.` );
		if( !response.ok )
			throw new Error( `GitHub refused to read the repository "${owner}/${name}": HTTP ${response.status} ${( await response.text() ).slice( 0, 500 )}` );
		const body = await response.json() as { default_branch: string };
		return new GitHubRepository( token, owner, name, body.default_branch, fetcher );
	}

	constructor( token: string, owner: string, name: string, branch: string, fetcher: Fetcher ) {
		assert( token !== "" && owner !== "" && name !== "" && branch !== "" );
		this.#token = token;
		this.#owner = owner;
		this.#name = name;
		this.#branch = branch;
		this.#fetcher = fetcher;
	}

	async readFile( path: string ): Promise<FileVersion> {
		const file = await this.tryReadFile( path );
		if( file === undefined )
			throw new ToolFailure( `There is no file "${path}".` );
		return file;
	}

	/**
	 * [Claude] Returns the file, or `undefined` if nothing exists at that path.
	 */
	async tryReadFile( path: string ): Promise<FileVersion | undefined> {
		const response = await this.#request( "GET", `/contents/${encodedPath( path )}?ref=${encodeURIComponent( this.#branch )}` );
		if( response.status === 404 )
			return undefined;
		await this.#requireSuccess( response, `read "${path}"` );
		const body = await response.json() as { type?: string; content?: string; sha?: string; encoding?: string };
		if( Array.isArray( body ) )
			throw new ToolFailure( `"${path}" is a directory, not a file.` );
		if( body.type !== "file" || body.encoding !== "base64" || body.content === undefined || body.sha === undefined )
			throw new ToolFailure( `"${path}" is not a regular file that can be read as text.` );
		let text: string;
		try {
			text = textFromBase64( body.content );
		} catch {
			throw new ToolFailure( `"${path}" is not a UTF-8 text file.` );
		}
		return { path, text, version: body.sha };
	}

	async listDirectory( path: string ): Promise<DirectoryEntry[]> {
		const suffix = path === "" ? "" : `/${encodedPath( path )}`;
		const response = await this.#request( "GET", `/contents${suffix}?ref=${encodeURIComponent( this.#branch )}` );
		if( response.status === 404 )
			throw new ToolFailure( `There is no directory "${path}".` );
		await this.#requireSuccess( response, `list "${path}"` );
		const body = await response.json() as unknown;
		if( !Array.isArray( body ) )
			throw new ToolFailure( `"${path}" is a file, not a directory.` );
		const entries = body as { path: string; type: string }[];
		return entries.map( entry => ( { path: entry.path, kind: entry.type === "dir" ? "directory" : "file" } ) );
	}

	/**
	 * [Claude] Returns every file and folder under the folder, at any depth, binary files included, in order of path, in
	 * one request.
	 * The tree-ish `branch:folder` names the tree of the folder, so GitHub lists only that folder instead of the whole
	 * repository, and the paths it returns are relative to the folder.
	 */
	async listTree( path: string ): Promise<DirectoryEntry[]> {
		const treeish = path === "" ? this.#branch : `${this.#branch}:${path}`;
		const response = await this.#request( "GET", `/git/trees/${encodeURIComponent( treeish )}?recursive=1` );
		if( response.status === 404 )
			throw new ToolFailure( `There is no directory "${path}".` );
		if( response.status === 422 )
			throw new ToolFailure( `"${path}" is a file, not a directory.` );
		await this.#requireSuccess( response, `list "${path}"` );
		const body = await response.json() as { truncated: boolean; tree: { path: string; type: string }[] };
		if( body.truncated )
			throw new ToolFailure( `"${path === "" ? `${this.#owner}/${this.#name}` : path}" holds more files than GitHub lists ` +
				"in one tree; list its folders one at a time." );
		const prefix = path === "" ? "" : `${path}/`;
		return body.tree
			.map( entry => ( { path: prefix + entry.path, kind: entry.type === "tree" ? "directory" as const : "file" as const } ) )
			.sort( ( a, b ) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0 );
	}

	/**
	 * [Claude] Returns the latest commit of the branch with every path in its tree, in two requests.
	 */
	async snapshot(): Promise<Snapshot> {
		const response = await this.#request( "GET", `/git/ref/heads/${encodeURIComponent( this.#branch )}` );
		// [Claude] Report a repository without commits as such: GitHub answers 409 for the branch of one.
		if( response.status === 409 )
			throw new EmptyRepositoryFailure( `${this.#owner}/${this.#name}` );
		await this.#requireSuccess( response, "read the branch" );
		const reference = await response.json() as { object: { sha: string } };
		const commit = reference.object.sha;
		const tree = await this.#json<{ sha: string; truncated: boolean; tree: { path: string; mode: string; type: string; sha: string; size?: number }[] }>(
			"GET", `/git/trees/${commit}?recursive=1`, undefined, "list the files" );
		if( tree.truncated )
			throw new ToolFailure( `The repository "${this.#owner}/${this.#name}" has more files than GitHub lists in one tree.` );
		const files: TreeFile[] = [];
		const otherPaths: string[] = [];
		for( const entry of tree.tree ) {
			if( entry.type === "blob" )
				files.push( { path: entry.path, mode: entry.mode, sha: entry.sha, size: entry.size ?? 0 } );
			else if( entry.type !== "tree" )
				otherPaths.push( entry.path );
		}
		return { commit, tree: tree.sha, files, otherPaths };
	}

	/**
	 * [Claude] Returns the text of each of the files, keyed by path, leaving out binary files; it asks GraphQL for the
	 * blobs in batches, because the REST API would need one request per file, and a Worker on the Workers Free plan may
	 * make at most 50 requests per invocation.
	 */
	async readTexts( files: TreeFile[] ): Promise<Map<string, string>> {
		requireReadableSize( files );
		const texts = await this.readBlobTexts( files.map( file => file.sha ) );
		const result = new Map<string, string>();
		for( const file of files ) {
			const text = texts.get( file.sha );
			if( text !== undefined )
				result.set( file.path, text );
		}
		return result;
	}

	/**
	 * [Claude] Returns the text of each of the blobs, keyed by blob SHA, leaving out binary blobs.
	 */
	async readBlobTexts( blobShas: readonly string[] ): Promise<Map<string, string>> {
		const shas = [ ...new Set( blobShas ) ];
		const batches: string[][] = [];
		for( let i = 0; i < shas.length; i += blobsPerQuery )
			batches.push( shas.slice( i, i + blobsPerQuery ) );
		const texts = new Map<string, string>();
		await Promise.all( batches.map( async batch => {
			const fields = batch.map( ( sha, i ) => `b${i}: object(oid: "${sha}") { ... on Blob { text isBinary isTruncated } }` );
			const query = `query { repository(owner: "${this.#owner}", name: "${this.#name}") { ${fields.join( " " )} } }`;
			const body = await this.#json<{ data?: { repository: Record<string, { text: string | null; isBinary: boolean; isTruncated: boolean } | null> }; errors?: unknown[] }>(
				"POST", "/graphql", { query }, "read the files" );
			if( body.errors !== undefined || body.data === undefined )
				throw new Error( `GitHub refused to read the files: ${JSON.stringify( body.errors ).slice( 0, 500 )}` );
			for( let i = 0; i < batch.length; i++ ) {
				const blob = body.data.repository[`b${i}`];
				if( blob === null || blob === undefined )
					throw new Error( `GitHub did not return the blob ${batch[i]}.` );
				if( blob.isBinary || blob.text === null )
					continue;
				texts.set( batch[i]!, blob.isTruncated ? await this.#readBlob( batch[i]! ) : blob.text );
			}
		} ) );
		return texts;
	}

	async #readBlob( sha: string ): Promise<string> {
		const blob = await this.#json<{ content: string }>( "GET", `/git/blobs/${sha}`, undefined, "read a large file" );
		return textFromBase64( blob.content );
	}

	/**
	 * [Claude] Makes one commit on top of `parentCommit` with all the changes, through the Git Data API, because the
	 * Contents API changes only one file per commit.
	 * The branch is updated without force, so a commit that landed in between makes this fail instead of losing it.
	 */
	async commitChanges( parentCommit: string, baseTree: string, changes: TreeChange[], commit: CommitDescription ): Promise<void> {
		assert( changes.length > 0 );
		const tree = await this.#json<{ sha: string }>( "POST", "/git/trees", {
			base_tree: baseTree,
			tree: changes.map( change => ( { ...change, type: "blob" } ) )
		}, "build the new tree" );
		const created = await this.#json<{ sha: string }>( "POST", "/git/commits",
			{ message: commit.message, author: commit.author, tree: tree.sha, parents: [ parentCommit ] }, "create the commit" );
		const response = await this.#request( "PATCH", `/git/refs/heads/${encodeURIComponent( this.#branch )}`, { sha: created.sha, force: false } );
		if( response.status === 422 )
			throw new BranchMovedFailure();
		await this.#requireSuccess( response, "update the branch" );
	}

	/**
	 * [Claude] Makes the first commit of a repository that has no commits, with all the changes, which may only create
	 * files.
	 * The Git Data API answers 409 for a repository without commits, so the first file is committed through the Contents
	 * API, which also creates the branch.
	 * When there are more files, a root commit with all of them then replaces that commit on the branch, so that the
	 * history starts with one commit that holds them all; the branch is forced, because the root commit does not descend
	 * from the commit that it replaces.
	 * A commit of the Contents API with a parent means that the repository got a commit from elsewhere in between, which
	 * forcing would lose, so the remaining files are then committed on top of it instead.
	 */
	async commitFirst( changes: TreeChange[], commit: CommitDescription ): Promise<void> {
		const files = changes.map( change => {
			assert( "content" in change );
			return change;
		} );
		const first = files[0];
		assert( first !== undefined );
		const response = await this.#request( "PUT", `/contents/${encodedPath( first.path )}`,
			{ message: commit.message, author: commit.author, committer: commit.author, content: base64FromText( first.content ) } );
		// [Claude] Report a file that exists at the path as a moved branch: GitHub answers 422 for it, because the
		// request gives no version of the file to replace, and 409 for a conflict with a commit made in between.
		if( response.status === 422 || response.status === 409 )
			throw new BranchMovedFailure();
		await this.#requireSuccess( response, `create "${first.path}"` );
		const created = await response.json() as { commit: { sha: string; tree: { sha: string }; parents: unknown[] } };
		const rest = files.slice( 1 );
		if( rest.length === 0 )
			return;
		if( created.commit.parents.length > 0 ) {
			await this.commitChanges( created.commit.sha, created.commit.tree.sha, rest, commit );
			return;
		}
		const tree = await this.#json<{ sha: string }>( "POST", "/git/trees",
			{ tree: files.map( change => ( { ...change, type: "blob" } ) ) }, "build the new tree" );
		const root = await this.#json<{ sha: string }>( "POST", "/git/commits",
			{ message: commit.message, author: commit.author, tree: tree.sha, parents: [] }, "create the commit" );
		await this.#json( "PATCH", `/git/refs/heads/${encodeURIComponent( this.#branch )}`, { sha: root.sha, force: true },
			"update the branch" );
	}

	/**
	 * [Claude] Returns the latest GitHub Actions runs of the repository, newest first, skipping the
	 * `( page - 1 ) * count` newer ones; `count` is at most 100 or a multiple of 100.
	 */
	async listWorkflowRuns( count: number, page: number ): Promise<WorkflowRun[]> {
		assert( Number.isInteger( count ) && count >= 1 && ( count <= 100 || count % 100 === 0 ) );
		assert( Number.isInteger( page ) && page >= 1 );
		// [Claude] Read the runs in pages of at most 100, because GitHub returns no more than 100 runs per request.
		// The first page also gives the total number of runs, so no request is made for pages past the last run.
		const pageSize = Math.min( count, 100 );
		const pagesPerCall = count / pageSize;
		const firstPage = ( page - 1 ) * pagesPerCall + 1;
		const readPage = ( number: number ) => this.#json<{ total_count: number; workflow_runs: GitHubWorkflowRun[] }>( "GET",
			`/actions/runs?per_page=${pageSize}&page=${number}`, undefined, "list the workflow runs" );
		const first = await readPage( firstPage );
		const lastPage = Math.min( firstPage + pagesPerCall - 1, Math.ceil( first.total_count / pageSize ) );
		const rest = await Promise.all( Array.from( { length: Math.max( 0, lastPage - firstPage ) }, ( _, i ) => readPage( firstPage + 1 + i ) ) );
		return [ first, ...rest ].flatMap( body => body.workflow_runs.map( workflowRunFromGitHubRun ) );
	}

	async readWorkflowRun( id: number ): Promise<WorkflowRun> {
		const response = await this.#request( "GET", `/actions/runs/${id}` );
		if( response.status === 404 )
			throw new ToolFailure( `The repository "${this.#owner}/${this.#name}" has no workflow run ${id}.` );
		await this.#requireSuccess( response, `read the workflow run ${id}` );
		return workflowRunFromGitHubRun( await response.json() as GitHubWorkflowRun );
	}

	/**
	 * [Claude] Returns whether the repository has a workflow with the file name, under `.github/workflows`.
	 */
	async hasWorkflow( fileName: string ): Promise<boolean> {
		const response = await this.#request( "GET", `/actions/workflows/${encodeURIComponent( fileName )}` );
		if( response.status === 404 )
			return false;
		await this.#requireSuccess( response, `look for the workflow "${fileName}"` );
		return true;
	}

	/**
	 * [Claude] Starts the workflow on the branch with the inputs, and returns the run that it started.
	 * GitHub answers 403 when the token lacks the Actions (read and write) permission, so the failure names that
	 * permission.
	 */
	async dispatchWorkflow( fileName: string, inputs: Record<string, string> ): Promise<StartedRun> {
		const response = await this.#request( "POST", `/actions/workflows/${encodeURIComponent( fileName )}/dispatches`,
			{ ref: this.#branch, inputs, return_run_details: true } );
		if( response.status === 403 )
			throw new ToolFailure( `GitHub refused to start the workflow "${fileName}": the token of this server lacks the ` +
				"Actions (read and write) permission." );
		await this.#requireSuccess( response, `start the workflow "${fileName}"` );
		const body = await response.json() as { workflow_run_id: number; html_url: string };
		return { id: body.workflow_run_id, url: body.html_url };
	}

	/**
	 * [Claude] Returns the jobs of the latest attempt of the run, with their steps.
	 */
	async listRunJobs( runId: number ): Promise<WorkflowJob[]> {
		const body = await this.#json<{ jobs: GitHubWorkflowJob[] }>( "GET", `/actions/runs/${runId}/jobs?per_page=100`, undefined,
			`list the jobs of the workflow run ${runId}` );
		return body.jobs.map( job => ( {
			id: job.id,
			name: job.name,
			status: job.status,
			conclusion: job.conclusion ?? undefined,
			steps: ( job.steps ?? [] ).map( step => ( {
				number: step.number,
				name: step.name,
				status: step.status,
				conclusion: step.conclusion ?? undefined,
				startedAt: step.started_at ?? undefined,
				completedAt: step.completed_at ?? undefined
			} ) )
		} ) );
	}

	/**
	 * [Claude] Returns the whole log of the job as plain text.
	 * PEARL: GitHub answers with a redirect to a storage server that rejects the Authorization header of GitHub, so
	 * the redirect is followed by hand, without that header.
	 */
	async readJobLog( jobId: number ): Promise<string> {
		const response = await this.#request( "GET", `/actions/jobs/${jobId}/logs`, undefined, "application/vnd.github+json", "manual" );
		if( response.status === 404 || response.status === 410 )
			throw new ToolFailure( `The log of the job ${jobId} is no longer kept by GitHub.` );
		if( response.status >= 300 && response.status < 400 ) {
			const location = response.headers.get( "Location" );
			if( location === null )
				throw new Error( `GitHub redirected the log of the job ${jobId} to nowhere.` );
			const log = await this.#fetcher( location, { method: "GET" } );
			if( !log.ok )
				throw new Error( `The storage server of GitHub refused the log of the job ${jobId}: HTTP ${log.status}` );
			return await log.text();
		}
		await this.#requireSuccess( response, `read the log of the job ${jobId}` );
		return await response.text();
	}

	/**
	 * [Claude] Returns the latest commits of the branch, newest first, that touched `path` (a file or a folder; empty
	 * for the whole repository), skipping the `( page - 1 ) * count` newer ones.
	 * GitHub follows a file only under its current path, so the history of a file stops where the file was moved.
	 */
	async listCommits( path: string, count: number, page: number ): Promise<Commit[]> {
		assert( Number.isInteger( count ) && count >= 1 && count <= maximumCommitCount );
		assert( Number.isInteger( page ) && page >= 1 );
		const pathQuery = path === "" ? "" : `&path=${encodeURIComponent( path )}`;
		const query = `?sha=${encodeURIComponent( this.#branch )}${pathQuery}&per_page=${count}&page=${page}`;
		const entries = await this.#json<{ sha: string }[]>( "GET", `/commits${query}`, undefined, "list the commits" );
		return await Promise.all( entries.map( entry => this.readCommit( entry.sha ) ) );
	}

	/**
	 * [Claude] Returns the commit with its files and their diffs; `id` may be the full SHA or a unique prefix of it.
	 */
	async readCommit( id: string ): Promise<Commit> {
		if( !commitIdPattern.test( id ) )
			throw new ToolFailure( `"${id}" is not a commit id. Use an id that list_commits returned.` );
		const response = await this.#request( "GET", `/commits/${id}` );
		if( response.status === 404 || response.status === 422 )
			throw new ToolFailure( `No single commit has the id "${id}".` );
		await this.#requireSuccess( response, `read the commit "${id}"` );
		const body = await response.json() as GitHubCommit;
		return commitFromGitHubCommit( body );
	}

	async #json<T>( method: string, relativePath: string, body: unknown, action: string ): Promise<T> {
		const response = await this.#request( method, relativePath, body );
		await this.#requireSuccess( response, action );
		return await response.json() as T;
	}

	async #request( method: string, relativePath: string, body?: unknown, accept = "application/vnd.github+json",
		redirect: "follow" | "manual" = "follow" ): Promise<Response> {
		const url = relativePath === "/graphql"
			? `${apiOrigin}${relativePath}`
			: `${apiOrigin}/repos/${this.#owner}/${this.#name}${relativePath}`;
		const init: RequestInit = { method, headers: requestHeaders( this.#token, accept ), redirect };
		if( body !== undefined )
			init.body = JSON.stringify( body );
		const started = Date.now();
		let response: Response;
		try {
			response = await this.#fetcher( url, init );
		} catch( error ) {
			logFailedRequest( method, url, body, init.body, started, undefined, error );
			throw error;
		}
		if( !response.ok && !( redirect === "manual" && response.status >= 300 && response.status < 400 ) )
			logFailedRequest( method, url, body, init.body, started, response, undefined );
		return response;
	}

	async #requireSuccess( response: Response, action: string ): Promise<void> {
		if( response.ok )
			return;
		const detail = await response.text();
		const requestId = response.headers.get( "X-GitHub-Request-Id" );
		const requestIdText = requestId === null ? "no GitHub request ID" : `GitHub request ID ${requestId}`;
		throw new Error( `GitHub refused to ${action}: HTTP ${response.status} (${requestIdText}) ${detail.slice( 0, 500 )}` );
	}
}
