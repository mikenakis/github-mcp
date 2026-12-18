import { describe, expect, test } from "vitest";
import { runCalls, type BackgroundBatches, type PendingBatch } from "../src/batch.ts";
import type { Settings } from "../src/environment.ts";
import { ToolFailure } from "../src/failure.ts";
import { GitHubRepository, type Fetcher } from "../src/github.ts";
import { createActions, dispatch, moveAndCommit } from "../src/tools.ts";

const settings: Settings = { domain: "example.com", timeZone: "UTC" };

function json( body: unknown, status = 200 ): Response {
	return new Response( JSON.stringify( body ), { status, headers: { "Content-Type": "application/json" } } );
}

describe( "moveAndCommit", () => {
	test( "swaps two files in one commit, with one entry per path and no link changed", async () => {
		const bodies: unknown[] = [];
		const responses = [
			json( { object: { sha: "c1" } } ),
			json( { sha: "t1", truncated: false, tree: [
				{ path: "a.md", mode: "100644", type: "blob", sha: "sa", size: 9 },
				{ path: "b.md", mode: "100755", type: "blob", sha: "sb", size: 9 },
				{ path: "c.md", mode: "100644", type: "blob", sha: "sc", size: 19 }
			] } ),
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
		const tree = ( bodies[2] as { tree: unknown[] } ).tree;
		expect( tree ).toEqual( expect.arrayContaining( [
			{ path: "b.md", mode: "100644", type: "blob", sha: "sa" },
			{ path: "a.md", mode: "100755", type: "blob", sha: "sb" }
		] ) );
		expect( tree ).toHaveLength( 2 );
		expect( result.content[0]?.text ).toContain( "Moved 2 files in one commit; links to them were not changed." );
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
			expect( text ).toContain( `## ${action.name}${action.changes ? " (only as a call of batch)" : ""}\n` );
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

describe( "batch", () => {
	const noFetcher: Fetcher = async () => { throw new Error( "unexpected request" ); };
	const move = ( from: string ) => ( { action: "move_file", parameters: { repository: "owner/repository", from_path: from,
		to_path: "z.md", message: "Move" } } );

	function recordingBackground(): BackgroundBatches & { started: PendingBatch[]; failures: string[] } {
		const started: PendingBatch[] = [];
		const failures: string[] = [];
		return {
			started,
			failures,
			start: async batch => { started.push( batch ); },
			report: async failure => { failures.push( failure ); },
			takeFailures: async () => failures.splice( 0 )
		};
	}

	test( "an action that changes something is refused on its own", async () => {
		const result = await dispatch( createActions( "token", noFetcher, undefined, settings ), "move_file", move( "a.md" ).parameters );
		expect( result.isError ).toBe( true );
		expect( result.content[0]?.text ).toContain( "runs only as a call of the action \"batch\"" );
	} );

	test( "an action that returns results is refused inside a batch, and nothing runs", async () => {
		const result = await dispatch( createActions( "token", noFetcher, undefined, settings ), "batch",
			{ calls: [ move( "a.md" ), { action: "read_file", parameters: { repository: "owner/repository", path: "a.md" } },
				{ action: "nonsense", parameters: {} } ] } );
		expect( result.isError ).toBe( true );
		const text = result.content[0]!.text;
		expect( text ).toContain( "Nothing was run" );
		expect( text ).toContain( "Call 2 (read_file): this action changes nothing" );
		expect( text ).toContain( "Call 3 (nonsense): there is no such action" );
	} );

	test( "wrong parameters of a call are refused before any call runs", async () => {
		const result = await dispatch( createActions( "token", noFetcher, undefined, settings ), "batch",
			{ calls: [ move( "a.md" ), { action: "move_file", parameters: { repository: "owner/repository" } } ] } );
		expect( result.isError ).toBe( true );
		expect( result.content[0]?.text ).toContain( "Call 2 (move_file): Wrong parameters for \"move_file\"" );
	} );

	test( "the calls run in order, and the first that fails stops the batch", async () => {
		const requests: string[] = [];
		const fetcher: Fetcher = async input => {
			requests.push( input );
			if( input.endsWith( "/repos/owner/repository" ) )
				return json( { default_branch: "master" } );
			if( input.includes( "/git/ref/heads/" ) )
				return json( { object: { sha: "c1" } } );
			if( input.includes( "/git/trees/c1" ) )
				return json( { sha: "t1", truncated: false, tree: [ { path: "a.md", mode: "100644", type: "blob", sha: "sa", size: 1 } ] } );
			if( input.includes( "github-mcp-move.yml" ) )
				return json( { message: "Not Found" }, 404 );
			throw new Error( `unexpected request ${input}` );
		};
		const result = await dispatch( createActions( "token", fetcher, undefined, settings ), "batch",
			{ calls: [ move( "missing.md" ), move( "a.md" ) ] } );
		expect( result.isError ).toBe( true );
		const text = result.content[0]!.text;
		expect( text ).toContain( "Call 1 of 2 (move_file) failed. The calls after it were not run." );
		expect( text ).toContain( "=== call 1 of 2: move_file (failed)" );
		expect( text ).not.toContain( "call 2 of 2" );
		expect( requests.some( request => request.includes( "/git/trees" ) && !request.includes( "/git/trees/c1" ) ) ).toBe( false );
	} );

	test( "with wait false, the calls go to the background and the answer comes at once", async () => {
		const background = recordingBackground();
		const result = await dispatch( createActions( "token", noFetcher, "Claude", settings, undefined, undefined, background ),
			"batch", { calls: [ move( "a.md" ), move( "b.md" ) ], wait: false }, background );
		expect( result.isError ).toBeUndefined();
		expect( result.content[0]?.text ).toContain( "Accepted all 2 calls" );
		expect( background.started ).toHaveLength( 1 );
		expect( background.started[0]!.clientName ).toBe( "Claude" );
		expect( background.started[0]!.calls ).toEqual( [ move( "a.md" ), move( "b.md" ) ] );
	} );

	test( "the next call of any action reports a failure of the background, once", async () => {
		const background = recordingBackground();
		background.failures.push( "A batch failed." );
		const actions = createActions( "token", noFetcher, undefined, settings, undefined, undefined, background );
		const first = await dispatch( actions, "nonsense", {}, background );
		expect( first.isError ).toBe( true );
		expect( first.content[0]?.text ).toMatch( /^NOTICE: A batch failed\.\n\n=== the result of this call\nThere is no action "nonsense"/ );
		const second = await dispatch( actions, "nonsense", {}, background );
		expect( second.content[0]?.text ).not.toContain( "NOTICE" );
	} );
} );

describe( "runCalls", () => {
	test( "reports each call and says that all succeeded", async () => {
		const outcome = await runCalls( [
			{ name: "one", parameters: {}, run: async () => ( { content: [ { type: "text", text: "First." } ] } ) },
			{ name: "two", parameters: {}, run: async () => ( { content: [ { type: "text", text: "Second." } ] } ) }
		] );
		expect( outcome ).toEqual( { isError: false,
			text: "All 2 calls succeeded.\n\n=== call 1 of 2: one\nFirst.\n\n=== call 2 of 2: two\nSecond." } );
	} );

	test( "says that the calls before a failure took effect", async () => {
		const outcome = await runCalls( [
			{ name: "one", parameters: {}, run: async () => ( { content: [ { type: "text", text: "First." } ] } ) },
			{ name: "two", parameters: {}, run: async () => { throw new ToolFailure( "Broken." ); } }
		] );
		expect( outcome.isError ).toBe( true );
		expect( outcome.text ).toBe( "Call 2 of 2 (two) failed. The calls before it took effect.\n\n=== call 1 of 2: one\nFirst.\n\n" +
			"=== call 2 of 2: two (failed)\nBroken." );
	} );
} );
