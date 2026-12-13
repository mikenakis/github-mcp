import { describe, expect, test } from "vitest";
import type { Settings } from "../src/environment.ts";
import { GitHubRepository, type Fetcher } from "../src/github.ts";
import { createActions, dispatch, moveAndCommit } from "../src/tools.ts";

const settings: Settings = { domain: "example.com", timeZone: "UTC" };

function json( body: unknown ): Response {
	return new Response( JSON.stringify( body ), { status: 200, headers: { "Content-Type": "application/json" } } );
}

describe( "moveAndCommit", () => {
	test( "swaps two notes and fixes the links in one commit, with one entry per path", async () => {
		const bodies: unknown[] = [];
		const responses = [
			json( { object: { sha: "c1" } } ),
			json( { sha: "t1", truncated: false, tree: [
				{ path: "a.md", mode: "100644", type: "blob", sha: "sa", size: 9 },
				{ path: "b.md", mode: "100644", type: "blob", sha: "sb", size: 9 },
				{ path: "c.md", mode: "100755", type: "blob", sha: "sc", size: 19 },
				{ path: "pic.png", mode: "100644", type: "blob", sha: "sp", size: 100 }
			] } ),
			json( { data: { repository: {
				b0: { text: "[b](b.md)", isBinary: false, isTruncated: false },
				b1: { text: "[a](a.md)", isBinary: false, isTruncated: false },
				b2: { text: "[a](a.md) [b](b.md)", isBinary: false, isTruncated: false }
			} } } ),
			json( { sha: "t2" } ),
			json( { sha: "c2" } ),
			json( {} )
		];
		const fetcher: Fetcher = async ( _input, init ) => {
			bodies.push( typeof init?.body === "string" ? JSON.parse( init.body ) : undefined );
			return responses.shift()!;
		};
		const repository = new GitHubRepository( "token", "owner", "repository", "master", fetcher );
		const result = await moveAndCommit( repository, [ { from: "a.md", to: "b.md" }, { from: "b.md", to: "a.md" } ], { message: "Swap", author: { name: "A", email: "a@x" } } );
		expect( result.isError ).toBeUndefined();
		const tree = ( bodies[3] as { tree: unknown[] } ).tree;
		expect( tree ).toEqual( expect.arrayContaining( [
			{ path: "b.md", mode: "100644", type: "blob", content: "[b](a.md)" },
			{ path: "a.md", mode: "100644", type: "blob", content: "[a](b.md)" },
			{ path: "c.md", mode: "100755", type: "blob", content: "[a](b.md) [b](a.md)" }
		] ) );
		expect( tree ).toHaveLength( 3 );
		expect( result.content[0]?.text ).toContain( "Moved 2 files in one commit, and changed 4 links in 3 notes." );
	} );
} );

describe( "dispatch", () => {
	function fileFetcher(): Fetcher {
		const responses = [
			json( { default_branch: "master" } ),
			json( { type: "file", encoding: "base64", content: btoa( "hello" ), sha: "v1" } )
		];
		return async () => responses.shift()!;
	}
	const noFetcher: Fetcher = async () => { throw new Error( "unexpected request" ); };

	test( "list_actions describes every action with its parameters", async () => {
		const actions = createActions( "token", noFetcher, undefined, settings );
		const result = await dispatch( actions, "list_actions", undefined );
		const text = result.content[0]!.text;
		for( const action of actions )
			expect( text ).toContain( `## ${action.name}\n` );
		expect( text ).toContain( "\"old_text\"" );
		expect( text ).toContain( "\"required\"" );
	} );

	test( "runs an action with its parameters", async () => {
		const result = await dispatch( createActions( "token", fileFetcher(), undefined, settings ), "read_file",
			{ repository: "owner/repository", path: "a.md" } );
		expect( result.isError ).toBeUndefined();
		expect( result.content[0]?.text ).toBe( "version: v1\n\nhello" );
	} );

	test( "accepts parameters given as a JSON string", async () => {
		const result = await dispatch( createActions( "token", fileFetcher(), undefined, settings ), "read_file",
			JSON.stringify( { repository: "owner/repository", path: "a.md" } ) );
		expect( result.content[0]?.text ).toBe( "version: v1\n\nhello" );
	} );

	test( "names the actions when the action is unknown", async () => {
		const result = await dispatch( createActions( "token", noFetcher, undefined, settings ), "read", {} );
		expect( result.isError ).toBe( true );
		expect( result.content[0]?.text ).toContain( "There is no action \"read\"" );
		expect( result.content[0]?.text ).toContain( "read_file" );
	} );

	test( "refuses missing and unknown parameters, and shows the right ones", async () => {
		const result = await dispatch( createActions( "token", noFetcher, undefined, settings ), "read_file",
			{ repository: "owner/repository", file: "a.md" } );
		expect( result.isError ).toBe( true );
		expect( result.content[0]?.text ).toContain( "Wrong parameters for \"read_file\"" );
		expect( result.content[0]?.text ).toContain( "path" );
		expect( result.content[0]?.text ).toContain( "file" );
	} );
} );
