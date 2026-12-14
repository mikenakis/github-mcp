import { ToolFailure } from "./failure.ts";

/*
 * [Claude] Works out which files a set of moves relocates, and refuses moves that would lose or clash files.
 * [Claude] Paths are compared without regard to case, because a clone on Windows or macOS cannot hold two paths that
 * differ only in case.
 */

export interface Move {
	from: string;
	to: string;
}

/**
 * [Claude] Represents a file that a move relocates, with its path before and after.
 */
export interface Relocated {
	from: string;
	to: string;
}

function lower( text: string ): string {
	return text.toLowerCase();
}

function equalPaths( a: string, b: string ): boolean {
	return lower( a ) === lower( b );
}

function parentOf( path: string ): string {
	const slash = path.lastIndexOf( "/" );
	return slash < 0 ? "" : path.slice( 0, slash );
}

function isWithin( path: string, directory: string ): boolean {
	return directory === "" ? path !== "" : lower( path ).startsWith( lower( directory ) + "/" );
}

/**
 * [Claude] Maps paths from before a set of moves to after them; each move relocates a file, or a folder with
 * everything in it.
 */
class Relocation {
	readonly #moves: readonly Move[];

	constructor( moves: readonly Move[] ) {
		this.#moves = moves;
	}

	map( path: string ): string {
		for( const move of this.#moves ) {
			if( equalPaths( path, move.from ) )
				return move.to;
			if( isWithin( path, move.from ) )
				return move.to + path.slice( move.from.length );
		}
		return path;
	}
}

/**
 * [Claude] Returns the source of the move spelled as in the repository, or `undefined` if there is no such file or
 * folder.
 */
function existingEntry( allPaths: readonly string[], path: string ): string | undefined {
	for( const candidate of allPaths ) {
		if( equalPaths( candidate, path ) )
			return candidate;
		if( isWithin( candidate, path ) )
			return candidate.slice( 0, path.length );
	}
	return undefined;
}

/**
 * [Claude] Checks the moves and returns their final form: each source spelled as in the repository, and no two sources
 * overlapping.
 */
function checkedMoves( allPaths: readonly string[], moves: readonly Move[] ): Move[] {
	const result: Move[] = [];
	for( const move of moves ) {
		const from = move.from === "" ? undefined : existingEntry( allPaths, move.from );
		if( from === undefined )
			throw new ToolFailure( `There is no file or folder "${move.from}".` );
		if( move.to === from )
			throw new ToolFailure( `"${from}" is moved onto itself.` );
		if( isWithin( move.to, from ) )
			throw new ToolFailure( `"${from}" cannot be moved into itself.` );
		for( const other of result )
			if( equalPaths( from, other.from ) || isWithin( from, other.from ) || isWithin( other.from, from ) )
				throw new ToolFailure( `"${from}" and "${other.from}" overlap; move each file or folder only once.` );
		result.push( { from, to: move.to } );
	}
	return result;
}

/**
 * [Claude] Returns the files that a set of moves, applied together, relocates.
 * [Claude] `allPaths` lists every file of the repository.
 * [Claude] The moves are refused if a destination already exists, or if a path would be both a file and a folder.
 */
export function plannedRelocations( allPaths: readonly string[], moves: readonly Move[] ): Relocated[] {
	const relocation = new Relocation( checkedMoves( allPaths, moves ) );
	const relocated: Relocated[] = [];
	const finalPaths = new Map<string, string>();
	const finalDirectories = new Set<string>();
	for( const from of allPaths ) {
		const to = relocation.map( from );
		if( to !== from )
			relocated.push( { from, to } );
		const key = lower( to );
		if( finalPaths.has( key ) )
			throw new ToolFailure( `"${to}" already exists.` );
		finalPaths.set( key, to );
		for( let directory = parentOf( key ); directory !== ""; directory = parentOf( directory ) )
			finalDirectories.add( directory );
	}
	for( const { to } of relocated ) {
		if( finalDirectories.has( lower( to ) ) )
			throw new ToolFailure( `"${to}" would be both a file and a folder.` );
		for( let directory = parentOf( to ); directory !== ""; directory = parentOf( directory ) )
			if( finalPaths.has( lower( directory ) ) )
				throw new ToolFailure( `"${finalPaths.get( lower( directory ) )}" would be both a file and a folder.` );
	}
	return relocated;
}
