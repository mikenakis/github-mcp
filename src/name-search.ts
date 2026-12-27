/*
 * [Claude] Finds files by their paths with glob patterns, in one repository or in many.
 */
import { ToolFailure } from "./failure.ts";
import { maximumPathMatchCount, plural } from "./search.ts";

/**
 * [Claude] Returns the regular expression of a glob pattern, which must match a whole path, ignoring case.
 * `*` matches any run of characters but "/", `?` one character but "/", `**` as a whole segment any number of
 * folders, none included, so that a pattern starting with that segment also matches files at the root; `[abc]`,
 * `[a-z]` and `[!abc]` match one character of a class, `{a,b}` any one of the alternatives, and a backslash makes the
 * next character literal.
 */
export function globRegex( pattern: string ): RegExp {
	const glob = pattern.trim().replace( /^(\.\/|\/)+/, "" );
	if( glob === "" )
		throw new ToolFailure( "The pattern is empty." );
	let source = "";
	let braceDepth = 0;
	let i = 0;
	while( i < glob.length ) {
		const c = glob[i]!;
		if( c === "*" ) {
			let end = i;
			while( glob[end] === "*" )
				end++;
			const isWholeSegment = end - i >= 2 && ( i === 0 || glob[i - 1] === "/" ) && ( end === glob.length || glob[end] === "/" );
			if( isWholeSegment && glob[end] === "/" ) {
				source += "(?:.*/)?";
				end++;
			} else
				source += isWholeSegment ? ".*" : "[^/]*";
			i = end;
		} else if( c === "?" ) {
			source += "[^/]";
			i++;
		} else if( c === "[" ) {
			let j = i + 1;
			const negated = glob[j] === "!" || glob[j] === "^";
			if( negated )
				j++;
			const start = j;
			// [Claude] Take a "]" right after the opening bracket as a member of the class, as shells do.
			if( glob[j] === "]" )
				j++;
			while( j < glob.length && glob[j] !== "]" )
				j++;
			if( j >= glob.length )
				throw new ToolFailure( `The pattern "${pattern}" has a "[" without a matching "]".` );
			const members = glob.slice( start, j ).replace( /[\\\]^]/g, character => `\\${character}` );
			source += `[${negated ? "^/" : ""}${members}]`;
			i = j + 1;
		} else if( c === "{" ) {
			source += "(?:";
			braceDepth++;
			i++;
		} else if( c === "," && braceDepth > 0 ) {
			source += "|";
			i++;
		} else if( c === "}" && braceDepth > 0 ) {
			source += ")";
			braceDepth--;
			i++;
		} else if( c === "\\" && i + 1 < glob.length ) {
			source += escaped( glob[i + 1]! );
			i += 2;
		} else {
			source += escaped( c );
			i++;
		}
	}
	if( braceDepth > 0 )
		throw new ToolFailure( `The pattern "${pattern}" has a "{" without a matching "}".` );
	return new RegExp( `^${source}$`, "i" );
}

function escaped( character: string ): string {
	return character.replace( /[.*+?^${}()|[\]\\/]/g, "\\$&" );
}

export function isGlob( text: string ): boolean {
	return /[*?[{]/.test( text );
}

/**
 * [Claude] Represents the files of one repository whose paths match: how many there are, and the first
 * `maximumPathMatchCount` of them in order of path; or why the repository could not be searched.
 */
export interface PathMatches {
	readonly total: number;
	readonly paths: readonly string[];
	readonly error: string | undefined;
}

export function pathMatches( paths: readonly string[], pattern: string ): PathMatches {
	const regex = globRegex( pattern );
	const matching = paths.filter( path => regex.test( path ) ).sort( ( a, b ) => a < b ? -1 : a > b ? 1 : 0 );
	return { total: matching.length, paths: matching.slice( 0, maximumPathMatchCount ), error: undefined };
}

export interface RepositoryMatches {
	readonly repository: string;
	readonly matches: PathMatches;
}

function failures( results: readonly RepositoryMatches[] ): string[] {
	const failed = results.filter( result => result.matches.error !== undefined );
	return failed.length === 0 ? [] :
		[ `=== not searched:\n${failed.map( result => `${result.repository}: ${result.matches.error}` ).join( "\n" )}` ];
}

function fileTotals( results: readonly RepositoryMatches[], grouped: boolean ): string {
	const found = results.filter( result => result.matches.total > 0 );
	const files = plural( found.reduce( ( sum, result ) => sum + result.matches.total, 0 ), "matching file", "matching files" );
	return grouped ? `${files} in ${plural( found.length, "repository", "repositories" )}` : files;
}

/**
 * [Claude] Returns the matching paths, after a line "=== repository: owner/name" for each repository when `grouped`.
 * After `maximumPathMatchCount` paths it stops showing them, and a notice at the top of the result says how many paths
 * and repositories it shows out of how many match.
 * The repositories that could not be searched are named at the end, with the reason.
 */
export function findByNameResult( results: readonly RepositoryMatches[], grouped: boolean ): string {
	if( !grouped && results.length === 1 && results[0]!.matches.error !== undefined )
		throw new ToolFailure( results[0]!.matches.error );
	const found = results.filter( result => result.matches.total > 0 );
	const blocks: string[] = [];
	let shown = 0;
	let shownRepositories = 0;
	for( const result of found ) {
		if( shown >= maximumPathMatchCount )
			break;
		const paths = result.matches.paths.slice( 0, maximumPathMatchCount - shown );
		blocks.push( grouped ? [ `=== repository: ${result.repository}`, ...paths ].join( "\n" ) : paths.join( "\n" ) );
		shown += paths.length;
		shownRepositories++;
	}
	if( found.length === 0 )
		blocks.push( "Nothing found." );
	const total = found.reduce( ( sum, result ) => sum + result.matches.total, 0 );
	const sections = [ ...blocks, ...failures( results ) ];
	if( shown === total )
		return sections.join( "\n\n" );
	const from = grouped ? `, from ${plural( shownRepositories, "repository", "repositories" )},` : "";
	const notice = `TRUNCATED: there are ${fileTotals( results, grouped )}, but only the first ${shown} paths${from} are ` +
		"shown. Narrow the pattern or the repositories, or use count_by_name to count the matches.";
	return [ notice, ...sections ].join( "\n\n" );
}

/**
 * [Claude] Returns how many files match, however many there are, and when `grouped`, how many in each repository.
 */
export function countByNameResult( results: readonly RepositoryMatches[], grouped: boolean ): string {
	if( !grouped && results.length === 1 && results[0]!.matches.error !== undefined )
		throw new ToolFailure( results[0]!.matches.error );
	const searched = results.filter( result => result.matches.error === undefined ).length;
	const lines = [ grouped ? `${fileTotals( results, true )}, of ${plural( searched, "repository", "repositories" )} ` +
		"searched." : `${fileTotals( results, false )}.` ];
	if( grouped )
		lines.push( ...results.filter( result => result.matches.total > 0 )
			.map( result => `${result.repository}: ${result.matches.total}` ) );
	return [ lines.join( "\n" ), ...failures( results ) ].join( "\n\n" );
}
