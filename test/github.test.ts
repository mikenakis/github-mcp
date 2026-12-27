import { describe, expect, test } from "vitest";
import { ToolFailure } from "../src/failure.ts";
import { createRepository, GitHubRepository, listRepositories, type Fetcher } from "../src/github.ts";

interface RecordedRequest {
	url: string;
	method: string;
	body: unknown;
}

/**
 * [Claude] Answers requests with canned responses in order, and records what was asked.
 */
function scriptedFetcher( responses: Response[] ): { fetcher: Fetcher; requests: RecordedRequest[] } {
	const requests: RecordedRequest[] = [];
	const fetcher: Fetcher = async ( input, init ) => {
		const body = typeof init?.body === "string" ? JSON.parse( init.body ) as unknown : undefined;
		requests.push( { url: input, method: init?.method ?? "GET", body } );
		const response = responses.shift();
		if( response === undefined )
			throw new Error( `Unexpected request: ${input}` );
		return response;
	};
	return { fetcher, requests };
}

function json( status: number, body: unknown ): Response {
	return new Response( JSON.stringify( body ), { status, headers: { "Content-Type": "application/json" } } );
}

function base64( text: string ): string {
	return Buffer.from( text, "utf-8" ).toString( "base64" );
}

function repository( fetcher: Fetcher ): GitHubRepository {
	return new GitHubRepository( "token", "owner", "repository", "master", fetcher );
}

