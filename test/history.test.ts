import { describe, expect, test } from "vitest";
import { ToolFailure } from "../src/failure.ts";
import type { Commit } from "../src/github.ts";
import { commitDetail, commitListing, contributorFromCommit, maximumDiffLength, readableDateFromIsoDate } from "../src/history.ts";

function commit( message: string, files: Commit["files"] = [] ): Commit {
	return { id: "a1b2c3d4e5f6", date: "2026-11-20T13:22:00Z", authorName: "John Smith", message, files };
}

describe( "readableDateFromIsoDate", () => {
	test( "shows UTC", () => {
		expect( readableDateFromIsoDate( "2026-11-20T13:22:00Z", "UTC" ) ).toBe( "2026-11-20 13:22 UTC" );
	} );
	test( "shows winter time", () => {
		expect( readableDateFromIsoDate( "2026-11-20T13:22:00Z", "Europe/Amsterdam" ) ).toBe( "2026-11-20 14:22 CET" );
	} );
	test( "shows summer time", () => {
		expect( readableDateFromIsoDate( "2026-07-01T23:05:00Z", "Europe/Amsterdam" ) ).toBe( "2026-07-02 01:05 CEST" );
	} );
} );

describe( "contributorFromCommit", () => {
	test( "names the co-author", () => {
		expect( contributorFromCommit( commit( "Add eggs\n\nCo-Authored-By: Claude.ai <claude.ai@example.com>\n" ) ) ).toBe( "Claude.ai" );
	} );
	test( "names every co-author", () => {
		expect( contributorFromCommit( commit( "X\n\nCo-authored-by: A <a@x>\nCo-Authored-By: B C <b@x>" ) ) ).toBe( "A, B C" );
	} );
	test( "falls back to the author", () => {
		expect( contributorFromCommit( commit( "Fix a typo" ) ) ).toBe( "John Smith" );
	} );
} );

describe( "commitListing", () => {
	test( "shows each commit with its files", () => {
		const listed = commit( "Move the list\n\nWhy.\n\nCo-Authored-By: Claude.ai <claude.ai@example.com>\n", [
			{ path: "New.md", previousPath: "Old.md", status: "renamed", patch: undefined },
			{ path: "Gone.md", previousPath: undefined, status: "removed", patch: "-x" }
		] );
		expect( commitListing( [ listed ], "UTC" ) ).toBe(
			"a1b2c3d, 2026-11-20 13:22 UTC, Claude.ai: Move the list\n" +
			"    moved: Old.md → New.md\n" +
			"    deleted: Gone.md" );
	} );
} );

describe( "commitDetail", () => {
	const detailed = commit( "Change two files\n\nCo-Authored-By: Claude.ai <claude.ai@example.com>\n", [
		{ path: "docs/a.md", previousPath: undefined, status: "modified", patch: "@@ -1 +1 @@\n-a\n+b" },
		{ path: "b.png", previousPath: undefined, status: "added", patch: undefined }
	] );

	test( "shows the message and every diff", () => {
		expect( commitDetail( detailed, undefined, "UTC" ) ).toBe(
			"a1b2c3d, 2026-11-20 13:22 UTC, Claude.ai\n\n" +
			"Change two files\n\n" +
			"changed: docs/a.md\n@@ -1 +1 @@\n-a\n+b\n\n" +
			"added: b.png\n(GitHub gives no diff for this file, e.g. because it is binary or huge.)" );
	} );
	test( "shows only the files under the path", () => {
		const text = commitDetail( detailed, "docs", "UTC" );
		expect( text ).toContain( "changed: docs/a.md" );
		expect( text ).not.toContain( "b.png" );
	} );
	test( "refuses a path that the commit did not touch", () => {
		expect( () => commitDetail( detailed, "Other.md", "UTC" ) ).toThrow( ToolFailure );
	} );
	test( "cuts a long diff at a line end", () => {
		const longPatch = Array.from( { length: 2000 }, ( _, index ) => `+line ${index}` ).join( "\n" );
		const text = commitDetail( commit( "Big", [ { path: "a.md", previousPath: undefined, status: "added", patch: longPatch } ] ), undefined, "UTC" );
		expect( text ).toMatch( /\n\n\(Cut short here: the whole diff is \d+ characters\. Pass a path to see one file at a time\.\)$/ );
		expect( text.indexOf( "\n\n(Cut short" ) ).toBeLessThanOrEqual( maximumDiffLength );
	} );
} );
