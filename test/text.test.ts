import { describe, expect, test } from "vitest";
import { ToolFailure } from "../src/failure.ts";
import { coAuthorFromClientName, commitMessageWithTrailer, repositoryPathFromUserPath, textWithInsertion, textWithReplacement } from "../src/text.ts";

describe( "repositoryPathFromUserPath", () => {
	test( "keeps a plain relative path", () => {
		expect( repositoryPathFromUserPath( "docs/notes.md" ) ).toBe( "docs/notes.md" );
	} );
	test( "turns backslashes into slashes and drops outer slashes", () => {
		expect( repositoryPathFromUserPath( "/Claude\\Notes/" ) ).toBe( "Claude/Notes" );
	} );
	test.each( [ "", "a//b", "a/./b", "../a", "a/.." ] )( "refuses %j", path => {
		expect( () => repositoryPathFromUserPath( path ) ).toThrow( ToolFailure );
	} );
} );

describe( "textWithReplacement", () => {
	test( "replaces a passage that occurs once", () => {
		expect( textWithReplacement( "- milk\n- eggs\n", "list.md", "- eggs", "- bread" ) ).toBe( "- milk\n- bread\n" );
	} );
	test( "refuses a missing passage", () => {
		expect( () => textWithReplacement( "- milk\n", "list.md", "- eggs", "x" ) ).toThrow( /not found/ );
	} );
	test( "refuses a passage that occurs twice", () => {
		expect( () => textWithReplacement( "a b a", "list.md", "a", "x" ) ).toThrow( /occurs 2 times/ );
	} );
	test( "counts occurrences without overlapping", () => {
		expect( () => textWithReplacement( "aaa", "list.md", "aa", "x" ) ).not.toThrow();
	} );
} );

describe( "textWithInsertion", () => {
	test( "appends on a line of its own", () => {
		expect( textWithInsertion( "- milk", "list.md", undefined, "- eggs" ) ).toBe( "- milk\n- eggs\n" );
	} );
	test( "appends to a file that ends with a line break", () => {
		expect( textWithInsertion( "- milk\n", "list.md", undefined, "- eggs\n" ) ).toBe( "- milk\n- eggs\n" );
	} );
	test( "inserts right after the anchor", () => {
		expect( textWithInsertion( "# List\n- milk\n", "list.md", "# List\n", "- eggs\n" ) ).toBe( "# List\n- eggs\n- milk\n" );
	} );
	test( "refuses an anchor that occurs twice", () => {
		expect( () => textWithInsertion( "x x", "list.md", "x", "y" ) ).toThrow( ToolFailure );
	} );
} );

describe( "coAuthorFromClientName", () => {
	test( "maps the known clients", () => {
		expect( coAuthorFromClientName( "claude.code" ) ).toBe( "Claude Code <claude.code@example.com>" );
		expect( coAuthorFromClientName( "voice.claude" ) ).toBe( "Voice Claude <voice.claude@example.com>" );
	} );
	test( "matches a known client regardless of case", () => {
		expect( coAuthorFromClientName( "Claude.Code" ) ).toBe( "Claude Code <claude.code@example.com>" );
	} );
	test( "treats a client that is not in the table as unknown", () => {
		expect( coAuthorFromClientName( "Claude" ) ).toBe( "Claude <claude@example.com>" );
	} );
	test( "makes an address for an unknown client", () => {
		expect( coAuthorFromClientName( "Gemini CLI" ) ).toBe( "Gemini CLI <gemini-cli@example.com>" );
	} );
	test( "credits a client without a name as Unknown", () => {
		expect( coAuthorFromClientName( undefined ) ).toBe( "Unknown <unknown@example.com>" );
		expect( coAuthorFromClientName( "  " ) ).toBe( "Unknown <unknown@example.com>" );
	} );
	test( "strips characters that would break the trailer", () => {
		expect( coAuthorFromClientName( "Evil <x@y>\nCo-Authored-By: z" ) ).toBe( "Evil x@y Co-Authored-By: z <evil-x-y-co-authored-by-z@example.com>" );
	} );
} );

describe( "commitMessageWithTrailer", () => {
	test( "ends the message with the trailer", () => {
		expect( commitMessageWithTrailer( "Add a line to the notes", "voice.claude" ) )
			.toBe( "Add a line to the notes\n\nCo-Authored-By: Voice Claude <voice.claude@example.com>\n" );
	} );
	test( "refuses an empty message", () => {
		expect( () => commitMessageWithTrailer( " ", "voice.claude" ) ).toThrow( ToolFailure );
	} );
} );
