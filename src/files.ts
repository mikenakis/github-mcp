/*
 * [Claude] Reads several files in one call, and applies a list of changes to several files in one commit.
 */
import { ToolFailure } from "./failure.ts";
import { BranchMovedFailure, EmptyRepositoryFailure, gitBlobSha, GitHubRepository, type CommitDescription, type DirectoryEntry, type Snapshot, type TreeChange, type TreeFile } from "./github.ts";
import type { NewBlob } from "./queries.ts";
import { isSearchable } from "./search.ts";
import { textWithInsertion, textWithReplacement } from "./text.ts";

/**
 * [Claude] Represents one change of `writeFiles`, on a path in canonical form; `version`, where given, is the version of
 * the file that the caller read, which the file must still have.
 */
export type FileOperation =
	| { readonly operation: "create"; readonly path: string; readonly text: string }
	| { readonly operation: "write"; readonly path: string; readonly text: string; readonly version: string }
	| { readonly operation: "replace"; readonly path: string; readonly oldText: string; readonly newText: string; readonly version: string | undefined }
	| { readonly operation: "insert"; readonly path: string; readonly afterText: string | undefined; readonly text: string; readonly version: string | undefined }
	| { readonly operation: "delete"; readonly path: string; readonly version: string | undefined };

export const maximumOperationCount = 200;

/**
 * [Claude] The texts of one `writeFiles` call may add up to this many bytes in UTF-8.
 * The Worker and GitHub could take far more, but a client such as claude.ai writes the whole call as the output of
 * one turn of the model, which is limited to some tens of thousands of tokens, so a bigger call is almost certainly
 * a mistake that is better refused with a clear message.
 */
export const maximumWriteBytes = 1_000_000;

/**
 * [Claude] The files that one `readFiles` call returns may add up to this many bytes in UTF-8.
 * claude.ai and Claude Code cut a tool result at about 25,000 tokens, which is about 80,000 bytes of English or Greek
 * text, so a bigger answer would arrive truncated.
 */
export const maximumReadBytes = 80_000;

/**
 * [Claude] A listing that `listing` returns may take this many bytes in UTF-8.
 */
export const maximumListingBytes = 1_000_000;

const maximumListedPathCount = 30;

function byteLength( text: string ): number {
	return new TextEncoder().encode( text ).length;
}

function operationTexts( operation: FileOperation ): string[] {
	switch( operation.operation ) {
		case "create": case "write": return [ operation.text ];
		case "replace": return [ operation.oldText, operation.newText ];
		case "insert": return operation.afterText === undefined ? [ operation.text ] : [ operation.afterText, operation.text ];
		case "delete": return [];
	}
}

function listed( paths: readonly string[] ): string {
	return paths.length <= maximumListedPathCount ? paths.map( path => `"${path}"` ).join( ", " ) : `${paths.length} files`;
}

/**
 * [Claude] Returns why a file cannot be created at the path in the snapshot, or `undefined` if it can.
 */
function creationProblem( snapshot: Snapshot, path: string ): string | undefined {
	const prefix = path + "/";
	if( snapshot.files.some( file => file.path.startsWith( prefix ) ) )
		return `"${path}" is a folder.`;
	if( snapshot.otherPaths.includes( path ) )
		return `"${path}" is a submodule or link.`;
	const segments = path.split( "/" );
	for( let i = 1; i < segments.length; i++ ) {
		const parent = segments.slice( 0, i ).join( "/" );
		if( snapshot.files.some( file => file.path === parent ) || snapshot.otherPaths.includes( parent ) )
			return `"${parent}" is a file, so it cannot hold "${path}".`;
	}
	return undefined;
}

/**
 * [Claude] Applies the operations, in order, in one commit on top of the commit that the branch had when the call
 * started, and returns the report; if any operation fails, or a file or the branch changed in between, it commits
 * nothing and fails, naming the files.
 */
