import { describe, expect, test } from "vitest";
import { listing, maximumListingBytes, maximumReadBytes, maximumWriteBytes, readFiles, readFolder, writeFiles, type FileOperation } from "../src/files.ts";
import { GitHubRepository, type CommitDescription, type Fetcher } from "../src/github.ts";

function json( status: number, body: unknown ): Response {
	return new Response( JSON.stringify( body ), { status, headers: { "Content-Type": "application/json" } } );
}

interface FakeFile {
	path: string;
	sha: string;
	text: string;
	mode?: string;
}

/**
 * [Claude] Plays a GitHub repository whose branch is at the commit "c1" with the files, answering the requests that a
 * snapshot, a GraphQL read and a commit make; `headAfter` gives the files that a second snapshot sees, and
 * `branchMoved` makes the update of the branch fail as when a commit landed in between.
 */
function fakeGitHub( files: FakeFile[], options: { branchMoved?: boolean; headAfter?: FakeFile[] } = {} ) {
	const requests: { method: string; url: string; body: unknown }[] = [];
	let snapshots = 0;
	const fetcher: Fetcher = async ( url, init ) => {
		const method = init?.method ?? "GET";
		const body = typeof init?.body === "string" ? JSON.parse( init.body ) as unknown : undefined;
		requests.push( { method, url, body } );
		if( url.endsWith( "/git/ref/heads/master" ) )
			return json( 200, { object: { sha: "c1" } } );
		if( url.includes( "/git/trees/c1" ) ) {
			const seen = snapshots++ === 0 || options.headAfter === undefined ? files : options.headAfter;
			return json( 200, { sha: "t1", truncated: false, tree: seen.map( file => ( { path: file.path, mode: file.mode ?? "100644",
				type: "blob", sha: file.sha, size: new TextEncoder().encode( file.text ).length } ) ) } );
		}
		if( url.endsWith( "/graphql" ) ) {
			const query = ( body as { query: string } ).query;
			const repository: Record<string, unknown> = {};
			for( const match of query.matchAll( /(b\d+): object\(oid: "([^"]+)"\)/g ) ) {
				const file = files.find( candidate => candidate.sha === match[2] )!;
				repository[match[1]!] = { text: file.text, isBinary: false, isTruncated: false };
			}
			return json( 200, { data: { repository } } );
		}
		if( url.endsWith( "/git/trees" ) )
			return json( 201, { sha: "t2" } );
		if( url.endsWith( "/git/commits" ) )
			return json( 201, { sha: "c2" } );
		if( method === "PATCH" )
			return options.branchMoved === true ? json( 422, { message: "not a fast forward" } ) : json( 200, {} );
		throw new Error( `Unexpected request: ${method} ${url}` );
	};
	return { repository: new GitHubRepository( "token", "owner", "repository", "master", fetcher ), requests };
}

function commit( message: string ): CommitDescription {
	return { message, author: { name: "A", email: "a@x" } };
}

function committedTree( requests: { url: string; body: unknown }[] ): unknown[] | undefined {
	return ( requests.find( request => request.url.endsWith( "/git/trees" ) )?.body as { tree: unknown[] } | undefined )?.tree;
}

