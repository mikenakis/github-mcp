import { describe, expect, test } from "vitest";
import { isSearchable, maximumMatchCount, searchResult } from "../src/search.ts";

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

	test( "counts the matches beyond the limit instead of showing them", () => {
		const text = Array.from( { length: maximumMatchCount + 5 }, () => "hit" ).join( "\n" );
		const result = searchResult( new Map( [ [ "a.md", text ], [ "b.md", "hit" ] ] ), "hit" );
		expect( result ).toContain( "6 more matching lines are not shown, 1 of the files with them not listed" );
	} );

	test( "reads only text files", () => {
		expect( [ "a.md", "x/.gitignore", "s.ps1", "p.png", "d.svg", "noextension" ].map( isSearchable ) )
			.toEqual( [ true, true, true, false, false, false ] );
	} );
} );
