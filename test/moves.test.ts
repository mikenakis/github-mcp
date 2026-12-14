import { describe, expect, test } from "vitest";
import { plannedRelocations } from "../src/moves.ts";

const paths = [ "docs/a.md", "docs/b.md", "docs/sub/c.md", "notes/d.md", "e.md" ];

describe( "plannedRelocations", () => {
	test( "moves a file", () => {
		expect( plannedRelocations( paths, [ { from: "e.md", to: "notes/e.md" } ] ) ).toEqual( [ { from: "e.md", to: "notes/e.md" } ] );
	} );

	test( "moves a folder with everything in it", () => {
		expect( plannedRelocations( paths, [ { from: "docs", to: "archive/docs" } ] ) ).toEqual( [
			{ from: "docs/a.md", to: "archive/docs/a.md" },
			{ from: "docs/b.md", to: "archive/docs/b.md" },
			{ from: "docs/sub/c.md", to: "archive/docs/sub/c.md" }
		] );
	} );

	test( "spells the source as in the repository", () => {
		expect( plannedRelocations( paths, [ { from: "DOCS/sub", to: "sub" } ] ) ).toEqual( [ { from: "docs/sub/c.md", to: "sub/c.md" } ] );
	} );

	test( "swaps two files", () => {
		expect( plannedRelocations( paths, [ { from: "docs/a.md", to: "docs/b.md" }, { from: "docs/b.md", to: "docs/a.md" } ] ) )
			.toEqual( [ { from: "docs/a.md", to: "docs/b.md" }, { from: "docs/b.md", to: "docs/a.md" } ] );
	} );

	test( "refuses a missing source", () => {
		expect( () => plannedRelocations( paths, [ { from: "x.md", to: "y.md" } ] ) ).toThrow( "There is no file or folder \"x.md\"." );
	} );

	test( "refuses an existing destination, ignoring case", () => {
		expect( () => plannedRelocations( paths, [ { from: "e.md", to: "Notes/D.md" } ] ) ).toThrow( "already exists" );
	} );

	test( "refuses a move into itself", () => {
		expect( () => plannedRelocations( paths, [ { from: "docs", to: "docs/sub/docs" } ] ) ).toThrow( "cannot be moved into itself" );
	} );

	test( "refuses overlapping moves", () => {
		expect( () => plannedRelocations( paths, [ { from: "docs", to: "x" }, { from: "docs/a.md", to: "a.md" } ] ) ).toThrow( "overlap" );
	} );

	test( "refuses a path that would be both a file and a folder", () => {
		expect( () => plannedRelocations( paths, [ { from: "e.md", to: "docs/a.md/e.md" } ] ) ).toThrow( "both a file and a folder" );
		expect( () => plannedRelocations( paths, [ { from: "e.md", to: "docs" } ] ) ).toThrow( "both a file and a folder" );
	} );
} );