describe( "writeFiles", () => {
	const files: FakeFile[] = [
		{ path: "a.md", sha: "sa", text: "one\ntwo\n" },
		{ path: "b.md", sha: "sb", text: "bee\n" },
		{ path: "run.sh", sha: "sr", text: "echo\n", mode: "100755" }
	];

	test( "applies every kind of operation in one commit, keeping modes, and hands the new blobs to the cache", async () => {
		const { repository, requests } = fakeGitHub( files );
		const remembered: string[] = [];
		const operations: FileOperation[] = [
			{ operation: "create", path: "new/c.md", text: "sea\n" },
			{ operation: "replace", path: "a.md", oldText: "two", newText: "2", version: "sa" },
			{ operation: "insert", path: "a.md", afterText: undefined, text: "three", version: undefined },
			{ operation: "write", path: "run.sh", text: "echo hi\n", version: "sr" },
			{ operation: "delete", path: "b.md", version: undefined }
		];
		const report = await writeFiles( repository, operations, commit( "Many" ), async blobs => { remembered.push( ...blobs.map( blob => blob.text ) ); } );
		expect( report ).toBe( "Committed 4 files in one commit: created \"new/c.md\"; changed \"a.md\", \"run.sh\"; deleted \"b.md\"." );
		expect( committedTree( requests ) ).toEqual( expect.arrayContaining( [
			{ path: "new/c.md", mode: "100644", type: "blob", content: "sea\n" },
			{ path: "a.md", mode: "100644", type: "blob", content: "one\n2\nthree\n" },
			{ path: "run.sh", mode: "100755", type: "blob", content: "echo hi\n" },
			{ path: "b.md", mode: "100644", type: "blob", sha: null }
		] ) );
		expect( committedTree( requests ) ).toHaveLength( 4 );
		expect( requests.find( request => request.url.endsWith( "/git/commits" ) )?.body ).toEqual( { message: "Many", author: { name: "A", email: "a@x" }, tree: "t2", parents: [ "c1" ] } );
		expect( remembered.sort() ).toEqual( [ "echo hi\n", "one\n2\nthree\n", "sea\n" ] );
	} );

	test( "commits nothing and names every problem, including files that changed since they were read", async () => {
		const { repository, requests } = fakeGitHub( files );
		const operations: FileOperation[] = [
			{ operation: "create", path: "a.md", text: "x" },
			{ operation: "write", path: "b.md", text: "x", version: "old" },
			{ operation: "replace", path: "run.sh", oldText: "missing", newText: "x", version: undefined },
			{ operation: "delete", path: "nope.md", version: undefined },
			{ operation: "create", path: "a.md/inside.md", text: "x" }
		];
		const failure = writeFiles( repository, operations, commit( "Bad" ) );
		await expect( failure ).rejects.toThrow( /Nothing was committed/ );
		await expect( failure ).rejects.toThrow( /"a\.md" already exists/ );
		await expect( failure ).rejects.toThrow( /passage was not found in "run\.sh"/ );
		await expect( failure ).rejects.toThrow( /There is no file "nope\.md"/ );
		await expect( failure ).rejects.toThrow( /"a\.md" is a file, so it cannot hold/ );
		await expect( failure ).rejects.toThrow( /changed since they were read: "b\.md"/ );
		expect( requests.some( request => request.method === "POST" && !request.url.endsWith( "/graphql" ) ) ).toBe( false );
	} );

	test( "names the files that changed when the branch moved during the commit", async () => {
		const { repository } = fakeGitHub( files, { branchMoved: true, headAfter: [ { path: "a.md", sha: "sa2", text: "new" }, files[1]!, files[2]! ] } );
		await expect( writeFiles( repository, [ { operation: "write", path: "a.md", text: "x", version: "sa" } ], commit( "Race" ) ) )
			.rejects.toThrow( /These files changed while the commit was being made: "a\.md"\. Nothing was committed/ );
	} );

	test( "says to call again when the branch moved but none of its files changed", async () => {
		const { repository } = fakeGitHub( files, { branchMoved: true, headAfter: files } );
		await expect( writeFiles( repository, [ { operation: "delete", path: "b.md", version: undefined } ], commit( "Race" ) ) )
			.rejects.toThrow( /none of the files of this call changed/ );
	} );

	test( "refuses a call over the size limit, saying by how much, without asking GitHub", async () => {
		const { repository, requests } = fakeGitHub( files );
		await expect( writeFiles( repository, [ { operation: "create", path: "big.md", text: "x".repeat( maximumWriteBytes + 5 ) } ], commit( "Big" ) ) )
			.rejects.toThrow( `${maximumWriteBytes + 5} bytes, 5 more than the limit` );
		expect( requests ).toEqual( [] );
	} );

	test( "refuses operations that cancel each other out", async () => {
		const { repository } = fakeGitHub( files );
		await expect( writeFiles( repository, [ { operation: "create", path: "c.md", text: "x" },
			{ operation: "delete", path: "c.md", version: undefined } ], commit( "Nothing" ) ) ).rejects.toThrow( /nothing to commit/ );
	} );

	test( "makes the first commit of a repository without commits", async () => {
		const requests: { method: string; url: string }[] = [];
		const fetcher: Fetcher = async ( url, init ) => {
			const method = init?.method ?? "GET";
			requests.push( { method, url } );
			if( url.endsWith( "/git/ref/heads/master" ) )
				return json( 409, { message: "Git Repository is empty." } );
			if( method === "PUT" )
				return json( 201, { commit: { sha: "c1", tree: { sha: "t1" }, parents: [] } } );
			throw new Error( `Unexpected request: ${method} ${url}` );
		};
		const repository = new GitHubRepository( "token", "owner", "repository", "master", fetcher );
		const report = await writeFiles( repository, [ { operation: "create", path: "README.md", text: "# Hello\n" } ], commit( "Start" ) );
		expect( report ).toBe( "Committed 1 file in one commit: created \"README.md\"." );
		expect( requests.map( request => `${request.method} ${request.url}` ) ).toEqual( [
			"GET https://api.github.com/repos/owner/repository/git/ref/heads/master",
			"PUT https://api.github.com/repos/owner/repository/contents/README.md"
		] );
	} );

	test( "refuses to edit a file of a repository without commits", async () => {
		const fetcher: Fetcher = async () => json( 409, { message: "Git Repository is empty." } );
		const repository = new GitHubRepository( "token", "owner", "repository", "master", fetcher );
		await expect( writeFiles( repository, [ { operation: "replace", path: "a.md", oldText: "x", newText: "y", version: undefined } ],
			commit( "Edit" ) ) ).rejects.toThrow( /There is no file "a.md"/ );
	} );
} );

