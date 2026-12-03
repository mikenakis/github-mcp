import { describe, expect, test } from "vitest";
import { ToolFailure } from "../src/failure.ts";
import { FileSet, isNote, parseLinks, planMoves, Vaults, type Move } from "../src/links.ts";

function plan( files: Record<string, string>, moves: Move[], otherPaths: string[] = [] ) {
	const paths = [ ...Object.keys( files ), ...otherPaths ];
	const notes = new Map( Object.entries( files ).filter( ( [ path ] ) => isNote( path ) ) );
	return planMoves( paths, notes, moves );
}

describe( "parseLinks", () => {
	test( "finds Markdown, reference, HTML and wiki links, skipping code and web addresses", () => {
		const files = new FileSet( [ "a.md", "docs/My Note.md", "img/x.png" ] );
		const text = [
			"[one](docs/My%20Note.md#part) [web](https://example.com) [anchor](#top)",
			"`[code](a.md)`",
			"```",
			"[fenced](a.md)",
			"```",
			"[ref]: <docs/My%20Note.md>",
			"<img src=\"img/x.png\"> [[My Note|alias]] [[missing]]"
		].join( "\n" );
		const links = parseLinks( "index.md", text, files );
		expect( links.map( link => [ link.kind, link.target, link.resolved, link.line ] ) ).toEqual( [
			[ "markdown", "docs/My%20Note.md#part", "docs/My Note.md", 1 ],
			[ "markdown", "<docs/My%20Note.md>", "docs/My Note.md", 6 ],
			[ "html", "img/x.png", "img/x.png", 7 ],
			[ "wiki", "My Note", "docs/My Note.md", 7 ],
			[ "wiki", "missing", undefined, 7 ]
		] );
	} );

	test( "resolves a link without .md, a folder, and paths without regard to case", () => {
		const files = new FileSet( [ "docs/Note.md" ] );
		const links = parseLinks( "docs/other.md", "[a](Note) [b](../docs) [c](../DOCS/note.md) [d](../../x.md)", files );
		expect( links.map( link => link.resolved ) ).toEqual( [ "docs/Note.md", "docs", "docs/Note.md", undefined ] );
	} );
} );