export async function writeFiles( repository: GitHubRepository, operations: readonly FileOperation[], commit: CommitDescription,
	remember: ( blobs: NewBlob[] ) => Promise<void> = async () => {} ): Promise<string> {
	const totalBytes = operations.reduce( ( sum, operation ) => sum + operationTexts( operation ).reduce( ( s, text ) => s + byteLength( text ), 0 ), 0 );
	if( totalBytes > maximumWriteBytes )
		throw new ToolFailure( `The texts of this call add up to ${totalBytes} bytes, ${totalBytes - maximumWriteBytes} more than the ` +
			`limit of ${maximumWriteBytes}. Nothing was committed; split the operations into several calls.` );

	// [Claude] Treat a repository without commits as one without files, whose first commit `commitFirst` makes.
	let snapshot: Snapshot;
	let isEmpty = false;
	try {
		snapshot = await repository.snapshot();
	} catch( error ) {
		if( !( error instanceof EmptyRepositoryFailure ) )
			throw error;
		snapshot = { commit: "", tree: "", files: [], otherPaths: [] };
		isEmpty = true;
	}
	const files = new Map( snapshot.files.map( file => [ file.path, file ] ) );

	// [Claude] Read the current text of the files that an operation edits before any earlier operation of this call
	// gives them a whole new text.
	const toRead = new Map<string, TreeFile>();
	const given = new Set<string>();
	for( const operation of operations ) {
		if( ( operation.operation === "replace" || operation.operation === "insert" ) && !given.has( operation.path ) ) {
			const file = files.get( operation.path );
			if( file !== undefined )
				toRead.set( file.path, file );
		}
		given.add( operation.path );
	}
	const originalTexts = toRead.size === 0 ? new Map<string, string>() : await repository.readTexts( [ ...toRead.values() ] );

	// [Claude] Keep the text that each touched path has after the operations so far; null stands for a deleted file.
	const state = new Map<string, string | null>();
	function current( path: string ): string | null | undefined {
		if( state.has( path ) )
			return state.get( path );
		if( !files.has( path ) )
			return undefined;
		return originalTexts.get( path );
	}
	function exists( path: string ): boolean {
		return state.has( path ) ? state.get( path ) !== null : files.has( path );
	}
	const problems: string[] = [];
	const changed = new Set<string>();
	for( const operation of operations ) {
		const path = operation.path;
		if( operation.operation === "create" ) {
			const problem = exists( path ) ? `"${path}" already exists.` : creationProblem( snapshot, path );
			if( problem !== undefined )
				problems.push( problem );
			else
				state.set( path, operation.text );
			continue;
		}
		if( !exists( path ) ) {
			problems.push( `There is no file "${path}".` );
			continue;
		}
		if( operation.version !== undefined && !state.has( path ) && files.get( path )!.sha !== operation.version ) {
			changed.add( path );
			continue;
		}
		if( operation.operation === "delete" ) {
			state.set( path, null );
			continue;
		}
		if( operation.operation === "write" ) {
			state.set( path, operation.text );
			continue;
		}
		const text = current( path );
		if( text === undefined || text === null ) {
			problems.push( `"${path}" is not a text file.` );
			continue;
		}
		try {
			state.set( path, operation.operation === "replace"
				? textWithReplacement( text, path, operation.oldText, operation.newText )
				: textWithInsertion( text, path, operation.afterText, operation.text ) );
		} catch( error ) {
			if( !( error instanceof ToolFailure ) )
				throw error;
			problems.push( error.message );
		}
	}
	if( changed.size > 0 )
		problems.push( `These files changed since they were read: ${listed( [ ...changed ] )}. Read them again and redo the changes.` );
	if( problems.length > 0 )
		throw new ToolFailure( `Nothing was committed:\n${problems.map( problem => `- ${problem}` ).join( "\n" )}` );

	const changes: TreeChange[] = [];
	const created: string[] = [];
	const rewritten: string[] = [];
	const deleted: string[] = [];
	for( const [ path, text ] of state ) {
		const file = files.get( path );
		if( text === null ) {
			if( file !== undefined ) {
				changes.push( { path, mode: file.mode, sha: null } );
				deleted.push( path );
			}
		} else {
			changes.push( { path, mode: file?.mode ?? "100644", content: text } );
			( file === undefined ? created : rewritten ).push( path );
		}
	}
	if( changes.length === 0 )
		throw new ToolFailure( "The operations cancel each other out, so there is nothing to commit." );

	try {
		if( isEmpty )
			await repository.commitFirst( changes, commit );
		else
			await repository.commitChanges( snapshot.commit, snapshot.tree, changes, commit );
	} catch( error ) {
		if( !( error instanceof BranchMovedFailure ) )
			throw error;
		const latest = new Map( ( await repository.snapshot() ).files.map( file => [ file.path, file.sha ] ) );
		const moved = [ ...state.keys() ].filter( path => files.get( path )?.sha !== latest.get( path ) );
		throw new ToolFailure( moved.length === 0
			? "The branch got a new commit while this one was being made, but none of the files of this call changed. " +
				"Nothing was committed; make the same call again."
			: `These files changed while the commit was being made: ${listed( moved )}. Nothing was committed; read them ` +
				"again and redo the changes." );
	}
	const blobs = changes.flatMap( change => "content" in change && isSearchable( change.path ) ? [ change.content ] : [] );
	await remember( await Promise.all( blobs.map( async text => ( { sha: await gitBlobSha( text ), text } ) ) ) );

	const parts: string[] = [];
	if( created.length > 0 )
		parts.push( `created ${listed( created )}` );
	if( rewritten.length > 0 )
		parts.push( `changed ${listed( rewritten )}` );
	if( deleted.length > 0 )
		parts.push( `deleted ${listed( deleted )}` );
	return `Committed ${changes.length} ${changes.length === 1 ? "file" : "files"} in one commit: ${parts.join( "; " )}.`;
}

