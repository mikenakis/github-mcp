import { describe, expect, test } from "vitest";
import { gitBlobSha, type Fetcher } from "../src/github.ts";
import { MemoryBlobStore, RepositoryQueries, type QueryRequest } from "../src/queries.ts";

function json( body: unknown ): Response {
	return new Response( JSON.stringify( body ), { status: 200, headers: { "Content-Type": "application/json" } } );
}

/**
 * [Claude] Serves a repository whose files can be changed between queries, and records which blobs each GraphQL
 * request asks for.
 */
class FakeGitHub {
	files = new Map<string, string>();
	readonly blobRequests: string[][] = [];

	readonly fetcher: Fetcher = async ( input, init ) => {
		const url = String( input );
		if( url.endsWith( "/repos/owner/repository" ) )
			return json( { default_branch: "master" } );
		if( url.includes( "/git/ref/heads/" ) )
			return json( { object: { sha: "c1" } } );
		if( url.includes( "/git/trees/" ) )
			return json( { sha: "t1", truncated: false, tree: [ ...this.files ].map( ( [ path, text ] ) =>
				( { path, mode: "100644", type: "blob", sha: this.#sha( text ), size: text.length } ) ) } );
		if( url.endsWith( "/graphql" ) ) {
			const query = ( JSON.parse( init!.body as string ) as { query: string } ).query;
			const shas = [ ...query.matchAll( /oid: "([^"]+)"/g ) ].map( match => match[1]! );
			this.blobRequests.push( shas );
			const texts = new Map( [ ...this.files.values() ].map( text => [ this.#sha( text ), text ] ) );
			return json( { data: { repository: Object.fromEntries( shas.map( ( sha, i ) =>
				[ `b${i}`, { text: texts.get( sha ) ?? null, isBinary: false, isTruncated: false } ] ) ) } } );
		}
		throw new Error( `unexpected request ${url}` );
	};

	#sha( text: string ): string {
		return `sha-${text}`;
	}
}

const countHits: QueryRequest = { kind: "count", folder: undefined, query: { phrases: [ "hit" ], excluded: [] } };

describe( "RepositoryQueries", () => {
	test( "fetches only the blobs that it has not cached, and drops the ones the branch no longer has", async () => {
		const github = new FakeGitHub();
		github.files = new Map( [ [ "a.md", "hit one" ], [ "b.md", "miss" ], [ "p.png", "binary" ] ] );
		const store = new MemoryBlobStore();
		const queries = new RepositoryQueries( "token", "owner/repository", github.fetcher, store );
		expect( await queries.run( countHits ) ).toEqual( { text: "1 matching line in 1 file.", isError: false } );
		expect( github.blobRequests ).toEqual( [ [ "sha-hit one", "sha-miss" ] ] );

		expect( ( await queries.run( countHits ) ).text ).toBe( "1 matching line in 1 file." );
		expect( github.blobRequests ).toHaveLength( 1 );

		github.files.set( "b.md", "hit two" );
		expect( ( await queries.run( countHits ) ).text ).toBe( "2 matching lines in 2 files." );
		expect( github.blobRequests[1] ).toEqual( [ "sha-hit two" ] );
		expect( [ ...store.blobs.keys() ].sort() ).toEqual( [ "sha-hit one", "sha-hit two" ] );
	} );

	test( "reloads the cache from the store after a restart, without asking GitHub for the blobs", async () => {
		const github = new FakeGitHub();
		github.files = new Map( [ [ "a.md", "hit" ] ] );
		const store = new MemoryBlobStore();
		await new RepositoryQueries( "token", "owner/repository", github.fetcher, store ).run( countHits );
		const restarted = new RepositoryQueries( "token", "owner/repository", github.fetcher, store );
		expect( ( await restarted.run( countHits ) ).text ).toBe( "1 matching line in 1 file." );
		expect( github.blobRequests ).toHaveLength( 1 );
	} );

	test( "uses the blobs that a commit remembered, and answers find_files and count_files", async () => {
		const github = new FakeGitHub();
		const text = "---\nassignee: John Smith\n---\nhit";
		github.files = new Map( [ [ "docs/a.md", text ], [ "Other/b.md", "assignee: John Smith" ] ] );
		const queries = new RepositoryQueries( "token", "owner/repository", github.fetcher, new MemoryBlobStore() );
		queries.remember( [ { sha: "sha-" + text, text } ] );
		const query = { conditions: [ { field: "assignee", divider: ":", list: false, caseInsensitive: false, test: "equals",
			value: "John Smith", numeric: false, not: false } as const ], sort: [] };
		expect( ( await queries.run( { kind: "find_files", folder: "docs", query } ) ).text ).toBe( "1 file matches.\n\ndocs/a.md" );
		expect( github.blobRequests ).toHaveLength( 0 );
		expect( ( await queries.run( { kind: "count_files", folder: undefined, query } ) ).text ).toBe( "2 files match." );
	} );

	test( "reports a folder without text files, and failures, as results", async () => {
		const github = new FakeGitHub();
		github.files = new Map( [ [ "a.md", "hit" ] ] );
		const queries = new RepositoryQueries( "token", "owner/repository", github.fetcher, new MemoryBlobStore() );
		expect( ( await queries.run( { ...countHits, folder: "nowhere" } ) ).text ).toBe( "There are no text files under \"nowhere\"." );
		const wrong = new RepositoryQueries( "token", "not a name", github.fetcher, new MemoryBlobStore() );
		expect( await wrong.run( countHits ) ).toMatchObject( { isError: true } );
	} );
} );

describe( "gitBlobSha", () => {
	test( "gives the SHA that git gives", async () => {
		expect( await gitBlobSha( "hello\n" ) ).toBe( "ce013625030ba8dba906f756967f9e9ca394464a" );
	} );
} );
