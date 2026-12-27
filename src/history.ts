import { assert, ToolFailure } from "./failure.ts";
import type { Commit, CommitFile } from "./github.ts";

const shortIdLength = 7;

const dateFormats = new Map<string, Intl.DateTimeFormat>();

/**
 * [Claude] Returns the format of the dates in the time zone, made once per time zone; it throws a `RangeError` for a
 * time zone that the runtime does not know.
 */
export function dateFormat( timeZone: string ): Intl.DateTimeFormat {
	let format = dateFormats.get( timeZone );
	if( format === undefined ) {
		format = new Intl.DateTimeFormat( "en-GB", {
			timeZone,
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
			hourCycle: "h23",
			timeZoneName: "short"
		} );
		dateFormats.set( timeZone, format );
	}
	return format;
}

/**
 * [Claude] The co-author lines that GitHub MCP and Claude Code append to their commit messages, e.g.
 * "Co-Authored-By: Claude <claude@github-mcp.example.com>"; the first group is the name.
 */
const coAuthorTrailerPattern = /^Co-Authored-By:\s*([^<\n]*?)\s*<[^>\n]*>\s*$/gim;

const changeWords: ReadonlyMap<string, string> = new Map( [
	[ "added", "added" ],
	[ "removed", "deleted" ],
	[ "modified", "changed" ],
	[ "changed", "changed" ],
	[ "renamed", "moved" ],
	[ "copied", "copied" ],
	[ "unchanged", "unchanged" ]
] );

/**
 * [Claude] Returns the date in the time zone, as "2026-11-20 14:22 CET".
 */
export function readableDateFromIsoDate( isoDate: string, timeZone: string ): string {
	const date = new Date( isoDate );
	assert( !Number.isNaN( date.getTime() ), `Invalid date: "${isoDate}"` );
	const parts = new Map( dateFormat( timeZone ).formatToParts( date ).map( part => [ part.type, part.value ] ) );
	return `${parts.get( "year" )}-${parts.get( "month" )}-${parts.get( "day" )} ${parts.get( "hour" )}:${parts.get( "minute" )} ${parts.get( "timeZoneName" )}`;
}

/**
 * [Claude] Returns who made the commit: the co-authors named in its `Co-Authored-By:` lines, because the older commits
 * made through GitHub MCP are authored by the owner of the token and name the app only as co-author; without such
 * lines, the author.
 */
export function contributorFromCommit( commit: Commit ): string {
	const names = [ ...commit.message.matchAll( coAuthorTrailerPattern ) ].map( match => match[1] ?? "" ).filter( name => name !== "" );
	return names.length === 0 ? commit.authorName : names.join( ", " );
}

function messageLines( commit: Commit ): string[] {
	return commit.message.replace( coAuthorTrailerPattern, "" ).trim().split( "\n" ).map( line => line.trimEnd() );
}

function fileChangeLine( file: CommitFile ): string {
	const word = changeWords.get( file.status ) ?? file.status;
	return file.previousPath === undefined ? `${word}: ${file.path}` : `${word}: ${file.previousPath} → ${file.path}`;
}

function commitHeading( commit: Commit, timeZone: string ): string {
	return `${commit.id.slice( 0, shortIdLength )}, ${readableDateFromIsoDate( commit.date, timeZone )}, ${contributorFromCommit( commit )}`;
}

/**
 * [Claude] Returns one block per commit: its short id, date, contributor and summary line, then one line per file of
 * the commit that it was given, and a line saying so when the commit has more files.
 */
export function commitListing( commits: Commit[], timeZone: string ): string {
	assert( commits.length > 0 );
	const blocks = commits.map( commit => {
		const summary = messageLines( commit )[0] ?? "";
		const fileLines = commit.files.map( file => `    ${fileChangeLine( file )}` );
		if( commit.hasMoreFiles )
			fileLines.push( "    (more files: show_commit lists them, page by page)" );
		return [ `${commitHeading( commit, timeZone )}: ${summary}`, ...fileLines ].join( "\n" );
	} );
	return blocks.join( "\n\n" );
}

function fileMatchesPath( file: CommitFile, path: string ): boolean {
	const candidates = file.previousPath === undefined ? [ file.path ] : [ file.path, file.previousPath ];
	return candidates.some( candidate => candidate === path || candidate.startsWith( `${path}/` ) );
}

/**
 * [Claude] Returns the commit with its whole message and the diff of each file of `page` of its files, or only of the
 * files under `path` when one is given, however long the diff is; when the commit has more files, a line at the top
 * says which page shows them.
 */
export function commitDetail( commit: Commit, path: string | undefined, page: number, timeZone: string ): string {
	const files = path === undefined ? commit.files : commit.files.filter( file => fileMatchesPath( file, path ) );
	if( path !== undefined && files.length === 0 && page === 1 && !commit.hasMoreFiles )
		throw new ToolFailure( `The commit ${commit.id.slice( 0, shortIdLength )} did not touch "${path}".` );
	const blocks: string[] = [];
	if( commit.hasMoreFiles )
		blocks.push( `MORE: the commit has more files than page ${page} of its files holds; page ${page + 1} shows the next ones.` );
	blocks.push( commitHeading( commit, timeZone ), messageLines( commit ).join( "\n" ) );
	if( files.length === 0 )
		blocks.push( path === undefined ? `(No files on page ${page} of the files of this commit.)`
			: `(No files under "${path}" on page ${page} of the files of this commit.)` );
	for( const file of files ) {
		const diff = file.patch ?? "(GitHub gives no diff for this file, e.g. because it is binary or huge.)";
		blocks.push( `${fileChangeLine( file )}\n${diff}` );
	}
	return blocks.join( "\n\n" );
}
