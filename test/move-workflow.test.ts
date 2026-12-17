import { describe, expect, test } from "vitest";
import type { Settings } from "../src/environment.ts";
import { GitHubRepository, type Fetcher } from "../src/github.ts";
import { moveRunOutcome, parseNudgePath, type MoveRunOutcome, type MoveRunWaiters } from "../src/move-workflow.ts";
import { createActions, dispatch } from "../src/tools.ts";

const settings: Settings = { domain: "example.com", timeZone: "UTC" };

function inBatch( action: string, parameters: unknown ): unknown {
	return { calls: [ { action, parameters } ] };
}

function json( body: unknown, status = 200 ): Response {
	return new Response( JSON.stringify( body ), { status, headers: { "Content-Type": "application/json" } } );
}

/**
 * [Claude] Returns a fetcher that answers each request with the first route whose key the method and URL contain, and
 * records the requests.
 */
function routedFetcher( routes: [ string, () => Response ][], requests: { key: string; body: unknown }[] = [] ): Fetcher {
	return async ( input, init ) => {
		const key = `${init?.method ?? "GET"} ${input}`;
		requests.push( { key, body: typeof init?.body === "string" ? JSON.parse( init.body ) : undefined } );
		const route = routes.find( ( [ fragment ] ) => key.includes( fragment ) );
		if( route === undefined )
			throw new Error( `unexpected request ${key}` );
		return route[1]();
	};
}

const tree = () => json( { sha: "t1", truncated: false, tree: [
	{ path: "a.md", mode: "100644", type: "blob", sha: "sa", size: 9 },
	{ path: "b.md", mode: "100644", type: "blob", sha: "sb", size: 9 }
] } );

const baseRoutes: [ string, () => Response ][] = [
	[ "GET https://api.github.com/repos/owner/vault/git/ref/heads/master", () => json( { object: { sha: "c1" } } ) ],
	[ "GET https://api.github.com/repos/owner/vault/git/trees/c1", tree ],
	[ "GET https://api.github.com/repos/owner/vault/actions/workflows/github-mcp-move.yml", () => json( {} ) ],
	[ "GET https://api.github.com/repos/owner/vault", () => json( { default_branch: "master" } ) ]
];

describe( "parseNudgePath", () => {
	test( "reads the repository and the run from a nudge address", () => {
		expect( parseNudgePath( "/nudge/owner/my.vault/123" ) ).toEqual( { repository: "owner/my.vault", runId: 123 } );
	} );

	test( "refuses any other path", () => {
		expect( parseNudgePath( "/nudge/owner/vault/{run}" ) ).toBeUndefined();
		expect( parseNudgePath( "/nudge/owner/vault/1/x" ) ).toBeUndefined();
		expect( parseNudgePath( "/mcp" ) ).toBeUndefined();
	} );
} );

describe( "moves through the move workflow", () => {
	test( "a repository without the workflow gets a plain move", async () => {
		const requests: { key: string; body: unknown }[] = [];
		const fetcher = routedFetcher( [
			[ "actions/workflows/github-mcp-move.yml", () => json( { message: "Not Found" }, 404 ) ],
			[ "POST https://api.github.com/repos/owner/vault/git/trees", () => json( { sha: "t2" } ) ],
			[ "POST https://api.github.com/repos/owner/vault/git/commits", () => json( { sha: "c2" } ) ],
			[ "PATCH https://api.github.com/repos/owner/vault/git/refs/heads/master", () => json( {} ) ],
			...baseRoutes
		], requests );
		const result = await dispatch( createActions( "token", fetcher, "Claude", settings ), "batch", inBatch( "move_file",
			{ repository: "owner/vault", from_path: "a.md", to_path: "c.md", message: "Rename" } ) );
		expect( result.isError ).toBeUndefined();
		expect( result.content[0]?.text ).toContain( "Moved 1 files in one commit" );
	} );

	test( "a repository with the workflow gets a run of it, with the moves, the commit and the nudge address", async () => {
		const requests: { key: string; body: unknown }[] = [];
		const fetcher = routedFetcher( [
			[ "POST https://api.github.com/repos/owner/vault/actions/workflows/github-mcp-move.yml/dispatches",
				() => json( { workflow_run_id: 77, run_url: "x", html_url: "https://github.com/owner/vault/actions/runs/77" } ) ],
			...baseRoutes
		], requests );
		const waited: unknown[] = [];
		const waiters: MoveRunWaiters = {
			wait: async ( ...parameters ) => {
				waited.push( parameters );
				return { kind: "finished", text: "Moved.", isError: false };
			},
			nudgeUrlTemplate: repository => `https://example.com/nudge/${repository}/{run}`
		};
		const result = await dispatch( createActions( "token", fetcher, "Claude", settings, undefined, waiters ), "batch", inBatch( "move_files",
			{ repository: "owner/vault", moves: [ { from_path: "a.md", to_path: "x/a.md" } ], message: "Move a" } ) );
		expect( result.isError ).toBeUndefined();
		expect( result.content[0]?.text ).toContain( "Moved.\nThe run: https://github.com/owner/vault/actions/runs/77" );
		const dispatched = requests.find( request => request.key.includes( "/dispatches" ) )!.body as { ref: string; inputs: Record<string, string>; return_run_details: boolean };
		expect( dispatched.ref ).toBe( "master" );
		expect( dispatched.return_run_details ).toBe( true );
		expect( JSON.parse( dispatched.inputs["moves"]! ) ).toEqual( [ { from: "a.md", to: "x/a.md" } ] );
		expect( dispatched.inputs["message"] ).toBe( "Move a\n\nCo-Authored-By: Claude <claude@example.com>\n" );
		expect( dispatched.inputs["author_name"] ).toBe( "Claude" );
		expect( dispatched.inputs["author_email"] ).toBe( "claude@example.com" );
		expect( dispatched.inputs["nudge_url"] ).toBe( "https://example.com/nudge/owner/vault/{run}" );
		expect( waited ).toEqual( [ [ "owner/vault", 77, "claude@example.com", 210_000 ] ] );
	} );

	test( "a mistake in the moves fails before any run starts", async () => {
		const requests: { key: string; body: unknown }[] = [];
		const result = await dispatch( createActions( "token", routedFetcher( baseRoutes, requests ), "Claude", settings ), "batch", inBatch( "move_file",
			{ repository: "owner/vault", from_path: "missing.md", to_path: "c.md", message: "Rename" } ) );
		expect( result.isError ).toBe( true );
		expect( result.content[0]?.text ).toContain( "There is no file or folder \"missing.md\"" );
		expect( requests.some( request => request.key.includes( "/dispatches" ) ) ).toBe( false );
	} );

	test( "a run that does not finish in time is named", async () => {
		const fetcher = routedFetcher( [
			[ "/dispatches", () => json( { workflow_run_id: 78, run_url: "x", html_url: "https://github.com/owner/vault/actions/runs/78" } ) ],
			...baseRoutes
		] );
		const waiters: MoveRunWaiters = {
			wait: async (): Promise<MoveRunOutcome> => ( { kind: "timeout" } ),
			nudgeUrlTemplate: () => "https://example.com/nudge/owner/vault/{run}"
		};
		const result = await dispatch( createActions( "token", fetcher, "Claude", settings, undefined, waiters ), "batch", inBatch( "move_file",
			{ repository: "owner/vault", from_path: "a.md", to_path: "c.md", message: "Rename" } ) );
		expect( result.isError ).toBe( true );
		expect( result.content[0]?.text ).toContain( "did not finish within 210 seconds" );
		expect( result.content[0]?.text ).toContain( "run 78" );
	} );
} );

