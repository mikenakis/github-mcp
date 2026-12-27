import { describe, expect, test } from "vitest";
import { countResult, isSearchable, maximumLineLength, maximumLineMatchCount, searchResult, type LineQuery } from "../src/search.ts";

function phrase( text: string ): LineQuery {
	return { phrases: [ text ], excluded: [] };
}

describe( "search", () => {
	test( "returns matching lines by file, ignoring case, with a space also matching %20", () => {
		const texts = new Map( [
			[ "b.md", "one\n[inv](Team%20Notes.md)\r\nthree team notes" ],
			[ "a.md", "nothing here" ]
		] );
		expect( searchResult( texts, phrase( "Team Notes" ) ) ).toBe( "b.md\n  2: [inv](Team%20Notes.md)\n  3: three team notes" );
	} );

	test( "treats the phrase as plain text, not a pattern", () => {
		expect( searchResult( new Map( [ [ "a.md", "a+b (c)" ] ] ), phrase( "+b (c" ) ) ).toBe( "a.md\n  1: a+b (c)" );
		expect( searchResult( new Map( [ [ "a.md", "abc" ] ] ), phrase( "a.c" ) ) ).toBe( "Nothing found." );
	} );

	test( "finds only lines with every phrase and none of the excluded ones", () => {
		const text = [
			"| A | 1 | #health | John Smith | budding |",
			"| B | 2 | #errands | John Smith | budding |",
			"| C | 3 | #health | John Smith | archived |",
			"| D | 4 | #health | Claude Code | budding |",
			"| John Smith | 5 | #x | | budding |"
		].join( "\n" );
		const texts = new Map( [ [ "a.md", text ], [ "b.md", "John Smith elsewhere" ] ] );
		const query = { phrases: [ "| John Smith |", "budding" ], excluded: [ "#ERRANDS", "| archived |" ] };
		expect( searchResult( texts, query ) ).toBe( "a.md\n  1: | A | 1 | #health | John Smith | budding |\n" +
			"  5: | John Smith | 5 | #x | | budding |" );
		expect( countResult( texts, query ) ).toBe( "2 matching lines in 1 file." );
	} );

	test( "leaves out a file whose phrases are on different lines", () => {
		expect( searchResult( new Map( [ [ "a.md", "one\ntwo" ] ] ), { phrases: [ "one", "two" ], excluded: [] } ) )
			.toBe( "Nothing found." );
	} );

	test( "cuts a long line down to the part around the match", () => {
		const line = "x".repeat( maximumLineLength ) + "needle" + "y".repeat( maximumLineLength );
		const result = searchResult( new Map( [ [ "a.md", line ] ] ), phrase( "needle" ) );
		expect( result ).toMatch( /^a\.md\n {2}1: …x+needley+…$/ );
		expect( result.length ).toBeLessThan( maximumLineLength + 30 );
	} );

	test( "says at the top when it cuts the result short, with the totals", () => {
		const text = Array.from( { length: maximumLineMatchCount + 5 }, () => "hit" ).join( "\n" );
		const result = searchResult( new Map( [ [ "a.md", text ], [ "b.md", "hit" ] ] ), phrase( "hit" ) );
		expect( result ).toMatch( new RegExp( `^TRUNCATED: there are ${maximumLineMatchCount + 6} matching lines in 2 files, ` +
			`but only the first ${maximumLineMatchCount} lines, from 1 file, are shown\\.` ) );
		expect( result ).not.toContain( "b.md" );
		expect( result.split( "\n" ).filter( line => line.startsWith( "  " ) ) ).toHaveLength( maximumLineMatchCount );
	} );

	test( "has no notice when everything is shown", () => {
		expect( searchResult( new Map( [ [ "a.md", "hit" ] ] ), phrase( "hit" ) ) ).not.toContain( "TRUNCATED" );
	} );

	test( "counts matching lines and files beyond the limit of search", () => {
		const text = Array.from( { length: maximumLineMatchCount + 5 }, () => "hit" ).join( "\n" );
		const texts = new Map( [ [ "a.md", text ], [ "b.md", "hit\nmiss\nHIT" ], [ "c.md", "miss" ] ] );
		expect( countResult( texts, phrase( "hit" ) ) ).toBe( `${maximumLineMatchCount + 7} matching lines in 2 files.` );
		expect( countResult( new Map( [ [ "a.md", "hit" ] ] ), phrase( "hit" ) ) ).toBe( "1 matching line in 1 file." );
		expect( countResult( texts, phrase( "nothing" ) ) ).toBe( "0 matching lines in 0 files." );
	} );

	test( "reads only text files", () => {
		expect( [ "a.md", "x/.gitignore", "s.ps1", "p.png", "d.svg", "noextension" ].map( isSearchable ) )
			.toEqual( [ true, true, true, false, false, false ] );
	} );
} );
