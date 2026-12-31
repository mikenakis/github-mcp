import { describe, expect, test } from "vitest";
import type { Settings } from "../src/environment.ts";
import type { Fetcher } from "../src/github.ts";
import { createActions, dispatch } from "../src/tools.ts";

const settings: Settings = { domain: "example.com", timeZone: "UTC" };

function json( body: unknown, status = 200 ): Response {
	return new Response( JSON.stringify( body ), { status, headers: { "Content-Type": "application/json", "X-GitHub-Request-Id": "AB12" } } );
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

const dispatchKey = "POST https://api.github.com/repos/owner/site/actions/workflows/build.yml/dispatches";
const repositoryRoute: [ string, () => Response ] = [ "GET https://api.github.com/repos/owner/site", () => json( { default_branch: "main" } ) ];

async function startWorkflow( routes: [ string, () => Response ][], parameters: Record<string, unknown>,
	requests: { key: string; body: unknown }[] = [] ): Promise<{ isError: boolean; text: string }> {
	const actions = createActions( "token", routedFetcher( [ ...routes, repositoryRoute ], requests ), "Claude", settings );
	const result = await dispatch( actions, "batch", { calls: [ { action: "start_workflow", parameters } ] } );
	return { isError: result.isError === true, text: result.content[0]!.text };
}

describe( "start_workflow", () => {
	test( "starts the workflow on the default branch with the inputs as strings, and ends with a reminder", async () => {
		const requests: { key: string; body: unknown }[] = [];
		const result = await startWorkflow( [
			[ dispatchKey, () => json( { workflow_run_id: 77, run_url: "x", html_url: "https://github.com/owner/site/actions/runs/77" } ) ]
		], { repository: "owner/site", workflow: ".github/workflows/build.yml", inputs: { environment: "staging", dry_run: true, count: 3 } }, requests );
		expect( result.isError ).toBe( false );
		expect( result.text ).toContain( "Started the workflow \"build.yml\" of \"owner/site\" on the branch \"main\": run 77, " +
			"https://github.com/owner/site/actions/runs/77" );
		expect( result.text ).toMatch( /REMINDER: [^\n]*Check the outcome of run 77 later, with show_workflow_run, and remind the user of it\.$/ );
		expect( requests.find( request => request.key === dispatchKey )!.body ).toEqual( {
			ref: "main", inputs: { environment: "staging", dry_run: "true", count: "3" }, return_run_details: true } );
	} );

	test( "says in a plain sentence that the workflow has no workflow_dispatch trigger, with the text of GitHub below", async () => {
		const gitHubBody = { message: "Workflow does not have 'workflow_dispatch' trigger", status: "422" };
		const result = await startWorkflow( [ [ dispatchKey, () => json( gitHubBody, 422 ) ] ],
			{ repository: "owner/site", workflow: "build.yml" } );
		expect( result.isError ).toBe( true );
		expect( result.text ).toContain( "The workflow \"build.yml\" of \"owner/site\" was not started. The workflow \"build.yml\" " +
			"cannot be started on request, because it has no workflow_dispatch trigger.\n\nDetails, only for working out the " +
			"cause when the sentence above does not make it clear, not for reading out to the user; the error message of " +
			`GitHub, word for word:\nHTTP 422, GitHub request ID AB12: ${JSON.stringify( gitHubBody )}` );
	} );

	test( "tells a missing workflow, wrong inputs and a missing permission apart", async () => {
		const missing = await startWorkflow( [ [ dispatchKey, () => json( { message: "Not Found" }, 404 ) ] ],
			{ repository: "owner/site", workflow: "build.yml" } );
		expect( missing.text ).toContain( "was not started. The repository \"owner/site\" has no workflow \"build.yml\"" );
		const inputs = await startWorkflow( [ [ dispatchKey, () => json( { message: "Unexpected inputs provided: [\"x\"]" }, 422 ) ] ],
			{ repository: "owner/site", workflow: "build.yml", inputs: { x: "1" } } );
		expect( inputs.text ).toContain( "was not started. The inputs do not match the ones that the workflow \"build.yml\" declares." );
		const forbidden = await startWorkflow( [ [ dispatchKey, () => json( { message: "Resource not accessible" }, 403 ) ] ],
			{ repository: "owner/site", workflow: "build.yml" } );
		expect( forbidden.text ).toContain( "lacks the Actions (read and write) permission on \"owner/site\"." );
		expect( forbidden.text ).toContain( "HTTP 403, GitHub request ID AB12: {\"message\":\"Resource not accessible\"}" );
	} );

	test( "gives the cause and the text of GitHub for a missing repository too", async () => {
		const actions = createActions( "token", routedFetcher( [ [ "GET https://api.github.com/repos/owner/none", () => json( { message: "Not Found" }, 404 ) ] ] ),
			"Claude", settings );
		const result = await dispatch( actions, "batch", { calls: [ { action: "start_workflow",
			parameters: { repository: "owner/none", workflow: "build.yml" } } ] } );
		const text = result.content[0]!.text;
		expect( text ).toContain( "The workflow \"build.yml\" of \"owner/none\" was not started. There is no repository " +
			"\"owner/none\", or this server has no access to it.\n\nDetails" );
		expect( text ).toContain( "HTTP 404, GitHub request ID AB12: {\"message\":\"Not Found\"}" );
	} );

	test( "runs only inside a batch", async () => {
		const actions = createActions( "token", routedFetcher( [] ), "Claude", settings );
		const result = await dispatch( actions, "start_workflow", { repository: "owner/site", workflow: "build.yml" } );
		expect( result.isError ).toBe( true );
		expect( result.content[0]!.text ).toContain( "runs only as a call of the action \"batch\"" );
	} );
} );
