/*
 * [Claude] Finds the lines of a set of files that contain a phrase.
 */

const textExtensions = new Set( [
	"md", "txt", "json", "jsonc", "yaml", "yml", "toml", "csv", "tsv", "ini", "cfg", "html", "htm", "xml", "css", "scss",
	"js", "mjs", "ts", "cs", "csproj", "props", "targets", "sln", "bat", "cmd", "ps1", "sh", "gitignore", "gitattributes",
	"editorconfig", "stignore"
] );

export const maximumLineMatchCount = 20_000;
export const maximumLineLength = 30_000;
export const maximumPathMatchCount = 2_000;

/**
 * [Claude] Represents what a line must contain to match: every one of `phrases`, and none of `excluded`, each without
 * regard to case.
 */
export interface LineQuery {
	readonly phrases: readonly string[];
	readonly excluded: readonly string[];
}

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
	return new RegExp( escaped, "i" );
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
 * excerpt around the match of the first phrase.
 */
function findMatches( texts: ReadonlyMap<string, string>, query: LineQuery ): FileMatches[] {
	const required = query.phrases.map( phrasePattern );
	const excluded = query.excluded.map( phrasePattern );
	const result: FileMatches[] = [];
	for( const [ path, text ] of [ ...texts ].sort( ( a, b ) => a[0].localeCompare( b[0] ) ) ) {
		// [Claude] Skip a file that lacks one of the phrases anywhere, because most files do, and testing the whole text
		// at once costs far less than testing it line by line.
		if( !required.every( pattern => pattern.test( text ) ) )
			continue;
		const lines = text.split( "\n" );
		const found: { number: number; text: string }[] = [];
		for( let i = 0; i < lines.length; i++ ) {
			const line = lines[i]!;
			if( !required.every( pattern => pattern.test( line ) ) || excluded.some( pattern => pattern.test( line ) ) )
				continue;
			found.push( { number: i + 1, text: excerpt( line, required[0]!.exec( line )!.index ) } );
		}
		if( found.length > 0 )
			result.push( { path, lines: found } );
	}
	return result;
}

export function plural( count: number, singular: string, pluralForm: string ): string {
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
 * part around the match.
 * After `maximumLineMatchCount` lines it stops showing them, and a notice at the top of the result says how many lines
 * and files it shows out of how many match.
 */
export function searchResult( texts: ReadonlyMap<string, string>, query: LineQuery ): string {
	const matches = findMatches( texts, query );
	if( matches.length === 0 )
		return "Nothing found.";
	const blocks: string[] = [];
	let shown = 0;
	let shownFiles = 0;
	for( const file of matches ) {
		if( shown >= maximumLineMatchCount )
			break;
		const shownLines = file.lines.slice( 0, maximumLineMatchCount - shown );
		blocks.push( [ file.path, ...shownLines.map( line => `  ${line.number}: ${line.text}` ) ].join( "\n" ) );
		shown += shownLines.length;
		shownFiles++;
	}
	if( shown === lineCount( matches ) )
		return blocks.join( "\n\n" );
	const notice = `TRUNCATED: there are ${totals( matches )}, but only the first ${shown} lines, from ` +
		`${plural( shownFiles, "file", "files" )}, are shown. Narrow the search with a folder, more phrases or ` +
		"exclusions, or use count to count the matches.";
	return notice + "\n\n" + blocks.join( "\n\n" );
}

/**
 * [Claude] Returns how many lines match and in how many files, however many there are.
 */
export function countResult( texts: ReadonlyMap<string, string>, query: LineQuery ): string {
	return `${totals( findMatches( texts, query ) )}.`;
}
