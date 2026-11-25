import { describe, expect, test } from "vitest";
import { countResult, isSearchable, maximumMatchCount, searchResult } from "../src/search.ts";

describe( "search", () => {
	test( "returns matching lines by file, ignoring case, with a space also matching %20", () => {
		const texts = new Map( [
			[ "b.md", "one\n[inv](Team%20Notes.md)\r\nthree team notes" ],
			[ "a.md", "nothing here" ]
		] );
		expect( searchResult( texts, "Team Notes" ) ).toBe( "b.md\n  2: [inv](Team%20Notes.md)\n  3: three team notes" );
	} );

	test( "treats the phrase as plain text, not a pattern", () => {
		expect( searchResult( new Map( [ [ "a.md", "a+b (c)" ] ] ), "+b (c" ) ).toBe( "a.md\n  1: a+b (c)" );
		expect( searchResult( new Map( [ [ "a.md", "abc" ] ] ), "a.c" ) ).toBe( "Nothing found." );
	} );

	test( "cuts a long line down to the part around the match", () => {
		const line = "x".repeat( 500 ) + "needle" + "y".repeat( 500 );
		const result = searchResult( new Map( [ [ "a.md", line ] ] ), "needle" );
		expect( result ).toMatch( /^a\.md\n {2}1: …x+needley+…$/ );
		expect( result.length ).toBeLessThan( 330 );
	} );

	test( "says at the top when it cuts the result short, with the totals", () => {
		const text = Array.from( { length: maximumMatchCount + 5 }, () => "hit" ).join( "\n" );
		const result = searchResult( new Map( [ [ "a.md", text ], [ "b.md", "hit" ] ] ), "hit" );
		expect( result ).toMatch( new RegExp( `^TRUNCATED: there are ${maximumMatchCount + 6} matching lines in 2 files, ` +
			`but only the first ${maximumMatchCount} lines, from 1 file, are shown\\.` ) );
		expect( result ).not.toContain( "b.md" );
		expect( result.split( "\n" ).filter( line => line.startsWith( "  " ) ) ).toHaveLength( maximumMatchCount );
	} );

	test( "has no notice when everything is shown", () => {
		expect( searchResult( new Map( [ [ "a.md", "hit" ] ] ), "hit" ) ).not.toContain( "TRUNCATED" );
	} );

	test( "counts matching lines and files beyond the limit of search", () => {
		const text = Array.from( { length: maximumMatchCount + 5 }, () => "hit" ).join( "\n" );
		const texts = new Map( [ [ "a.md", text ], [ "b.md", "hit\nmiss\nHIT" ], [ "c.md", "miss" ] ] );
		expect( countResult( texts, "hit" ) ).toBe( `${maximumMatchCount + 7} matching lines in 2 files.` );
		expect( countResult( new Map( [ [ "a.md", "hit" ] ] ), "hit" ) ).toBe( "1 matching line in 1 file." );
		expect( countResult( texts, "nothing" ) ).toBe( "0 matching lines in 0 files." );
	} );

	test( "reads only text files", () => {
		expect( [ "a.md", "x/.gitignore", "s.ps1", "p.png", "d.svg", "noextension" ].map( isSearchable ) )
			.toEqual( [ true, true, true, false, false, false ] );
	} );
} );