describe( "planMoves", () => {
	test( "rewrites links to a moved note and the relative links inside it", () => {
		const result = plan( {
			"index.md": "See [inv](docs/Team%20Notes.md#top) and [raw](<docs/Team Notes.md>).",
			"docs/Team Notes.md": "Back to [index](../index.md) and [sibling](Other.md).",
			"docs/Other.md": "[inv](Team%20Notes.md)",
			"unrelated.md": "[x](index.md)"
		}, [ { from: "docs/Team Notes.md", to: "docs/team/Notes.md" } ] );
		expect( result.relocated ).toEqual( [ { from: "docs/Team Notes.md", to: "docs/team/Notes.md" } ] );
		expect( Object.fromEntries( result.rewrites ) ).toEqual( {
			"index.md": "See [inv](docs/team/Notes.md#top) and [raw](<docs/team/Notes.md>).",
			"docs/team/Notes.md": "Back to [index](../../index.md) and [sibling](../Other.md).",
			"docs/Other.md": "[inv](team/Notes.md)"
		} );
		expect( result.rewrittenLinkCount ).toBe( 5 );
	} );

	test( "moves a folder, keeping the links inside it and fixing the links into it", () => {
		const result = plan( {
			"index.md": "[a](World%20News/Instructions.md) [b](World%20News)",
			"World News/Instructions.md": "[heard](Heard%20stories.md) [up](../index.md)",
			"World News/Heard stories.md": "x",
			"World News/pic.png": ""
		}, [ { from: "World News", to: "news/World News" } ] );
		expect( result.relocated.map( r => r.to ).sort() ).toEqual( [
			"news/World News/Heard stories.md", "news/World News/Instructions.md", "news/World News/pic.png"
		] );
		expect( Object.fromEntries( result.rewrites ) ).toEqual( {
			"index.md": "[a](news/World%20News/Instructions.md) [b](news/World%20News)",
			"news/World News/Instructions.md": "[heard](Heard%20stories.md) [up](../../index.md)"
		} );
	} );

	test( "keeps a link without .md without it, and a bare wiki name as written", () => {
		const result = plan( {
			"a.md": "[n](notes/Note) [[Note]] [[notes/Note]]",
			"notes/Note.md": ""
		}, [ { from: "notes/Note.md", to: "archive/Note.md" } ] );
		expect( result.rewrites.get( "a.md" ) ).toBe( "[n](archive/Note) [[Note]] [[archive/Note]]" );
	} );

	test( "swaps two files in one plan", () => {
		const result = plan( {
			"a.md": "[b](b.md)",
			"b.md": "[a](a.md)",
			"c.md": "[a](a.md) [b](b.md)"
		}, [ { from: "a.md", to: "b.md" }, { from: "b.md", to: "a.md" } ] );
		expect( result.rewrites.get( "c.md" ) ).toBe( "[a](b.md) [b](a.md)" );
		expect( result.rewrites.get( "b.md" ) ).toBe( "[b](a.md)" );
	} );

	test( "refuses a destination that exists, a missing source, overlapping moves and a move into itself", () => {
		const files = { "a.md": "", "b.md": "", "d/c.md": "" };
		expect( () => plan( files, [ { from: "a.md", to: "b.md" } ] ) ).toThrow( /"b.md" already exists/ );
		expect( () => plan( files, [ { from: "x.md", to: "y.md" } ] ) ).toThrow( /no file or folder "x.md"/ );
		expect( () => plan( files, [ { from: "d", to: "e" }, { from: "d/c.md", to: "c.md" } ] ) ).toThrow( /overlap/ );
		expect( () => plan( files, [ { from: "d", to: "d/e" } ] ) ).toThrow( /into itself/ );
		expect( () => plan( files, [ { from: "d/c.md", to: "a.md/c.md" } ] ) ).toThrow( /both a file and a folder/ );
	} );

	test( "refuses a move that would make a link reach another target, and changes nothing", () => {
		// [Claude] Obsidian resolves [[x]] to the shortest matching path, which the move changes.
		const files = { "a/x.md": "", "b/c/x.md": "", "n.md": "[[x]]" };
		expect( () => plan( files, [ { from: "a/x.md", to: "d/e/f/g/x.md" } ] ) ).toThrow( ToolFailure );
		expect( () => plan( files, [ { from: "a/x.md", to: "d/e/f/g/x.md" } ] ) ).toThrow( /n.md\(1\)/ );
	} );

	test( "refuses a move that empties a folder that a link points to", () => {
		expect( () => plan( { "n.md": "[folder](old)", "old/a.md": "" }, [ { from: "old/a.md", to: "a.md" } ] ) )
			.toThrow( /would reach nothing, instead of old/ );
	} );

	test( "refuses to rename the folder of a blog post, but lets it move to another year", () => {
		const files = { "blog.michael.gr/content/post/2018/my-post/index.md": "" };
		expect( () => plan( files, [ { from: "blog.michael.gr/content/post/2018/my-post", to: "blog.michael.gr/content/post/2018/new-name" } ] ) )
			.toThrow( /alias/ );
		expect( plan( files, [ { from: "blog.michael.gr/content/post/2018/my-post", to: "blog.michael.gr/content/post/2019/my-post" } ] )
			.relocated ).toHaveLength( 1 );
	} );

	test( "reports plain-text mentions of the old name that it does not change", () => {
		const result = plan( {
			"docs/Grocery Purchases Decoder.md": "",
			"notes.md": "line one\nThe Grocery Purchases Decoder maps codes.\n[d](docs/Grocery%20Purchases%20Decoder.md)"
		}, [ { from: "docs/Grocery Purchases Decoder.md", to: "docs/Decoder.md" } ] );
		expect( result.rewrites.get( "notes.md" ) ).toContain( "[d](docs/Decoder.md)" );
		expect( result.mentions ).toEqual( [ "notes.md(2)" ] );
	} );

	describe( "with the vault in a subfolder", () => {
		const vaultMarker = [ "obsidian/.obsidian/app.json" ];

		test( "resolves and rewrites wiki links relative to the root of the vault", () => {
			const result = plan( {
				"obsidian/a.md": "[[docs/Note]] [[Note]] [n](docs/Note.md)",
				"obsidian/docs/Note.md": "[[a]]"
			}, [ { from: "obsidian/docs/Note.md", to: "obsidian/Archive/Note.md" } ], vaultMarker );
			expect( Object.fromEntries( result.rewrites ) ).toEqual( {
				"obsidian/a.md": "[[Archive/Note]] [[Note]] [n](Archive/Note.md)"
			} );
		} );

		test( "ignores wiki links outside the vault, and files outside it as wiki targets, but keeps relative links", () => {
			const files = new FileSet( [ "obsidian/x.md", "tooling/x.md", "tooling/README.md" ], Vaults.of( vaultMarker ) );
			expect( parseLinks( "tooling/README.md", "[[x]] [v](../obsidian/x.md)", files ).map( link => link.resolved ) )
				.toEqual( [ "obsidian/x.md" ] );
			expect( parseLinks( "obsidian/x.md", "[[x]] [[tooling/x]]", files ).map( link => link.resolved ) )
				.toEqual( [ "obsidian/x.md", undefined ] );
			const result = plan( {
				"tooling/README.md": "[v](../obsidian/docs/Note.md) [[Note]]",
				"obsidian/docs/Note.md": ""
			}, [ { from: "obsidian/docs/Note.md", to: "obsidian/Note.md" } ], vaultMarker );
			expect( result.rewrites.get( "tooling/README.md" ) ).toBe( "[v](../obsidian/Note.md) [[Note]]" );
		} );

		test( "refuses a move into or out of the vault, but allows moving the whole vault", () => {
			const files = { "obsidian/Note.md": "[[Other]]", "obsidian/Other.md": "", "tooling/a.md": "" };
			expect( () => plan( files, [ { from: "obsidian/Note.md", to: "tooling/Note.md" } ], vaultMarker ) )
				.toThrow( /from the Obsidian vault "obsidian" to outside every Obsidian vault/ );
			expect( () => plan( files, [ { from: "tooling/a.md", to: "obsidian/a.md" } ], vaultMarker ) ).toThrow( /only within one vault/ );
			const result = plan( files, [ { from: "obsidian", to: "vault" } ], vaultMarker );
			expect( result.relocated ).toHaveLength( 3 );
			expect( result.rewrites.size ).toBe( 0 );
		} );

		test( "refuses to rename the folder of a blog post in the vault", () => {
			const files = { "obsidian/blog.michael.gr/content/post/2018/my-post/index.md": "" };
			expect( () => plan( files, [ { from: "obsidian/blog.michael.gr/content/post/2018/my-post",
				to: "obsidian/blog.michael.gr/content/post/2018/new-name" } ], vaultMarker ) ).toThrow( /alias/ );
		} );
	} );

	test( "leaves the files that cannot hold an affected link unparsed", () => {
		const result = plan( { "a.md": "[b](b.md)", "b.md": "", "far.md": "[a](a.md) [b](b.md)" }, [ { from: "a.md", to: "z.md" } ] );
		expect( [ ...result.rewrites.keys() ] ).toEqual( [ "far.md" ] );
		expect( result.checkedLinkCount ).toBe( 3 );
	} );
} );
