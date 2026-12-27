import { describe, expect, test } from "vitest";
import type { Settings } from "../src/environment.ts";
import type { Fetcher } from "../src/github.ts";
import { countByNameResult, findByNameResult, globRegex, pathMatches, type RepositoryMatches } from "../src/name-search.ts";
import { createActions, dispatch } from "../src/tools.ts";

const settings: Settings = { domain: "example.com", timeZone: "UTC" };

function matches( pattern: string, path: string ): boolean {
	return globRegex( pattern ).test( path );
}

describe( "globRegex", () => {
	test( "matches the whole path, ignoring case", () => {
		expect( matches( "*.ico", "App.ICO" ) ).toBe( true );
		expect( matches( "*.ico", "assets/app.ico" ) ).toBe( false );
		expect( matches( "app", "app.ico" ) ).toBe( false );
	} );

	test( "matches any number of folders, none included, with a whole segment **", () => {
		for( const path of [ "a.ico", "x/a.ico", "x/y/z/a.ico" ] )
			expect( matches( "**/*.ico", path ) ).toBe( true );
		expect( matches( "src/**", "src/a/b.ts" ) ).toBe( true );
		expect( matches( "src/**/test/*.ts", "src/test/a.ts" ) ).toBe( true );
		expect( matches( "src/**/test/*.ts", "src/a/b/test/a.ts" ) ).toBe( true );
		expect( matches( "**", "anything/at/all" ) ).toBe( true );
	} );

	test( "keeps *, ? and classes within one folder", () => {
		expect( matches( "a*b", "a/b" ) ).toBe( false );
		expect( matches( "a?b", "a/b" ) ).toBe( false );
		expect( matches( "a?b", "axb" ) ).toBe( true );
		expect( matches( "a[!x]b", "a/b" ) ).toBe( false );
		expect( matches( "a[!x]b", "ayb" ) ).toBe( true );
		expect( matches( "file[0-9].md", "file7.md" ) ).toBe( true );
		expect( matches( "file[]x].md", "file].md" ) ).toBe( true );
	} );

	test( "matches alternatives, and literal characters", () => {
		expect( matches( "src/*.{ts,js}", "src/a.js" ) ).toBe( true );
		expect( matches( "src/*.{ts,js}", "src/a.css" ) ).toBe( false );
		expect( matches( "a+b (1).md", "a+b (1).md" ) ).toBe( true );
		expect( matches( "a\\*b", "a*b" ) ).toBe( true );
		expect( matches( "a\\*b", "axb" ) ).toBe( false );
		expect( matches( "/docs/*.md", "docs/a.md" ) ).toBe( true );
	} );

	test( "refuses an empty or unbalanced pattern", () => {
		expect( () => globRegex( " " ) ).toThrow( /empty/ );
		expect( () => globRegex( "a[bc" ) ).toThrow( /"\["/ );
		expect( () => globRegex( "a{b,c" ) ).toThrow( /"\{"/ );
	} );
} );

describe( "results", () => {
	const paths = Array.from( { length: 2050 }, ( _, i ) => `icons/i${String( i ).padStart( 4, "0" )}.ico` );
	const results: RepositoryMatches[] = [
		{ repository: "owner/a", matches: pathMatches( [ "x.md", "b.ico", "a.ico" ], "**/*.ico" ) },
		{ repository: "owner/b", matches: pathMatches( [ "x.md" ], "**/*.ico" ) },
		{ repository: "owner/c", matches: pathMatches( paths, "**/*.ico" ) },
		{ repository: "owner/d", matches: { total: 0, paths: [], error: "There is no repository." } }
	];

	test( "lists the paths by repository, at most 2,000, and names the repositories not searched", () => {
		const text = findByNameResult( results, true );
		expect( text ).toMatch( /^TRUNCATED: there are 2052 matching files in 2 repositories, but only the first 2000 paths, from 2 repositories, are shown\./ );
		expect( text ).toContain( "=== repository: owner/a\na.ico\nb.ico\n\n=== repository: owner/c\nicons/i0000.ico\n" );
		expect( text ).toContain( "icons/i1997.ico\n\n=== not searched:\nowner/d: There is no repository." );
		expect( text ).not.toContain( "i1998" );
		expect( text ).not.toContain( "owner/b" );
	} );

	test( "counts the files of each repository", () => {
		expect( countByNameResult( results, true ) ).toBe( "2052 matching files in 2 repositories, of 3 repositories searched.\n" +
			"owner/a: 2\nowner/c: 2050\n\n=== not searched:\nowner/d: There is no repository." );
	} );

	test( "lists the paths of one repository without grouping, and fails its failure", () => {
		expect( findByNameResult( [ results[0]! ], false ) ).toBe( "a.ico\nb.ico" );
		expect( findByNameResult( [ results[1]! ], false ) ).toBe( "Nothing found." );
		expect( countByNameResult( [ results[0]! ], false ) ).toBe( "2 matching files." );
		expect( () => findByNameResult( [ results[3]! ], false ) ).toThrow( /no repository/ );
	} );
} );

