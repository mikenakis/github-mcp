import { describe, expect, test } from "vitest";
import { conditionsProblem, noteQueryResult, parseFrontMatter, type FrontMatter } from "../src/front-matter.ts";
import { maximumMatchCount } from "../src/search.ts";

function note( assignee: string, tags: string[], finished: string ): string {
	return [ "---", "priority: 10", "tags:", ...tags.map( tag => `  - ${tag}` ), `assignee: ${assignee}`, "created: 2026-11-14",
		`finished: ${finished}`, "---", "# Title", "", "assignee: not front matter" ].join( "\n" );
}

describe( "parseFrontMatter", () => {
	test( "reads lists, empty fields and dates as text", () => {
		expect( parseFrontMatter( note( "", [ "project", "claude" ], "2026-11-20" ) ) ).toEqual( {
			priority: [ "10" ], tags: [ "project", "claude" ], assignee: [], created: [ "2026-11-14" ], finished: [ "2026-11-20" ]
		} );
	} );

	test( "reads inline lists, CRLF line ends and a byte order mark, and keys in lower case", () => {
		expect( parseFrontMatter( "﻿---\r\nTags: [a, b]\r\n---\r\ntext" ) ).toEqual( { tags: [ "a", "b" ] } );
	} );

	test( "finds none without a leading block, or with YAML that is not a mapping or does not parse", () => {
		expect( parseFrontMatter( "# Title\n---\na: 1\n---" ) ).toBeUndefined();
		expect( parseFrontMatter( "---\n- a\n---\n" ) ).toBeUndefined();
		expect( parseFrontMatter( "---\na: [\n---\n" ) ).toBeUndefined();
		expect( parseFrontMatter( "---\n\n---\n" ) ).toEqual( {} );
	} );
} );

describe( "noteQueryResult", () => {
	const notes = new Map<string, FrontMatter | undefined>( [
		[ "docs/b.md", parseFrontMatter( note( "John Smith", [ "health" ], "" ) ) ],
		[ "docs/a.md", parseFrontMatter( note( "john smith", [ "project" ], "" ) ) ],
		[ "docs/c.md", parseFrontMatter( note( "John Smith", [ "errands/kind/bank" ], "" ) ) ],
		[ "docs/d.md", parseFrontMatter( note( "John Smith", [ "health" ], "2026-11-20" ) ) ],
		[ "docs/e.md", parseFrontMatter( note( "Claude Code", [ "health" ], "" ) ) ],
		[ "docs/f.md", parseFrontMatter( note( "", [], "" ) ) ],
		[ "docs/g.md", undefined ]
	] );
	const johnOpen = [
		{ field: "Assignee", test: "equals", value: "John Smith " },
		{ field: "tags", test: "not_equals", value: "#errands" },
		{ field: "finished", test: "empty" }
	] as const;

	test( "lists the notes that meet every condition, in order, with the fields asked for", () => {
		expect( noteQueryResult( notes, { conditions: johnOpen, fields: [ "assignee", "tags" ], countOnly: false } ) ).toBe(
			"2 notes match.\n\ndocs/a.md | assignee: john smith | tags: project\ndocs/b.md | assignee: John Smith | tags: health" );
	} );

	test( "counts only, when asked", () => {
		expect( noteQueryResult( notes, { conditions: johnOpen, fields: [], countOnly: true } ) ).toBe( "2 notes match." );
	} );

	test( "tests empty, not_empty, contains and not_contains, and leaves out notes without front matter", () => {
		const count = ( conditions: Parameters<typeof noteQueryResult>[1]["conditions"] ) =>
			noteQueryResult( notes, { conditions, fields: [], countOnly: true } );
		expect( count( [ { field: "assignee", test: "empty" } ] ) ).toBe( "1 note matches." );
		expect( count( [ { field: "missing", test: "empty" } ] ) ).toBe( "6 notes match." );
		expect( count( [ { field: "assignee", test: "not_empty" } ] ) ).toBe( "5 notes match." );
		expect( count( [ { field: "tags", test: "contains", value: "kind/" } ] ) ).toBe( "1 note matches." );
		expect( count( [ { field: "assignee", test: "not_contains", value: "claude" } ] ) ).toBe( "5 notes match." );
		expect( count( [] ) ).toBe( "6 notes match." );
	} );

	test( "says when it cuts the list short", () => {
		const many = new Map( Array.from( { length: maximumMatchCount + 1 }, ( _, i ) => [ `n${i}.md`, {} ] as [ string, FrontMatter ] ) );
		const result = noteQueryResult( many, { conditions: [], fields: [], countOnly: false } );
		expect( result ).toMatch( new RegExp( `^TRUNCATED: ${maximumMatchCount + 1} notes match\\.` ) );
		expect( result.split( "\n" ).filter( line => line.endsWith( ".md" ) ) ).toHaveLength( maximumMatchCount );
	} );

	test( "names a condition that lacks a value, or has one it does not take", () => {
		expect( conditionsProblem( [ { field: "assignee", test: "equals" } ] ) ).toContain( "needs a value" );
		expect( conditionsProblem( [ { field: "assignee", test: "empty", value: "x" } ] ) ).toContain( "takes no value" );
		expect( conditionsProblem( [ { field: "assignee", test: "empty" } ] ) ).toBeUndefined();
	} );
} );
