import { describe, expect, test } from "vitest";
import { ToolFailure } from "../src/failure.ts";
import { appFromClientName, commitFromMessage, repositoryPathFromUserPath, textWithInsertion, textWithReplacement } from "../src/text.ts";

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

describe( "appFromClientName", () => {
	test( "maps the known clients", () => {
		expect( appFromClientName( "claude.code" ) ).toEqual( { name: "Claude Code", email: "claude.code@example.com" } );
		expect( appFromClientName( "voice.claude" ) ).toEqual( { name: "Voice Claude", email: "voice.claude@example.com" } );
	} );
	test( "matches a known client regardless of case", () => {
		expect( appFromClientName( "Claude.Code" ) ).toEqual( { name: "Claude Code", email: "claude.code@example.com" } );
	} );
	test( "treats a client that is not in the table as unknown", () => {
		expect( appFromClientName( "Claude" ) ).toEqual( { name: "Claude", email: "claude@example.com" } );
	} );
	test( "makes an address for an unknown client", () => {
		expect( appFromClientName( "Gemini CLI" ) ).toEqual( { name: "Gemini CLI", email: "gemini-cli@example.com" } );
	} );
	test( "credits a client without a name as Unknown", () => {
		expect( appFromClientName( undefined ) ).toEqual( { name: "Unknown", email: "unknown@example.com" } );
		expect( appFromClientName( "  " ) ).toEqual( { name: "Unknown", email: "unknown@example.com" } );
	} );
	test( "strips characters that would break the trailer", () => {
		expect( appFromClientName( "Evil <x@y>\nCo-Authored-By: z" ) ).toEqual( { name: "Evil x@y Co-Authored-By: z", email: "evil-x-y-co-authored-by-z@example.com" } );
	} );
} );

describe( "commitFromMessage", () => {
	test( "makes the app the author and ends the message with the trailer", () => {
		expect( commitFromMessage( "Add a line to the notes", "voice.claude" ) ).toEqual( {
			message: "Add a line to the notes\n\nCo-Authored-By: Voice Claude <voice.claude@example.com>\n",
			author: { name: "Voice Claude", email: "voice.claude@example.com" }
		} );
	} );
	test( "refuses an empty message", () => {
		expect( () => commitFromMessage( " ", "voice.claude" ) ).toThrow( ToolFailure );
	} );
} );