describe( "readFiles and readFolder", () => {
	const files: FakeFile[] = [
		{ path: "docs/a.md", sha: "sa", text: "alpha" },
		{ path: "docs/sub/b.md", sha: "sb", text: "beta" },
		{ path: "docs/pic.png", sha: "sp", text: "" },
		{ path: "other.md", sha: "so", text: "other" }
	];

	test( "reads the files of a list with their versions, in the order given", async () => {
		const { repository } = fakeGitHub( files );
		expect( await readFiles( repository, [ "other.md", "docs/a.md" ] ) )
			.toBe( "=== file: other.md\nversion: so\n\nother\n\n=== file: docs/a.md\nversion: sa\n\nalpha" );
	} );

	test( "reads nothing when a path is not a file", async () => {
		const { repository } = fakeGitHub( files );
		const failure = readFiles( repository, [ "docs/a.md", "docs", "nope.md" ] );
		await expect( failure ).rejects.toThrow( /"docs" is a folder/ );
		await expect( failure ).rejects.toThrow( /There is no file "nope\.md"/ );
	} );

	test( "reads every text file under a folder and names the others", async () => {
		const { repository } = fakeGitHub( files );
		expect( await readFolder( repository, "docs" ) ).toBe( "=== file: docs/a.md\nversion: sa\n\nalpha\n\n" +
			"=== file: docs/sub/b.md\nversion: sb\n\nbeta\n\n=== not read, not text files:\ndocs/pic.png" );
	} );

	test( "refuses to read more than one answer can carry, giving the size of each file", async () => {
		const { repository } = fakeGitHub( [ { path: "big/a.md", sha: "s1", text: "x".repeat( maximumReadBytes ) },
			{ path: "big/b.md", sha: "s2", text: "yy" } ] );
		const failure = readFolder( repository, "big" );
		await expect( failure ).rejects.toThrow( /2 more than the/ );
		await expect( failure ).rejects.toThrow( /big\/b\.md 2/ );
	} );

	test( "reports a folder that does not exist", async () => {
		const { repository } = fakeGitHub( files );
		await expect( readFolder( repository, "nope" ) ).rejects.toThrow( /There is no folder "nope"/ );
	} );
} );

describe( "listing", () => {
	test( "lists one entry per line, each folder with a trailing slash", () => {
		expect( listing( [ { path: "a", kind: "directory" }, { path: "a/b.ico", kind: "file" } ] ) ).toBe( "a/\na/b.ico" );
		expect( listing( [] ) ).toBe( "(empty)" );
	} );

	test( "shows only the first entries of a listing too long for one answer, with the totals", () => {
		const entries = Array.from( { length: 100_000 }, ( _, i ) => ( { path: `folder/file ${i}.md`, kind: "file" as const } ) );
		const text = listing( [ { path: "folder", kind: "directory" }, ...entries ] );
		expect( new TextEncoder().encode( text ).length ).toBeLessThanOrEqual( maximumListingBytes );
		expect( text ).toMatch( /^TRUNCATED: there are 100000 files and 1 folders, / );
		expect( text ).toContain( "\n\nfolder/\nfolder/file 0.md\n" );
	} );
} );
