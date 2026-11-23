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

/**
 * [Claude] Returns the matching lines grouped by file, each as "line number: text", with long lines cut down to the
 * part around the first match; after `maximumMatchCount` lines it only counts the rest.
 */
export function searchResult( texts: ReadonlyMap<string, string>, phrase: string ): string {
	const pattern = phrasePattern( phrase );
	const blocks: string[] = [];
	let shown = 0;
	let hidden = 0;
	let hiddenFiles = 0;
	for( const [ path, text ] of [ ...texts ].sort( ( a, b ) => a[0].localeCompare( b[0] ) ) ) {
		pattern.lastIndex = 0;
		if( !pattern.test( text ) )
			continue;
		const lines = text.split( "\n" );
		const shownLines: string[] = [];
		let hiddenHere = 0;
		for( let i = 0; i < lines.length; i++ ) {
			pattern.lastIndex = 0;
			const match = pattern.exec( lines[i]! );
			if( match === null )
				continue;
			if( shown < maximumMatchCount ) {
				shownLines.push( `  ${i + 1}: ${excerpt( lines[i]!, match.index )}` );
				shown++;
			} else
				hiddenHere++;
		}
		hidden += hiddenHere;
		if( shownLines.length > 0 )
			blocks.push( [ path, ...shownLines ].join( "\n" ) );
		else if( hiddenHere > 0 )
			hiddenFiles++;
	}
	if( blocks.length === 0 )
		return "Nothing found.";
	const more = hidden > 0 ? `\n\n${hidden} more matching lines are not shown` +
		( hiddenFiles > 0 ? `, ${hiddenFiles} of the files with them not listed` : "" ) + "; narrow the search with a folder or a longer phrase." : "";
	return blocks.join( "\n\n" ) + more;
}
