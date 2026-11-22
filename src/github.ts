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

export interface SearchHit {
	path: string;
	fragments: string[];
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

function base64FromText( text: string ): string {
	const bytes = new TextEncoder().encode( text );
	let binary = "";
	for( const byte of bytes )
		binary += String.fromCharCode( byte );
	return btoa( binary );
}

function textFromBase64( base64: string ): string {
	const binary = atob( base64.replace( /\s/g, "" ) );
	const bytes = Uint8Array.from( binary, character => character.charCodeAt( 0 ) );
	return new TextDecoder( "utf-8", { fatal: true, ignoreBOM: false } ).decode( bytes );
}

function requestHeaders( token: string, accept: string ): Record<string, string> {
	return {
		"Authorization": `Bearer ${token}`,
		"Accept": accept,
		"User-Agent": "github-mcp",
		"X-GitHub-Api-Version": "2022-11-28"
	};
}

function encodedPath( path: string ): string {
	return path.split( "/" ).map( encodeURIComponent ).join( "/" );
}

/**
 * [Claude] Reads and writes the files of one GitHub repository on one branch, through the GitHub REST API.
 * Every write is one commit, authored by the owner of the token.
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
			throw new ToolFailure( `"${fullName}" is not a repository name; give it as owner/name, e.g. "owner/repository".` );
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
	 * [Claude] Writes the file; `version` is the version the change started from, or `undefined` to create a file that
	 * must not exist yet.
	 */
	async writeFile( path: string, text: string, version: string | undefined, message: string ): Promise<string> {
		const body: Record<string, string> = { message, content: base64FromText( text ), branch: this.#branch };
		if( version !== undefined )
			body["sha"] = version;
		const response = await this.#request( "PUT", `/contents/${encodedPath( path )}`, body );
		if( version === undefined && response.status === 422 )
			throw new ToolFailure( `"${path}" already exists.` );
		if( response.status === 409 || ( version !== undefined && response.status === 422 ) )
			throw new ToolFailure( `"${path}" changed since it was read. Read it again and redo the change.` );
		await this.#requireSuccess( response, `write "${path}"` );
		const result = await response.json() as { content: { sha: string } };
		return result.content.sha;
	}

	async deleteFile( path: string, version: string, message: string ): Promise<void> {
		const response = await this.#request( "DELETE", `/contents/${encodedPath( path )}`, { message, sha: version, branch: this.#branch } );
		if( response.status === 404 )
			throw new ToolFailure( `There is no file "${path}".` );
		if( response.status === 409 || response.status === 422 )
			throw new ToolFailure( `"${path}" changed since it was read. Read it again and redo the change.` );
		await this.#requireSuccess( response, `delete "${path}"` );
	}

	/**
	 * [Claude] Moves a file in one commit, through the Git Data API, because the Contents API can only create and delete.
	 * The branch is updated without force, so a commit that landed in between makes the move fail instead of losing it.
	 */
	async moveFile( fromPath: string, toPath: string, version: string, message: string ): Promise<void> {
		const reference = await this.#json<{ object: { sha: string } }>( "GET", `/git/ref/heads/${encodeURIComponent( this.#branch )}`, undefined, "read the branch" );
		const parentCommitSha = reference.object.sha;
		const parentCommit = await this.#json<{ tree: { sha: string } }>( "GET", `/git/commits/${parentCommitSha}`, undefined, "read the latest commit" );
		const tree = await this.#json<{ sha: string }>( "POST", "/git/trees", {
			base_tree: parentCommit.tree.sha,
			tree: [
				{ path: toPath, mode: "100644", type: "blob", sha: version },
				{ path: fromPath, mode: "100644", type: "blob", sha: null }
			]
		}, "build the new tree" );
		const commit = await this.#json<{ sha: string }>( "POST", "/git/commits", { message, tree: tree.sha, parents: [ parentCommitSha ] }, "create the commit" );
		const response = await this.#request( "PATCH", `/git/refs/heads/${encodeURIComponent( this.#branch )}`, { sha: commit.sha, force: false } );
		if( response.status === 422 )
			throw new ToolFailure( "The repository changed while the file was being moved. Try the move again." );
		await this.#requireSuccess( response, "update the branch" );
	}

	/**
	 * [Claude] Searches with GitHub code search, which indexes a commit only some time after it lands, so a file changed
	 * in the last few minutes may be missing from the results or show its old text.
	 */
	async search( phrase: string ): Promise<SearchHit[]> {
		const query = `"${phrase.replaceAll( "\"", "" )}" repo:${this.#owner}/${this.#name}`;
		const response = await this.#request( "GET", `/search/code?per_page=30&q=${encodeURIComponent( query )}`, undefined, "application/vnd.github.text-match+json" );
		await this.#requireSuccess( response, "search" );
		const body = await response.json() as { items: { path: string; text_matches?: { fragment: string }[] }[] };
		return body.items.map( item => ( { path: item.path, fragments: ( item.text_matches ?? [] ).map( match => match.fragment ) } ) );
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

	async #request( method: string, relativePath: string, body?: unknown, accept = "application/vnd.github+json" ): Promise<Response> {
		const url = relativePath.startsWith( "/search/" )
			? `${apiOrigin}${relativePath}`
			: `${apiOrigin}/repos/${this.#owner}/${this.#name}${relativePath}`;
		const init: RequestInit = { method, headers: requestHeaders( this.#token, accept ) };
		if( body !== undefined )
			init.body = JSON.stringify( body );
		return await this.#fetcher( url, init );
	}

	async #requireSuccess( response: Response, action: string ): Promise<void> {
		if( response.ok )
			return;
		const detail = await response.text();
		throw new Error( `GitHub refused to ${action}: HTTP ${response.status} ${detail.slice( 0, 500 )}` );
	}
}