describe( "moveRunOutcome", () => {
	const moveJob = ( status: string, conclusion: string | null ) => ( { id: 5, name: "move", status, conclusion, steps: [
		{ number: 4, name: "Move", status: "completed", conclusion, started_at: "2026-12-14T10:00:00Z", completed_at: "2026-12-14T10:00:02Z" }
	] } );
	const nudgeJob = { id: 6, name: "nudge", status: "in_progress", conclusion: null, steps: [] };
	const repository = ( routes: [ string, () => Response ][] ) =>
		new GitHubRepository( "token", "owner", "vault", "master", routedFetcher( routes ) );

	test( "waits while the move job runs, whatever the nudge job does", async () => {
		const outcome = await moveRunOutcome( repository( [
			[ "/actions/runs/9/jobs", () => json( { jobs: [ moveJob( "in_progress", null ), nudgeJob ] } ) ]
		] ), 9, "claude@example.com" );
		expect( outcome ).toBeUndefined();
	} );

	test( "reports the commit of a passed run", async () => {
		const outcome = await moveRunOutcome( repository( [
			[ "/actions/runs/9/jobs", () => json( { jobs: [ moveJob( "completed", "success" ), nudgeJob ] } ) ],
			[ "/commits/master", () => json( { sha: "abcdef123456", commit: { author: { name: "Claude", date: "2026-12-14T10:00:03Z" },
				message: "Move a\n\nCo-Authored-By: Claude <claude@example.com>\n" }, files: [
				{ filename: "x/a.md", previous_filename: "a.md", status: "renamed", patch: "" },
				{ filename: "b.md", status: "modified", patch: "-[a](a.md)\n+[a](x/a.md)" }
			] } ) ]
		] ), 9, "claude@example.com" );
		expect( outcome ).toEqual( { kind: "finished", isError: false,
			text: "The move workflow \"github-mcp-move.yml\" made the move.\nCommit abcdef1: 1 files moved, 1 files edited." } );
	} );

	test( "reports the end of the log of the failed step of a failed run", async () => {
		const log = "2026-12-14T10:00:00.5000000Z ##[group]Move\n2026-12-14T10:00:01.0000000Z Not found: a.md\n" +
			"2026-12-14T10:00:01.5000000Z ##[error]Process completed with exit code 1.";
		const outcome = await moveRunOutcome( repository( [
			[ "/actions/runs/9/jobs", () => json( { jobs: [ moveJob( "completed", "failure" ), nudgeJob ] } ) ],
			[ "/actions/jobs/5/logs", () => new Response( log, { status: 200 } ) ]
		] ), 9, "claude@example.com" );
		expect( outcome?.kind ).toBe( "finished" );
		const finished = outcome as { text: string; isError: boolean };
		expect( finished.isError ).toBe( true );
		expect( finished.text ).toContain( "failed, so nothing was moved" );
		expect( finished.text ).toContain( "Failed step 4: \"Move\"" );
		expect( finished.text ).toContain( "Not found: a.md" );
	} );
} );
