import { describe, expect, test } from "vitest";
import { ToolFailure } from "../src/failure.ts";
import type { Commit } from "../src/github.ts";
import { commitDetail, commitListing, contributorFromCommit, readableDateFromIsoDate } from "../src/history.ts";

function commit( message: string, files: Commit["files"] = [] ): Commit {
	return { id: "a1b2c3d4e5f6", date: "2026-11-20T13:22:00Z", authorName: "John Smith", message, files, hasMoreFiles: false };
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
	test( "says when a commit has more files", () => {
		expect( commitListing( [ { ...commit( "Many" ), hasMoreFiles: true } ], "UTC" ) ).toBe(
			"a1b2c3d, 2026-11-20 13:22 UTC, John Smith: Many\n    (more files: show_commit lists them, page by page)" );
	} );
} );

describe( "commitDetail", () => {
	const detailed = commit( "Change two files\n\nCo-Authored-By: Claude.ai <claude.ai@example.com>\n", [
		{ path: "docs/a.md", previousPath: undefined, status: "modified", patch: "@@ -1 +1 @@\n-a\n+b" },
		{ path: "b.png", previousPath: undefined, status: "added", patch: undefined }
	] );

	test( "shows the message and every diff", () => {
		expect( commitDetail( detailed, undefined, 1, "UTC" ) ).toBe(
			"a1b2c3d, 2026-11-20 13:22 UTC, Claude.ai\n\n" +
			"Change two files\n\n" +
			"changed: docs/a.md\n@@ -1 +1 @@\n-a\n+b\n\n" +
			"added: b.png\n(GitHub gives no diff for this file, e.g. because it is binary or huge.)" );
	} );
	test( "shows only the files under the path", () => {
		const text = commitDetail( detailed, "docs", 1, "UTC" );
		expect( text ).toContain( "changed: docs/a.md" );
		expect( text ).not.toContain( "b.png" );
	} );
	test( "refuses a path that the commit did not touch", () => {
		expect( () => commitDetail( detailed, "Other.md", 1, "UTC" ) ).toThrow( ToolFailure );
	} );
	test( "names the next page of the files, and does not refuse a path that a later page may have", () => {
		const text = commitDetail( { ...detailed, hasMoreFiles: true }, "Other.md", 2, "UTC" );
		expect( text ).toMatch( /^MORE: the commit has more files than page 2 of its files holds; page 3 shows the next ones\./ );
		expect( text ).toContain( "(No files under \"Other.md\" on page 2 of the files of this commit.)" );
	} );
	test( "shows a long diff whole", () => {
		const longPatch = Array.from( { length: 2000 }, ( _, index ) => `+line ${index}` ).join( "\n" );
		const text = commitDetail( commit( "Big", [ { path: "a.md", previousPath: undefined, status: "added", patch: longPatch } ] ), undefined, 1, "UTC" );
		expect( text.endsWith( `added: a.md\n${longPatch}` ) ).toBe( true );
	} );
} );
