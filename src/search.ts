/*
 * [Claude] Finds the lines of a set of files that contain a phrase.
 */

const textExtensions = new Set( [
	"md", "txt", "json", "jsonc", "yaml", "yml", "toml", "csv", "tsv", "ini", "cfg", "html", "htm", "xml", "css", "scss",
	"js", "mjs", "ts", "cs", "csproj", "props", "targets", "sln", "bat", "cmd", "ps1", "sh", "gitignore", "gitattributes",
	"editorconfig", "stignore"
] );

export const maximumMatchCount = 200;
const maximumLineLength = 300;

/**
 * [Claude] Returns whether the search reads the file: only files that are text by their extension, because GitHub would
 * otherwise send every image through the same request just to say that it is binary.
 */
export function isSearchable( path: string ): boolean {
	const name = path.slice( path.lastIndexOf( "/" ) + 1 ).toLowerCase();
	return textExtensions.has( name.slice( name.lastIndexOf( "." ) + 1 ) );
}

/**
 * [Claude] Returns the pattern of the phrase, without regard to case; a space in the phrase also matches "%20", so that
 * a file name finds the Markdown links to the file too.
 */
function phrasePattern( phrase: string ): RegExp {
	const escaped = phrase.replace( /[.*+?^${}()|[\]\\]/g, "\\$&" ).replaceAll( " ", "(?: |%20)" );
	return new RegExp( escaped, "gi" );
}

function excerpt( line: string, matchStart: number ): string {
	const trimmed = line.replace( /\r$/, "" );
	if( trimmed.length <= maximumLineLength )
		return trimmed;
	const start = Math.max( 0, Math.min( matchStart - 100, trimmed.length - maximumLineLength ) );
	const end = Math.min( trimmed.length, start + maximumLineLength );
	return ( start > 0 ? "…" : "" ) + trimmed.slice( start, end ) + ( end < trimmed.length ? "…" : "" );
}

interface FileMatches {
	readonly path: string;
	readonly lines: readonly { readonly number: number; readonly text: string }[];
}

/**
 * [Claude] Returns every matching line of every file, with the files in order of path, each line as its number and an
 * excerpt around its first match.
 */
function findMatches( texts: ReadonlyMap<string, string>, phrase: string ): FileMatches[] {
	const pattern = phrasePattern( phrase );
	const result: FileMatches[] = [];
	for( const [ path, text ] of [ ...texts ].sort( ( a, b ) => a[0].localeCompare( b[0] ) ) ) {
		pattern.lastIndex = 0;
		if( !pattern.test( text ) )
			continue;
		const lines = text.split( "\n" );
		const found: { number: number; text: string }[] = [];
		for( let i = 0; i < lines.length; i++ ) {
			pattern.lastIndex = 0;
			const match = pattern.exec( lines[i]! );
			if( match !== null )
				found.push( { number: i + 1, text: excerpt( lines[i]!, match.index ) } );
		}
		result.push( { path, lines: found } );
	}
	return result;
}

function plural( count: number, singular: string, pluralForm: string ): string {
	return `${count} ${count === 1 ? singular : pluralForm}`;
}

function lineCount( matches: readonly FileMatches[] ): number {
	return matches.reduce( ( sum, file ) => sum + file.lines.length, 0 );
}

function totals( matches: readonly FileMatches[] ): string {
	return `${plural( lineCount( matches ), "matching line", "matching lines" )} in ` +
		plural( matches.length, "file", "files" );
}

/**
 * [Claude] Returns the matching lines grouped by file, each as "line number: text", with long lines cut down to the
 * part around the first match.
 * After `maximumMatchCount` lines it stops showing them, and a notice at the top of the result says how many lines
 * and files it shows out of how many match.
 */
export function searchResult( texts: ReadonlyMap<string, string>, phrase: string ): string {
	const matches = findMatches( texts, phrase );
	if( matches.length === 0 )
		return "Nothing found.";
	const blocks: string[] = [];
	let shown = 0;
	let shownFiles = 0;
	for( const file of matches ) {
		if( shown >= maximumMatchCount )
			break;
		const shownLines = file.lines.slice( 0, maximumMatchCount - shown );
		blocks.push( [ file.path, ...shownLines.map( line => `  ${line.number}: ${line.text}` ) ].join( "\n" ) );
		shown += shownLines.length;
		shownFiles++;
	}
	if( shown === lineCount( matches ) )
		return blocks.join( "\n\n" );
	const notice = `TRUNCATED: there are ${totals( matches )}, but only the first ${shown} lines, from ` +
		`${plural( shownFiles, "file", "files" )}, are shown. Narrow the search with a folder or a longer phrase, or use ` +
		"count to count the matches.";
	return notice + "\n\n" + blocks.join( "\n\n" );
}

/**
 * [Claude] Returns how many lines match and in how many files, however many there are.
 */
export function countResult( texts: ReadonlyMap<string, string>, phrase: string ): string {
	return `${totals( findMatches( texts, phrase ) )}.`;
}
