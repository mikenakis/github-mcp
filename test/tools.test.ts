import { describe, expect, test } from "vitest";
import { GitHubRepository, type Fetcher } from "../src/github.ts";
import { moveAndCommit } from "../src/tools.ts";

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
		const result = await moveAndCommit( repository, [ { from: "a.md", to: "b.md" }, { from: "b.md", to: "a.md" } ], "Swap" );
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