describe( "find_by_name", () => {
	function json( status: number, body: unknown ): Response {
		return new Response( JSON.stringify( body ), { status, headers: { "Content-Type": "application/json" } } );
	}
	const repositoryList = [ "owner/app", "owner/web-mcp", "owner/empty", "owner/gone" ].map( name =>
		( { full_name: name, private: true, description: null, default_branch: "master", pushed_at: null, archived: false, fork: false } ) );
	const trees: Record<string, string[]> = { app: [ "Assets/app.ico", "README.md" ], "web-mcp": [ "favicon.ico" ] };
	const requested: string[] = [];
	const fetcher: Fetcher = async input => {
		const url = new URL( input );
		requested.push( url.pathname );
		if( url.pathname === "/user/repos" )
			return json( 200, repositoryList );
		const match = /^\/repos\/owner\/([^/]+)(\/.*)?$/.exec( url.pathname );
		const name = match?.[1] ?? "";
		const rest = match?.[2] ?? "";
		if( name === "gone" )
			return json( 404, { message: "Not Found" } );
		if( rest === "" )
			return json( 200, { default_branch: "master" } );
		if( rest === "/git/ref/heads/master" )
			return name === "empty" ? json( 409, { message: "Git Repository is empty." } ) : json( 200, { object: { sha: `c-${name}` } } );
		if( rest === `/git/trees/c-${name}` )
			return json( 200, { sha: "t", truncated: false, tree: [
				{ path: "Assets", mode: "040000", type: "tree", sha: "d" },
				...( trees[name] ?? [] ).map( path => ( { path, mode: "100644", type: "blob", sha: "s", size: 1 } ) )
			] } );
		throw new Error( `Unexpected request: ${input}` );
	};

	test( "searches every repository that the token reaches when no repository is given", async () => {
		const result = await dispatch( createActions( "token", fetcher, undefined, settings ), "find_by_name", { pattern: "**/*.ico" } );
		expect( result.content[0]?.text ).toBe( "=== repository: owner/app\nAssets/app.ico\n\n" +
			"=== repository: owner/web-mcp\nfavicon.ico\n\n" +
			"=== not searched:\nowner/gone: There is no repository \"owner/gone\", or this server has no access to it." );
	} );

	test( "searches the repositories whose names match a pattern", async () => {
		const result = await dispatch( createActions( "token", fetcher, undefined, settings ), "count_by_name",
			{ pattern: "**/*.ico", repository: "*MCP*" } );
		expect( result.content[0]?.text ).toBe( "1 matching file in 1 repository, of 1 repository searched.\nowner/web-mcp: 1" );
	} );

	test( "searches one repository without listing the others", async () => {
		requested.length = 0;
		const result = await dispatch( createActions( "token", fetcher, undefined, settings ), "find_by_name",
			{ pattern: "*.md", repository: "owner/app" } );
		expect( result.content[0]?.text ).toBe( "README.md" );
		expect( requested ).not.toContain( "/user/repos" );
	} );

	test( "refuses a repository pattern that matches nothing", async () => {
		const result = await dispatch( createActions( "token", fetcher, undefined, settings ), "find_by_name",
			{ pattern: "*", repository: "nothing*" } );
		expect( result.isError ).toBe( true );
		expect( result.content[0]?.text ).toContain( "No repository that the token of the server reaches matches" );
	} );
} );