describe( "GitHubRepository", () => {
	test( "reads a UTF-8 file with its version", async () => {
		const { fetcher, requests } = scriptedFetcher( [ json( 200, { type: "file", encoding: "base64", content: base64( "Καλημέρα\n" ), sha: "abc" } ) ] );
		const file = await repository( fetcher ).readFile( "Claude/Notes.md" );
		expect( file ).toEqual( { path: "Claude/Notes.md", text: "Καλημέρα\n", version: "abc" } );
		expect( requests[0]?.url ).toBe( "https://api.github.com/repos/owner/repository/contents/Claude/Notes.md?ref=master" );
	} );

	test( "reports a missing file", async () => {
		const { fetcher } = scriptedFetcher( [ json( 404, { message: "Not Found" } ) ] );
		await expect( repository( fetcher ).readFile( "nope.md" ) ).rejects.toThrow( /There is no file/ );
	} );

	test( "tryReadFile returns undefined for a missing file", async () => {
		const { fetcher } = scriptedFetcher( [ json( 404, { message: "Not Found" } ) ] );
		expect( await repository( fetcher ).tryReadFile( "nope.md" ) ).toBeUndefined();
	} );

	test( "lists every repository of the account, page by page", async () => {
		const entry = ( index: number ) => ( { full_name: `owner/r${index}`, private: index % 2 === 0, description: null,
			default_branch: "master", pushed_at: "2026-12-01T10:00:00Z", archived: false, fork: false } );
		const { fetcher, requests } = scriptedFetcher( [
			json( 200, Array.from( { length: 100 }, ( _, i ) => entry( i ) ) ),
			json( 200, [ entry( 100 ) ] )
		] );
		const repositories = await listRepositories( "token", fetcher );
		expect( repositories ).toHaveLength( 101 );
		expect( repositories[100] ).toEqual( { fullName: "owner/r100", isPrivate: true, description: undefined,
			defaultBranch: "master", pushedAt: "2026-12-01T10:00:00Z", isArchived: false, isFork: false } );
		expect( requests.map( request => request.url ) ).toEqual( [
			"https://api.github.com/user/repos?affiliation=owner&per_page=100&page=1",
			"https://api.github.com/user/repos?affiliation=owner&per_page=100&page=2"
		] );
	} );

	test( "lists the workflow runs of the repository", async () => {
		const { fetcher, requests } = scriptedFetcher( [ json( 200, { workflow_runs: [ { id: 7, name: "CI", display_title: "Fix",
			head_branch: "master", event: "push", status: "completed", conclusion: "failure", head_sha: "abcdef1234",
			created_at: "2026-12-10T09:00:00Z", updated_at: "2026-12-10T09:05:00Z", run_attempt: 1, html_url: "https://github.com/x" } ] } ) ] );
		const runs = await repository( fetcher ).listWorkflowRuns( 5, 2 );
		expect( runs.items[0]?.conclusion ).toBe( "failure" );
		expect( runs.hasNextPage ).toBe( false );
		expect( requests[0]?.url ).toBe( "https://api.github.com/repos/owner/repository/actions/runs?per_page=5&page=2" );
	} );

	test( "says whether GitHub has a next page of the workflow runs", async () => {
		const response = new Response( JSON.stringify( { workflow_runs: [] } ), { status: 200, headers: {
			"Content-Type": "application/json",
			"Link": "<https://api.github.com/repositories/1/actions/runs?per_page=100&page=2>; rel=\"next\", <https://api.github.com/repositories/1/actions/runs?per_page=100&page=9>; rel=\"last\""
		} } );
		const { fetcher } = scriptedFetcher( [ response ] );
		expect( ( await repository( fetcher ).listWorkflowRuns( 100, 1 ) ).hasNextPage ).toBe( true );
	} );

	test( "reads a workflow job with its steps, and reports a missing one", async () => {
		const { fetcher, requests } = scriptedFetcher( [
			json( 200, { id: 42, name: "build", status: "completed", conclusion: "failure", steps: [ { number: 1, name: "Build",
				status: "completed", conclusion: "failure", started_at: "2026-12-10T09:00:00Z", completed_at: "2026-12-10T09:01:00Z" } ] } ),
			json( 404, { message: "Not Found" } )
		] );
		const job = await repository( fetcher ).readWorkflowJob( 42 );
		expect( requests[0]?.url ).toBe( "https://api.github.com/repos/owner/repository/actions/jobs/42" );
		expect( job.steps[0]?.conclusion ).toBe( "failure" );
		await expect( repository( fetcher ).readWorkflowJob( 43 ) ).rejects.toThrow( ToolFailure );
	} );

	test( "follows the redirect of a job log by hand, without the token", async () => {
		const requests: { url: string; init: RequestInit | undefined }[] = [];
		const responses = [
			new Response( null, { status: 302, headers: { Location: "https://storage.example/log?sig=1" } } ),
			new Response( "the log", { status: 200 } )
		];
		const fetcher: Fetcher = async ( input, init ) => {
			requests.push( { url: input, init } );
			return responses.shift()!;
		};
		expect( await repository( fetcher ).readJobLog( 42 ) ).toBe( "the log" );
		expect( requests[0]?.url ).toBe( "https://api.github.com/repos/owner/repository/actions/jobs/42/logs" );
		expect( requests[0]?.init?.redirect ).toBe( "manual" );
		expect( requests[1]?.url ).toBe( "https://storage.example/log?sig=1" );
		expect( requests[1]?.init?.headers ).toBeUndefined();
	} );

	test( "commits several changes at once without forcing the branch", async () => {
		const { fetcher, requests } = scriptedFetcher( [ json( 201, { sha: "t2" } ), json( 201, { sha: "c2" } ), json( 200, {} ) ] );
		await repository( fetcher ).commitChanges( "c1", "t1", [
			{ path: "new.md", mode: "100644", sha: "blob" },
			{ path: "old.md", mode: "100644", sha: null },
			{ path: "other.md", mode: "100644", content: "[x](new.md)" }
		], { message: "Move", author: { name: "A", email: "a@x" } } );
		expect( requests.map( request => request.method ) ).toEqual( [ "POST", "POST", "PATCH" ] );
		expect( requests[0]?.body ).toEqual( {
			base_tree: "t1",
			tree: [
				{ path: "new.md", mode: "100644", type: "blob", sha: "blob" },
				{ path: "old.md", mode: "100644", type: "blob", sha: null },
				{ path: "other.md", mode: "100644", type: "blob", content: "[x](new.md)" }
			]
		} );
		expect( requests[1]?.body ).toEqual( { message: "Move", author: { name: "A", email: "a@x" }, tree: "t2", parents: [ "c1" ] } );
		expect( requests[2]?.body ).toEqual( { sha: "c2", force: false } );
	} );

	test( "reports a branch that moved during a commit", async () => {
		const { fetcher } = scriptedFetcher( [ json( 201, { sha: "t2" } ), json( 201, { sha: "c2" } ), json( 422, { message: "not a fast forward" } ) ] );
		await expect( repository( fetcher ).commitChanges( "c1", "t1", [ { path: "a.md", mode: "100644", sha: null } ], { message: "Delete", author: { name: "A", email: "a@x" } } ) )
			.rejects.toThrow( /Nothing was changed/ );
	} );

	test( "makes the first commit of an empty repository with one file through the Contents API", async () => {
		const { fetcher, requests } = scriptedFetcher( [ json( 201, { commit: { sha: "c1", tree: { sha: "t1" }, parents: [] } } ) ] );
		await repository( fetcher ).commitFirst( [ { path: "docs/a b.md", mode: "100644", content: "Καλημέρα\n" } ],
			{ message: "First", author: { name: "A", email: "a@x" } } );
		expect( requests ).toEqual( [ {
			url: "https://api.github.com/repos/owner/repository/contents/docs/a%20b.md",
			method: "PUT",
			body: { message: "First", author: { name: "A", email: "a@x" }, committer: { name: "A", email: "a@x" },
				content: base64( "Καλημέρα\n" ) }
		} ] );
	} );

	test( "makes the first commit of an empty repository with several files as one root commit", async () => {
		const { fetcher, requests } = scriptedFetcher( [
			json( 201, { commit: { sha: "c1", tree: { sha: "t1" }, parents: [] } } ),
			json( 201, { sha: "t2" } ),
			json( 201, { sha: "c2" } ),
			json( 200, {} )
		] );
		await repository( fetcher ).commitFirst( [
			{ path: "a.md", mode: "100644", content: "one" },
			{ path: "b.md", mode: "100644", content: "two" }
		], { message: "First", author: { name: "A", email: "a@x" } } );
		expect( requests.map( request => request.method ) ).toEqual( [ "PUT", "POST", "POST", "PATCH" ] );
		expect( requests[1]?.body ).toEqual( { tree: [
			{ path: "a.md", mode: "100644", type: "blob", content: "one" },
			{ path: "b.md", mode: "100644", type: "blob", content: "two" }
		] } );
		expect( requests[2]?.body ).toEqual( { message: "First", author: { name: "A", email: "a@x" }, tree: "t2", parents: [] } );
		expect( requests[3]?.url ).toBe( "https://api.github.com/repos/owner/repository/git/refs/heads/master" );
		expect( requests[3]?.body ).toEqual( { sha: "c2", force: true } );
	} );

	test( "commits the other files on top, without force, when an empty repository got a commit in between", async () => {
		const { fetcher, requests } = scriptedFetcher( [
			json( 201, { commit: { sha: "c1", tree: { sha: "t1" }, parents: [ { sha: "c0" } ] } } ),
			json( 201, { sha: "t2" } ),
			json( 201, { sha: "c2" } ),
			json( 200, {} )
		] );
		await repository( fetcher ).commitFirst( [
			{ path: "a.md", mode: "100644", content: "one" },
			{ path: "b.md", mode: "100644", content: "two" }
		], { message: "First", author: { name: "A", email: "a@x" } } );
		expect( requests[1]?.body ).toEqual( { base_tree: "t1", tree: [ { path: "b.md", mode: "100644", type: "blob", content: "two" } ] } );
		expect( requests[2]?.body ).toEqual( { message: "First", author: { name: "A", email: "a@x" }, tree: "t2", parents: [ "c1" ] } );
		expect( requests[3]?.body ).toEqual( { sha: "c2", force: false } );
	} );

	test( "reports a file that appeared in an empty repository in between as a moved branch", async () => {
		const { fetcher } = scriptedFetcher( [ json( 422, { message: "\"sha\" wasn't supplied." } ) ] );
		await expect( repository( fetcher ).commitFirst( [ { path: "a.md", mode: "100644", content: "one" } ],
			{ message: "First", author: { name: "A", email: "a@x" } } ) ).rejects.toThrow( /Nothing was changed/ );
	} );

	test( "takes a snapshot of the branch with every file of its tree", async () => {
		const { fetcher, requests } = scriptedFetcher( [
			json( 200, { object: { sha: "c1" } } ),
			json( 200, { sha: "t1", truncated: false, tree: [
				{ path: "docs", mode: "040000", type: "tree", sha: "d" },
				{ path: "docs/a.md", mode: "100644", type: "blob", sha: "s1", size: 5 },
				{ path: "lib", mode: "160000", type: "commit", sha: "m" }
			] } )
		] );
		expect( await repository( fetcher ).snapshot() ).toEqual( {
			commit: "c1",
			tree: "t1",
			files: [ { path: "docs/a.md", mode: "100644", sha: "s1", size: 5 } ],
			otherPaths: [ "lib" ]
		} );
		expect( requests.map( request => request.url ) ).toEqual( [
			"https://api.github.com/repos/owner/repository/git/ref/heads/master",
			"https://api.github.com/repos/owner/repository/git/trees/c1?recursive=1"
		] );
	} );

	test( "lists every file and folder under a folder, at any depth, in order of path", async () => {
		const { fetcher, requests } = scriptedFetcher( [ json( 200, { sha: "t", truncated: false, tree: [
			{ path: "z.md", mode: "100644", type: "blob", sha: "s1" },
			{ path: "icons", mode: "040000", type: "tree", sha: "d" },
			{ path: "icons/app.ico", mode: "100644", type: "blob", sha: "s2" }
		] } ) ] );
		expect( await repository( fetcher ).listTree( "My Docs" ) ).toEqual( [
			{ path: "My Docs/icons", kind: "directory" },
			{ path: "My Docs/icons/app.ico", kind: "file" },
			{ path: "My Docs/z.md", kind: "file" }
		] );
		expect( requests[0]?.url ).toBe( "https://api.github.com/repos/owner/repository/git/trees/master%3AMy%20Docs?recursive=1" );
	} );

	test( "lists the whole repository from the branch", async () => {
		const { fetcher, requests } = scriptedFetcher( [ json( 200, { sha: "t", truncated: false, tree: [
			{ path: "a.png", mode: "100644", type: "blob", sha: "s1" }
		] } ) ] );
		expect( await repository( fetcher ).listTree( "" ) ).toEqual( [ { path: "a.png", kind: "file" } ] );
		expect( requests[0]?.url ).toBe( "https://api.github.com/repos/owner/repository/git/trees/master?recursive=1" );
	} );

	test( "reports a missing folder, a file, and a tree too big for GitHub to list", async () => {
		const missing = scriptedFetcher( [ json( 404, { message: "Not Found" } ) ] );
		await expect( repository( missing.fetcher ).listTree( "nope" ) ).rejects.toThrow( /There is no directory "nope"/ );
		const file = scriptedFetcher( [ json( 422, { message: "Invalid object requested." } ) ] );
		await expect( repository( file.fetcher ).listTree( "a.md" ) ).rejects.toThrow( /is a file/ );
		const huge = scriptedFetcher( [ json( 200, { sha: "t", truncated: true, tree: [] } ) ] );
		await expect( repository( huge.fetcher ).listTree( "" ) ).rejects.toThrow( /one at a time/ );
	} );

	test( "reads the texts of files through GraphQL, once per blob, leaving out binary files", async () => {
		const { fetcher, requests } = scriptedFetcher( [ json( 200, { data: { repository: {
			b0: { text: "one", isBinary: false, isTruncated: false },
			b1: { text: null, isBinary: true, isTruncated: false }
		} } } ) ] );
		const texts = await repository( fetcher ).readTexts( [
			{ path: "a.md", mode: "100644", sha: "s1", size: 3 },
			{ path: "copy of a.md", mode: "100644", sha: "s1", size: 3 },
			{ path: "b.png", mode: "100644", sha: "s2", size: 9 }
		] );
		expect( [ ...texts ] ).toEqual( [ [ "a.md", "one" ], [ "copy of a.md", "one" ] ] );
		expect( requests[0]?.url ).toBe( "https://api.github.com/graphql" );
		expect( ( requests[0]?.body as { query: string } ).query ).toContain( "b1: object(oid: \"s2\")" );
	} );

	test( "refuses to read more text than fits in a Worker, without asking GitHub", async () => {
		const { fetcher, requests } = scriptedFetcher( [] );
		await expect( repository( fetcher ).readTexts( [ { path: "huge.md", mode: "100644", sha: "s", size: 50_000_000 } ] ) )
			.rejects.toThrow( ToolFailure );
		expect( requests ).toEqual( [] );
	} );

	test( "lists one page of the commits of a folder, without reading their files", async () => {
		const entry = ( sha: string ) => ( { sha, commit: { author: { name: "John Smith", date: "2026-11-20T13:22:00Z" }, message: `Commit ${sha}` } } );
		const { fetcher, requests } = scriptedFetcher( [ json( 200, [ entry( "cc22" ), entry( "cc11" ) ] ) ] );
		const listed = await repository( fetcher ).listCommits( "docs", 2, 3 );
		expect( requests.map( request => request.url ) ).toEqual( [
			"https://api.github.com/repos/owner/repository/commits?sha=master&path=docs&per_page=2&page=3"
		] );
		expect( listed.items.map( commit => commit.id ) ).toEqual( [ "cc22", "cc11" ] );
		expect( listed.items[0]?.files ).toEqual( [] );
		expect( listed.hasNextPage ).toBe( false );
	} );

	test( "lists the commits of the whole repository without a path filter", async () => {
		const { fetcher, requests } = scriptedFetcher( [ json( 200, [] ) ] );
		expect( ( await repository( fetcher ).listCommits( "", 10, 1 ) ).items ).toEqual( [] );
		expect( requests[0]?.url ).toBe( "https://api.github.com/repos/owner/repository/commits?sha=master&per_page=10&page=1" );
	} );

	test( "lists the commits without their files with one request", async () => {
		const { fetcher, requests } = scriptedFetcher( [ json( 200, [ { sha: "cc22",
			commit: { author: { name: "John Smith", date: "2026-11-20T13:22:00Z" }, message: "Commit cc22" } } ] ) ] );
		const listed = await repository( fetcher ).listCommits( "", 100, 1 );
		expect( requests ).toHaveLength( 1 );
		expect( listed.items ).toEqual( [ { id: "cc22", date: "2026-11-20T13:22:00Z", authorName: "John Smith",
			message: "Commit cc22", files: [], hasMoreFiles: false } ] );
	} );

	test( "reads a later page of the files of a commit, and says whether there are more", async () => {
		const response = new Response( JSON.stringify( { sha: "cc22",
			commit: { author: { name: "John Smith", date: "2026-11-20T13:22:00Z" }, message: "Big" },
			files: [ { filename: "a.md", status: "added", patch: "+x" } ] } ), { status: 200, headers: {
			"Content-Type": "application/json", "Link": "<https://api.github.com/x?page=3>; rel=\"next\"" } } );
		const { fetcher, requests } = scriptedFetcher( [ response ] );
		const commit = await repository( fetcher ).readCommit( "cc22", 2 );
		expect( requests[0]?.url ).toBe( "https://api.github.com/repos/owner/repository/commits/cc22?page=2" );
		expect( commit.hasMoreFiles ).toBe( true );
	} );

	test( "refuses a commit id that is not hexadecimal, without asking GitHub", async () => {
		const { fetcher, requests } = scriptedFetcher( [] );
		await expect( repository( fetcher ).readCommit( "../contents", 1 ) ).rejects.toThrow( ToolFailure );
		expect( requests ).toEqual( [] );
	} );

	test( "reports a missing commit", async () => {
		const { fetcher } = scriptedFetcher( [ json( 422, { message: "No commit found for SHA: abcd" } ) ] );
		await expect( repository( fetcher ).readCommit( "abcd", 1 ) ).rejects.toThrow( /No single commit/ );
	} );

	test( "opens a repository on its default branch", async () => {
		const { fetcher, requests } = scriptedFetcher( [
			json( 200, { default_branch: "main" } ),
			json( 200, { type: "file", encoding: "base64", content: base64( "x" ), sha: "abc" } )
		] );
		const opened = await GitHubRepository.open( "token", " owner/repository ", fetcher );
		await opened.readFile( "a.md" );
		expect( requests.map( request => request.url ) ).toEqual( [
			"https://api.github.com/repos/owner/repository",
			"https://api.github.com/repos/owner/repository/contents/a.md?ref=main"
		] );
	} );

	test( "refuses a repository name that is not owner/name, without asking GitHub", async () => {
		for( const name of [ "vault", "owner/repository/extra", "../vault", "owner/", "owner/.." ] ) {
			const { fetcher, requests } = scriptedFetcher( [] );
			await expect( GitHubRepository.open( "token", name, fetcher ) ).rejects.toThrow( /not a repository name/ );
			expect( requests ).toEqual( [] );
		}
	} );

	test( "reports a repository that does not exist or cannot be reached", async () => {
		const { fetcher } = scriptedFetcher( [ json( 404, { message: "Not Found" } ) ] );
		await expect( GitHubRepository.open( "token", "owner/nope", fetcher ) ).rejects.toThrow( /no access to it/ );
	} );

	test( "creates an empty private repository", async () => {
		const { fetcher, requests } = scriptedFetcher( [ json( 201, { full_name: "owner/new-thing", default_branch: "master", private: true } ) ] );
		const created = await createRepository( "token", " new-thing ", "A thing", true, fetcher );
		expect( created ).toEqual( { fullName: "owner/new-thing", defaultBranch: "master", isPrivate: true } );
		expect( requests[0] ).toEqual( {
			url: "https://api.github.com/user/repos",
			method: "POST",
			body: { name: "new-thing", private: true, description: "A thing" }
		} );
	} );

	test( "refuses a repository name that GitHub would not accept, without asking GitHub", async () => {
		for( const name of [ "a/b", "..", "has space", "" ] ) {
			const { fetcher, requests } = scriptedFetcher( [] );
			await expect( createRepository( "token", name, undefined, true, fetcher ) ).rejects.toThrow( /not a valid repository name/ );
			expect( requests ).toEqual( [] );
		}
	} );

	test( "reports a repository name that is taken", async () => {
		const { fetcher } = scriptedFetcher( [ json( 422, { message: "name already exists on this account" } ) ] );
		await expect( createRepository( "token", "vault", undefined, true, fetcher ) ).rejects.toThrow( /already exists/ );
	} );

	test( "reports a token without the Administration permission", async () => {
		const { fetcher } = scriptedFetcher( [ json( 403, { message: "Resource not accessible by personal access token" } ) ] );
		await expect( createRepository( "token", "vault", undefined, true, fetcher ) ).rejects.toThrow( /Administration/ );
	} );

	test( "fails a GitHub error loudly", async () => {
		const { fetcher } = scriptedFetcher( [ json( 500, { message: "boom" } ) ] );
		const promise = repository( fetcher ).readFile( "a.md" );
		await expect( promise ).rejects.toThrow( /HTTP 500/ );
		await expect( promise ).rejects.not.toBeInstanceOf( ToolFailure );
	} );

	test( "names the GitHub request ID of a failed write", async () => {
		const failure = new Response( "", { status: 500, headers: { "X-GitHub-Request-Id": "ABCD:1234" } } );
		const { fetcher } = scriptedFetcher( [ failure ] );
		await expect( repository( fetcher ).commitChanges( "c1", "t1", [ { path: "a.md", mode: "100644", content: "x" } ], { message: "Change", author: { name: "A", email: "a@x" } } ) )
			.rejects.toThrow( /HTTP 500 \(GitHub request ID ABCD:1234\)/ );
	} );
} );
