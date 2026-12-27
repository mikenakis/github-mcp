import { describe, expect, test } from "vitest";
import { countFilesResult, fieldQueryProblem, findFiles, findFilesResult, type FieldCondition, type SortKey } from "../src/field-search.ts";
import { maximumPathMatchCount } from "../src/search.ts";

function item( assignee: string, tags: string[], due: string, priority: string, completed = "" ): string {
	return [ "---", `priority: ${priority}`, "tags:", ...tags.map( tag => `  - ${tag}` ), `assignee: ${assignee}`, `due: ${due}`,
		`completed: ${completed}`, "---", "# Title", "", "Some text." ].join( "\r\n" );
}

const texts = new Map( [
	[ "docs/b.md", item( "John Smith", [ "health" ], "2026-12-01", "504" ) ],
	[ "docs/a.md", item( "John Smith", [ "project", "reminder" ], "2027-01-02", "3690" ) ],
	[ "docs/c.md", item( "John Smith", [ "errands" ], "", "10" ) ],
	[ "docs/d.md", item( "john smith", [ "health" ], "2026-12-03", "abc", "2026-12-02" ) ],
	[ "docs/e.md", item( "Claude Code", [], "", "" ) ],
	[ "docs/f.txt", "assignee = John Smith\nnote: plain" ]
] );

function condition( field: string, test: FieldCondition["test"], value?: string,
	options: Partial<FieldCondition> = {} ): FieldCondition {
	return { field, divider: ":", list: false, caseInsensitive: false, test, value, numeric: false, not: false, ...options };
}

function sortKey( field: string, options: Partial<SortKey> = {} ): SortKey {
	return { field, divider: ":", numeric: false, descending: false, ...options };
}

function find( ...conditions: FieldCondition[] ): string[] {
	return findFiles( texts, { conditions, sort: [] } ).map( path => path.slice( "docs/".length ) );
}

describe( "findFiles", () => {
	test( "compares values as plain strings, with case unless told otherwise", () => {
		expect( find( condition( "assignee", "equals", "John Smith" ) ) ).toEqual( [ "a.md", "b.md", "c.md" ] );
		expect( find( condition( "assignee", "equals", "JOHN SMITH", { caseInsensitive: true } ) ) ).toEqual( [ "a.md", "b.md", "c.md", "d.md" ] );
		expect( find( condition( "ASSIGNEE", "equals", "john smith", { caseInsensitive: true } ) ) ).toHaveLength( 4 );
		expect( find( condition( "assignee", "not_equals", "John Smith" ) ) ).toEqual( [ "d.md", "e.md" ] );
		expect( find( condition( "due", "less", "2026-12-03" ) ) ).toEqual( [ "b.md" ] );
		expect( find( condition( "due", "less_or_equal", "2026-12-03" ) ) ).toEqual( [ "b.md", "d.md" ] );
		expect( find( condition( "due", "greater", "2026-12-03" ) ) ).toEqual( [ "a.md" ] );
		expect( find( condition( "due", "greater_or_equal", "2026-12-03" ) ) ).toEqual( [ "a.md", "d.md" ] );
		expect( find( condition( "assignee", "contains", "Code" ) ) ).toEqual( [ "e.md" ] );
	} );

	test( "treats a blank value as no value, and keeps files without the field under not", () => {
		expect( find( condition( "completed", "missing" ) ) ).toEqual( [ "a.md", "b.md", "c.md", "e.md", "f.txt" ] );
		expect( find( condition( "completed", "missing", undefined, { not: true } ) ) ).toEqual( [ "d.md" ] );
		expect( find( condition( "due", "greater", "2026-12-03", { not: true } ) ) )
			.toEqual( [ "b.md", "c.md", "d.md", "e.md", "f.txt" ] );
	} );

	test( "compares numbers as numbers when numeric, failing values that are not numbers", () => {
		expect( find( condition( "priority", "less", "4000" ) ) ).toEqual( [ "a.md", "c.md" ] );
		expect( find( condition( "priority", "less", "4000", { numeric: true } ) ) ).toEqual( [ "a.md", "b.md", "c.md" ] );
		expect( find( condition( "priority", "greater", "0", { numeric: true, not: true } ) ) ).toEqual( [ "d.md", "e.md", "f.txt" ] );
	} );

	test( "reads the items under a list field", () => {
		expect( find( condition( "tags", "equals", "reminder", { list: true } ) ) ).toEqual( [ "a.md" ] );
		expect( find( condition( "tags", "equals", "errands", { list: true, not: true } ) ) )
			.toEqual( [ "a.md", "b.md", "d.md", "e.md", "f.txt" ] );
		expect( find( condition( "tags", "missing", undefined, { list: true } ) ) ).toEqual( [ "e.md", "f.txt" ] );
	} );

	test( "matches values with a regular expression, ignoring case when told", () => {
		const nested = new Map( [
			[ "a.md", "tags:\n  - errands" ], [ "b.md", "tags:\n  - errands/kind/bank" ],
			[ "c.md", "tags:\n  - no-errands\n  - errandscart" ], [ "d.md", "tags:\n  - Errands" ]
		] );
		const matching = ( options: Partial<FieldCondition> ) =>
			findFiles( nested, { conditions: [ condition( "tags", "matches", "^errands(/|$)", { list: true, ...options } ) ], sort: [] } );
		expect( matching( {} ) ).toEqual( [ "a.md", "b.md" ] );
		expect( matching( { caseInsensitive: true } ) ).toEqual( [ "a.md", "b.md", "d.md" ] );
		expect( matching( { not: true } ) ).toEqual( [ "c.md", "d.md" ] );
		expect( find( condition( "due", "matches", "-12-" ) ) ).toEqual( [ "b.md", "d.md" ] );
	} );

	test( "reads any file, with any divider, and requires every condition", () => {
		expect( find( condition( "assignee", "equals", "John Smith", { divider: "=" } ) ) ).toEqual( [ "f.txt" ] );
		expect( find( condition( "note", "equals", "plain" ) ) ).toEqual( [ "f.txt" ] );
		expect( find( condition( "assignee", "equals", "John Smith" ), condition( "tags", "equals", "health", { list: true } ) ) )
			.toEqual( [ "b.md" ] );
		expect( find() ).toHaveLength( 6 );
	} );

	test( "sorts by the keys in turn, then by path, with files without a value at the end", () => {
		const sorted = ( ...sort: SortKey[] ) => findFiles( texts, { conditions: [], sort } ).map( path => path.slice( "docs/".length ) );
		expect( sorted( sortKey( "due" ) ) ).toEqual( [ "b.md", "d.md", "a.md", "c.md", "e.md", "f.txt" ] );
		expect( sorted( sortKey( "due", { descending: true } ) ) ).toEqual( [ "a.md", "d.md", "b.md", "c.md", "e.md", "f.txt" ] );
		expect( sorted( sortKey( "priority", { numeric: true } ) ) ).toEqual( [ "c.md", "b.md", "a.md", "d.md", "e.md", "f.txt" ] );
		expect( sorted( sortKey( "assignee" ), sortKey( "due", { descending: true } ) ) )
			.toEqual( [ "e.md", "a.md", "b.md", "c.md", "d.md", "f.txt" ] );
	} );
} );

