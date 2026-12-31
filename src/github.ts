import { assert, GitHubRefusal, ToolFailure } from "./failure.ts";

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
	/** [Claude] The files of one page of the files of the commit, or none when the commit was listed without them. */
	files: CommitFile[];
	/** [Claude] Whether GitHub has more files of the commit on later pages. */
	hasMoreFiles: boolean;
}

/** [Claude] Represents one page of a list that GitHub pages, and whether GitHub has a page after it. */
export interface Page<T> {
	items: T[];
	hasNextPage: boolean;
}

function jobFromGitHubJob( job: GitHubWorkflowJob ): WorkflowJob {
	return {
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
	};
}

function hasNextPage( response: Response ): boolean {
	return /rel="next"/.test( response.headers.get( "Link" ) ?? "" );
}

/** [Claude] GitHub lists at most 100 commits per page. */
export const maximumCommitCount = 100;

/**
 * [Claude] The files of each commit cost one request to GitHub, and a Worker on the Workers Free plan may make at most
 * 50 requests per invocation (https://developers.cloudflare.com/workers/platform/limits/), so `show_commit_files`
 * takes at most this many commits.
 */
export const maximumFilesCommitCount = 30;

export type Fetcher = ( input: string, init?: RequestInit ) => Promise<Response>;

const apiOrigin = "https://api.github.com";

/**
 * [Claude] Each page of the jobs of a run is one request to GitHub, and a Worker on the Workers Free plan may make at
 * most 50 requests per invocation, so `listRunJobs` reads at most this many pages of 100.
 */