function readSizeFailure( files: readonly TreeFile[], advice: string ): ToolFailure | undefined {
	const totalBytes = files.reduce( ( sum, file ) => sum + file.size, 0 );
	if( totalBytes <= maximumReadBytes )
		return undefined;
	const sizes = files.length <= 200 ? "\n\nThe files and their sizes in bytes:\n" + files.map( file => `${file.path} ${file.size}` ).join( "\n" ) : "";
	return new ToolFailure( `These ${files.length} files hold ${totalBytes} bytes, ${totalBytes - maximumReadBytes} more than the ` +
		`${maximumReadBytes} that one answer can carry. ${advice}${sizes}` );
}

function fileSections( files: readonly TreeFile[], texts: ReadonlyMap<string, string> ): string[] {
	return files.map( file => {
		const text = texts.get( file.path );
		return text === undefined
			? `=== file: ${file.path}\n(not a text file)`
			: `=== file: ${file.path}\nversion: ${file.sha}\n\n${text}`;
	} );
}

/**
 * [Claude] Returns the text and version of each of the files, in the order given, each after a line
 * "=== file: <path>".
 */
export async function readFiles( repository: GitHubRepository, paths: readonly string[] ): Promise<string> {
	const snapshot = await repository.snapshot();
	const files = new Map( snapshot.files.map( file => [ file.path, file ] ) );
	const problems: string[] = [];
	const found: TreeFile[] = [];
	for( const path of new Set( paths ) ) {
		const file = files.get( path );
		if( file !== undefined )
			found.push( file );
		else if( snapshot.files.some( other => other.path.startsWith( path + "/" ) ) )
			problems.push( `"${path}" is a folder; read_folder reads a folder.` );
		else
			problems.push( `There is no file "${path}".` );
	}
	if( problems.length > 0 )
		throw new ToolFailure( `Nothing was read:\n${problems.map( problem => `- ${problem}` ).join( "\n" )}` );
	const failure = readSizeFailure( found, "Read fewer files at a time." );
	if( failure !== undefined )
		throw failure;
	const texts = await repository.readTexts( found );
	return fileSections( found, texts ).join( "\n\n" );
}

/**
 * [Claude] Returns the text and version of every text file under the folder, at any depth, in order of path, each
 * after a line "=== file: <path>"; `folder` is empty for the whole repository.
 * Only files that are text by their extension are read, as by search; the others are named at the end.
 */
export async function readFolder( repository: GitHubRepository, folder: string ): Promise<string> {
	const snapshot = await repository.snapshot();
	const under = snapshot.files
		.filter( file => folder === "" || file.path.startsWith( folder + "/" ) )
		.sort( ( a, b ) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0 );
	if( under.length === 0 )
		throw new ToolFailure( snapshot.files.some( file => file.path === folder ) ? `"${folder}" is a file; read_files reads files.` :
			`There is no folder "${folder}", or it holds no files.` );
	const textFiles = under.filter( file => isSearchable( file.path ) );
	const others = under.filter( file => !isSearchable( file.path ) );
	const failure = readSizeFailure( textFiles, "Read a folder under it, or some of its files with read_files." );
	if( failure !== undefined )
		throw failure;
	const texts = await repository.readTexts( textFiles );
	const sections = fileSections( textFiles, texts );
	if( textFiles.length === 0 )
		sections.push( "(no text files)" );
	if( others.length > 0 )
		sections.push( `=== not read, not text files:\n${others.map( file => file.path ).join( "\n" )}` );
	return sections.join( "\n\n" );
}

/**
 * [Claude] Returns the entries one per line, each folder with a trailing "/".
 * When the listing is longer than `maximumListingBytes`, only the first lines that fit are returned, after a line
 * starting with "TRUNCATED:" that gives the totals.
 */
export function listing( entries: readonly DirectoryEntry[] ): string {
	if( entries.length === 0 )
		return "(empty)";
	const lines = entries.map( entry => entry.kind === "directory" ? `${entry.path}/` : entry.path );
	const text = lines.join( "\n" );
	if( byteLength( text ) <= maximumListingBytes )
		return text;
	// [Claude] Reserve room for the notice, whose length depends only on the numbers in it.
	const budget = maximumListingBytes - 500;
	let used = 0;
	let shown = 0;
	for( const line of lines ) {
		used += byteLength( line ) + 1;
		if( used > budget )
			break;
		shown++;
	}
	const folderCount = entries.filter( entry => entry.kind === "directory" ).length;
	const notice = `TRUNCATED: there are ${entries.length - folderCount} files and ${folderCount} folders, which take ` +
		`${byteLength( text )} bytes to list, more than the ${maximumListingBytes} that one listing may take; only the first ` +
		`${shown} entries are shown. List the folders under it one at a time.`;
	return `${notice}\n\n${lines.slice( 0, shown ).join( "\n" )}`;
}
