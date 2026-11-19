import { describe, expect, test } from "vitest";
import { ToolFailure } from "../src/failure.ts";
import { GitHubRepository, type Fetcher } from "../src/github.ts";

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

	test( "writes with the version it started from", async () => {
		const { fetcher, requests } = scriptedFetcher( [ json( 200, { content: { sha: "def" } } ) ] );
		const version = await repository( fetcher ).writeFile( "a b.md", "é", "abc", "Change" );
		expect( version ).toBe( "def" );
		expect( requests[0] ).toEqual( {
			url: "https://api.github.com/repos/owner/repository/contents/a%20b.md",
			method: "PUT",
			body: { message: "Change", content: base64( "é" ), branch: "master", sha: "abc" }
		} );
	} );

	test( "refuses to overwrite a file that changed since it was read", async () => {
		const { fetcher } = scriptedFetcher( [ json( 409, { message: "conflict" } ) ] );
		await expect( repository( fetcher ).writeFile( "a.md", "x", "old", "Change" ) ).rejects.toThrow( /changed since it was read/ );
	} );

	test( "refuses to create a file that exists", async () => {
		const { fetcher } = scriptedFetcher( [ json( 422, { message: "sha wasn't supplied" } ) ] );
		await expect( repository( fetcher ).writeFile( "a.md", "x", undefined, "Create" ) ).rejects.toThrow( /already exists/ );
	} );

	test( "moves a file in one commit without forcing the branch", async () => {
		const { fetcher, requests } = scriptedFetcher( [
			json( 200, { object: { sha: "c1" } } ),
			json( 200, { tree: { sha: "t1" } } ),
			json( 201, { sha: "t2" } ),
			json( 201, { sha: "c2" } ),
			json( 200, {} )
		] );
		await repository( fetcher ).moveFile( "old.md", "new.md", "blob", "Move" );
		expect( requests.map( request => request.method ) ).toEqual( [ "GET", "GET", "POST", "POST", "PATCH" ] );
		expect( requests[2]?.body ).toEqual( {
			base_tree: "t1",
			tree: [
				{ path: "new.md", mode: "100644", type: "blob", sha: "blob" },
				{ path: "old.md", mode: "100644", type: "blob", sha: null }
			]
		} );
		expect( requests[4]?.body ).toEqual( { sha: "c2", force: false } );
	} );

	test( "fails a GitHub error loudly", async () => {
		const { fetcher } = scriptedFetcher( [ json( 500, { message: "boom" } ) ] );
		const promise = repository( fetcher ).readFile( "a.md" );
		await expect( promise ).rejects.toThrow( /HTTP 500/ );
		await expect( promise ).rejects.not.toBeInstanceOf( ToolFailure );
	} );
} );