describe( "results", () => {
	test( "lists the paths and counts them", () => {
		const query = { conditions: [ condition( "assignee", "equals", "John Smith" ) ], sort: [ sortKey( "due" ) ] };
		expect( findFilesResult( texts, query ) ).toBe( "3 files match.\n\ndocs/b.md\ndocs/a.md\ndocs/c.md" );
		expect( countFilesResult( texts, query ) ).toBe( "3 files match." );
		expect( findFilesResult( texts, { conditions: [ condition( "assignee", "equals", "nobody" ) ], sort: [] } ) ).toBe( "0 files match." );
	} );

	test( "says when it cuts the list short", () => {
		const many = new Map( Array.from( { length: maximumPathMatchCount + 1 }, ( _, i ) => [ `n${i}.md`, "" ] as [ string, string ] ) );
		const result = findFilesResult( many, { conditions: [], sort: [] } );
		expect( result ).toMatch( new RegExp( `^TRUNCATED: ${maximumPathMatchCount + 1} files match\\.` ) );
		expect( result.split( "\n" ).filter( line => line.endsWith( ".md" ) ) ).toHaveLength( maximumPathMatchCount );
	} );

	test( "names a condition that lacks a value, has one it does not take, or cannot be numeric", () => {
		const problem = ( ...conditions: FieldCondition[] ) => fieldQueryProblem( { conditions, sort: [] } );
		expect( problem( condition( "assignee", "equals" ) ) ).toContain( "needs a value" );
		expect( problem( condition( "assignee", "missing", "x" ) ) ).toContain( "takes no value" );
		expect( problem( condition( "assignee", "contains", "1", { numeric: true } ) ) ).toContain( "cannot be numeric" );
		expect( problem( condition( "priority", "less", "x", { numeric: true } ) ) ).toContain( "is not a number" );
		expect( problem( condition( "tags", "matches", "(", {} ) ) ).toContain( "not a valid regular expression" );
		expect( problem( condition( "tags", "matches", "1", { numeric: true } ) ) ).toContain( "cannot be numeric" );
		expect( problem( condition( "assignee", "missing" ), condition( "priority", "less", "5", { numeric: true } ) ) ).toBeUndefined();
	} );
} );