const maximumJobPages = 8;
const commitIdPattern = /^[0-9a-f]{4,40}$/i;
const repositoryNamePattern = /^([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)$/;

interface GitHubCommit {
	sha: string;
	commit: { author: { name: string; date: string }; message: string };
	files?: { filename: string; previous_filename?: string; status: string; patch?: string }[];
}

function commitFromGitHubCommit( body: GitHubCommit, hasMoreFiles: boolean ): Commit {
	const files = ( body.files ?? [] ).map( file => ( {
		path: file.filename,
		previousPath: file.previous_filename,
		status: file.status,
		patch: file.patch
	} ) );
	return { id: body.sha, date: body.commit.author.date, authorName: body.commit.author.name, message: body.commit.message, files,
		hasMoreFiles };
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

/**
 * [Claude] Returns the status, the request ID and the body of a response that GitHub sent for a failed request, the body
 * word for word.
 */
async function gitHubErrorText( response: Response ): Promise<string> {
	const requestId = response.headers.get( "X-GitHub-Request-Id" );
	return `HTTP ${response.status}${requestId === null ? "" : `, GitHub request ID ${requestId}`}: ${await response.text()}`;
}

/**
 * [Claude] Returns a plain sentence that says why GitHub refused to start a workflow, from the status and the error text
 * of its answer.
 * GitHub answers 422 for several causes, which only its error text tells apart.
 */
function workflowRefusalCause( status: number, text: string, fileName: string, fullName: string ): string {
	const lowerText = text.toLowerCase();
	switch( status ) {
		case 404:
			return `The repository "${fullName}" has no workflow "${fileName}" in .github/workflows, or the token of this ` +
				"server cannot see it.";
		case 403:
			return "GitHub did not allow it; most likely, the token of this server lacks the Actions (read and write) " +
				`permission on "${fullName}".`;
		case 422:
			if( lowerText.includes( "workflow_dispatch" ) && lowerText.includes( "trigger" ) )
				return `The workflow "${fileName}" cannot be started on request, because it has no workflow_dispatch trigger.`;
			if( lowerText.includes( "disabled" ) )
				return `The workflow "${fileName}" is disabled.`;
			if( lowerText.includes( "input" ) )
				return `The inputs do not match the ones that the workflow "${fileName}" declares.`;
			return "GitHub found the request invalid.";
		default:
			return `GitHub could not start the workflow (HTTP ${status}).`;
	}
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
 * requests per invocation, so `listRepositories` stops after this many pages of 100.
 */
const maximumRepositoryPages = 20;

/** [Claude] GitHub lists at most 100 repositories per page. */
export const maximumRepositoryCount = 100;

export type RepositoryVisibility = "all" | "public" | "private";
export type RepositorySort = "name" | "pushed";

async function readRepositoryPage( token: string, query: string, fetcher: Fetcher ): Promise<Page<RepositorySummary>> {
	const url = `${apiOrigin}/user/repos?affiliation=owner&${query}`;
	const response = await fetcher( url, { method: "GET", headers: requestHeaders( token, "application/vnd.github+json" ) } );
	if( !response.ok )
		throw new Error( `GitHub refused to list the repositories: HTTP ${response.status} ${( await response.text() ).slice( 0, 500 )}` );
	const body = await response.json() as { full_name: string; private: boolean; description: string | null;
		default_branch: string; pushed_at: string | null; archived: boolean; fork: boolean }[];
	const items = body.map( entry => ( {
		fullName: entry.full_name,
		isPrivate: entry.private,
		description: entry.description ?? undefined,
		defaultBranch: entry.default_branch,
		pushedAt: entry.pushed_at ?? undefined,
		isArchived: entry.archived,
		isFork: entry.fork
	} ) );
	return { items, hasNextPage: hasNextPage( response ) };
}

/**
 * [Claude] Returns every repository that the account of the token owns and the token reaches, for the work of the
 * server itself, such as searching many repositories.
 */
export async function listRepositories( token: string, fetcher: Fetcher ): Promise<RepositorySummary[]> {
	const repositories: RepositorySummary[] = [];
	for( let page = 1; page <= maximumRepositoryPages; page++ ) {
		const { items } = await readRepositoryPage( token, `per_page=100&page=${page}`, fetcher );
		repositories.push( ...items );
		if( items.length < 100 )
			return repositories;
	}
	throw new ToolFailure( `There are more than ${maximumRepositoryPages * 100} repositories, more than this server lists.` );
}

/**
 * [Claude] Returns one page of the repositories that the account of the token owns and the token reaches, as GitHub
 * pages them: in alphabetical order or with the latest push first.
 */
export async function listRepositoryPage( token: string, visibility: RepositoryVisibility, sort: RepositorySort, page: number,
	fetcher: Fetcher ): Promise<Page<RepositorySummary>> {
	assert( Number.isInteger( page ) && page >= 1 );
	const order = sort === "name" ? "sort=full_name&direction=asc" : "sort=pushed&direction=desc";
	return await readRepositoryPage( token, `visibility=${visibility}&${order}&per_page=${maximumRepositoryCount}&page=${page}`,
		fetcher );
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
			throw new GitHubRefusal( `There is no repository "${owner}/${name}", or this server has no access to it.`,
				await gitHubErrorText( response ) );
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

	get fullName(): string {
		return `${this.#owner}/${this.#name}`;
	}

	get branch(): string {
		return this.#branch;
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
	 * [Claude] Returns one page of the GitHub Actions runs of the repository, newest first, as GitHub pages them,
	 * `count` runs per page; `count` is at most 100, the most that GitHub returns per page.
	 */
	async listWorkflowRuns( count: number, page: number ): Promise<Page<WorkflowRun>> {
		assert( Number.isInteger( count ) && count >= 1 && count <= 100 );
		assert( Number.isInteger( page ) && page >= 1 );
		const response = await this.#request( "GET", `/actions/runs?per_page=${count}&page=${page}` );
		await this.#requireSuccess( response, "list the workflow runs" );
		const body = await response.json() as { workflow_runs: GitHubWorkflowRun[] };
		return { items: body.workflow_runs.map( workflowRunFromGitHubRun ), hasNextPage: hasNextPage( response ) };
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
	 * [Claude] Starts the workflow on the branch with the inputs, and returns the run that it started; when GitHub
	 * refuses, the failure is a `GitHubRefusal` that says why.
	 */
	async dispatchWorkflow( fileName: string, inputs: Record<string, string> ): Promise<StartedRun> {
		const response = await this.#request( "POST", `/actions/workflows/${encodeURIComponent( fileName )}/dispatches`,
			{ ref: this.#branch, inputs, return_run_details: true } );
		if( !response.ok ) {
			const text = await gitHubErrorText( response );
			throw new GitHubRefusal( workflowRefusalCause( response.status, text, fileName, this.fullName ), text );
		}
		const body = await response.json() as { workflow_run_id: number; html_url: string };
		return { id: body.workflow_run_id, url: body.html_url };
	}

	/**
	 * [Claude] Returns one page of the jobs of the latest attempt of the run, with their steps, as GitHub pages them,
	 * 100 jobs per page.
	 */
	async listRunJobPage( runId: number, page: number ): Promise<Page<WorkflowJob>> {
		assert( Number.isInteger( page ) && page >= 1 );
		const response = await this.#request( "GET", `/actions/runs/${runId}/jobs?per_page=100${page === 1 ? "" : `&page=${page}`}` );
		await this.#requireSuccess( response, `list the jobs of the workflow run ${runId}` );
		const body = await response.json() as { jobs: GitHubWorkflowJob[] };
		return { items: body.jobs.map( jobFromGitHubJob ), hasNextPage: hasNextPage( response ) };
	}

	/**
	 * [Claude] Returns every job of the latest attempt of the run, with their steps, for the work of the server itself,
	 * such as reporting on a run of the move workflow.
	 */
	async listRunJobs( runId: number ): Promise<WorkflowJob[]> {
		const jobs: WorkflowJob[] = [];
		for( let page = 1; page <= maximumJobPages; page++ ) {
			const listed = await this.listRunJobPage( runId, page );
			jobs.push( ...listed.items );
			if( !listed.hasNextPage )
				return jobs;
		}
		throw new ToolFailure( `The workflow run ${runId} has more than ${maximumJobPages * 100} jobs, more than this server reads.` );
	}

	/**
	 * [Claude] Returns the job with its steps.
	 */
	async readWorkflowJob( jobId: number ): Promise<WorkflowJob> {
		const response = await this.#request( "GET", `/actions/jobs/${jobId}` );
		if( response.status === 404 )
			throw new ToolFailure( `The repository "${this.#owner}/${this.#name}" has no workflow job ${jobId}.` );
		await this.#requireSuccess( response, `read the workflow job ${jobId}` );
		return jobFromGitHubJob( await response.json() as GitHubWorkflowJob );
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
	 * [Claude] Returns one page of the commits of the branch, newest first, that touched `path` (a file or a folder;
	 * empty for the whole repository), as GitHub pages them, `count` commits per page, without their files.
	 * GitHub follows a file only under its current path, so the history of a file stops where the file was moved.
	 */
	async listCommits( path: string, count: number, page: number ): Promise<Page<Commit>> {
		assert( Number.isInteger( count ) && count >= 1 && count <= maximumCommitCount );
		assert( Number.isInteger( page ) && page >= 1 );
		const pathQuery = path === "" ? "" : `&path=${encodeURIComponent( path )}`;
		const query = `?sha=${encodeURIComponent( this.#branch )}${pathQuery}&per_page=${count}&page=${page}`;
		const response = await this.#request( "GET", `/commits${query}` );
		await this.#requireSuccess( response, "list the commits" );
		const entries = await response.json() as GitHubCommit[];
		const items = entries.map( entry => commitFromGitHubCommit( { ...entry, files: [] }, false ) );
		return { items, hasNextPage: hasNextPage( response ) };
	}

	/**
	 * [Claude] Returns the commit with one page of its files and their diffs, as GitHub pages them, 300 files per page;
	 * `id` may be the full SHA or a unique prefix of it.
	 */
	async readCommit( id: string, page: number ): Promise<Commit> {
		assert( Number.isInteger( page ) && page >= 1 );
		if( !commitIdPattern.test( id ) )
			throw new ToolFailure( `"${id}" is not a commit id. Use an id that list_commits returned.` );
		const response = await this.#request( "GET", `/commits/${id}${page === 1 ? "" : `?page=${page}`}` );
		if( response.status === 404 || response.status === 422 )
			throw new ToolFailure( `No single commit has the id "${id}".` );
		await this.#requireSuccess( response, `read the commit "${id}"` );
		const body = await response.json() as GitHubCommit;
		return commitFromGitHubCommit( body, hasNextPage( response ) );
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
