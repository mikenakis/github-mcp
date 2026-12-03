import { ToolFailure } from "./failure.ts";

/*
 * [Claude] Finds, rewrites and checks the links between the notes of a repository, so that moving files keeps every link
 * pointing at the same target.
 * [Claude] Paths are resolved without regard to case, as Obsidian on Windows does.
 * [Claude] Obsidian resolves wiki links relative to the root of the vault, which need not be the root of the
 * repository, so the vault of each file is worked out from where the `.obsidian` folders are (see `Vaults`).
 */

export type LinkKind = "markdown" | "html" | "wiki";

/**
 * [Claude] Represents one link in a note: where its target text sits in the note, and what it resolves to.
 */
export interface Link {
	index: number;
	line: number;
	kind: LinkKind;
	start: number;
	length: number;
	target: string;
	/** [Claude] The file or folder that the link reaches, spelled as in the repository, or `undefined` for a broken link. */
	resolved: string | undefined;
}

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

/**
 * [Claude] Represents the outcome of a set of moves: the files that change path, the notes whose text changes, and the
 * report for the caller.
 */
export interface MovePlan {
	relocated: Relocated[];
	/** [Claude] The new text of each note whose links change, keyed by the path of the note after the moves. */
	rewrites: Map<string, string>;
	rewrittenLinkCount: number;
	checkedLinkCount: number;
	/** [Claude] Lines that still mention an old name in plain text, as "path(line)", which the moves do not change. */
	mentions: string[];
}

const excludedSegmentPattern = /(?:^|\/)(?:\.git|\.obsidian|\.trash|node_modules|public|resources)(?:\/|$)/;
/** [Claude] The folder of the blog posts and pages, relative to the root of the vault. */
const blogContentRoot = "blog.michael.gr/content";
const maximumMentionCount = 20;

export function isNote( path: string ): boolean {
	return path.toLowerCase().endsWith( ".md" ) && !isExcluded( path );
}

/**
 * [Claude] Returns whether link handling ignores the path, such as the path of a folder of tools or of
 * generated output.
 */
export function isExcluded( path: string ): boolean {
	return excludedSegmentPattern.test( path );
}

function lower( text: string ): string {
	return text.toLowerCase();
}

function equalPaths( a: string | undefined, b: string | undefined ): boolean {
	return a === undefined || b === undefined ? a === b : lower( a ) === lower( b );
}

function parentOf( path: string ): string {
	const slash = path.lastIndexOf( "/" );
	return slash < 0 ? "" : path.slice( 0, slash );
}

function nameOf( path: string ): string {
	return path.slice( path.lastIndexOf( "/" ) + 1 );
}

function hasExtension( path: string ): boolean {
	const name = nameOf( path.replaceAll( "\\", "/" ) );
	const dot = name.lastIndexOf( "." );
	return dot >= 0 && dot < name.length - 1;
}

function stemOf( name: string ): string {
	const dot = name.lastIndexOf( "." );
	return dot <= 0 ? name : name.slice( 0, dot );
}

function isWithin( path: string, directory: string ): boolean {
	return directory === "" ? path !== "" : lower( path ).startsWith( lower( directory ) + "/" );
}

function endsWithMd( path: string ): boolean {
	return lower( path ).endsWith( ".md" );
}

function decoded( text: string ): string {
	try {
		return decodeURIComponent( text );
	} catch {
		return text;
	}
}

/**
 * [Claude] Returns the path that `relative` reaches from the folder `directory`, or `undefined` if it climbs above the
 * root of the repository; backslashes count as separators, as they do on Windows.
 */
function resolvedPath( directory: string, relative: string ): string | undefined {
	const segments = directory === "" ? [] : directory.split( "/" );
	for( const segment of relative.split( /[\\/]/ ) ) {
		if( segment === "" || segment === "." )
			continue;
		if( segment === ".." ) {
			if( segments.length === 0 )
				return undefined;
			segments.pop();
			continue;
		}
		segments.push( segment );
	}
	return segments.join( "/" );
}

/**
 * [Claude] Represents the Obsidian vaults of a repository: each folder that holds a `.obsidian` folder is the root of
 * a vault, and a file belongs to the vault of the nearest such folder above it.
 * [Claude] A repository without any `.obsidian` folder is treated as one vault at its root, so that wiki links work in
 * repositories that are not Obsidian vaults but use them anyway.
 */
export class Vaults {
	readonly #roots: string[];

	private constructor( roots: string[] ) {
		this.#roots = roots;
	}

	static of( paths: Iterable<string> ): Vaults {
		const roots = new Map<string, string>();
		for( const path of paths ) {
			const segments = path.split( "/" );
			for( let i = 0; i < segments.length - 1; i++ )
				if( lower( segments[i]! ) === ".obsidian" ) {
					const root = segments.slice( 0, i ).join( "/" );
					roots.set( lower( root ), root );
				}
		}
		return new Vaults( roots.size === 0 ? [ "" ] : [ ...roots.values() ] );
	}

	/** [Claude] Returns the root of the vault of the path, as spelled in the repository, or `undefined` for none. */
	rootOf( path: string ): string | undefined {
		let best: string | undefined;
		for( const root of this.#roots )
			if( ( root === "" || isWithin( path, root ) ) && ( best === undefined || root.length > best.length ) )
				best = root;
		return best;
	}
}

function pathInVault( root: string, path: string ): string {
	return root === "" ? path : path.slice( root.length + 1 );
}

function relativePath( fromDirectory: string, to: string ): string {
	const from = fromDirectory === "" ? [] : fromDirectory.split( "/" );
	const target = to === "" ? [] : to.split( "/" );
	let common = 0;
	while( common < from.length && common < target.length && lower( from[common]! ) === lower( target[common]! ) )
		common++;
	const parts = [ ...from.slice( common ).map( () => ".." ), ...target.slice( common ) ];
	return parts.length === 0 ? "." : parts.join( "/" );
}

/**
 * [Claude] Represents the files of the repository at one moment, for resolving links: every file path, every folder
 * that holds a file, and the vaults.
 * [Claude] `vaults` is given separately because the paths that links may reach leave out the `.obsidian` folders, which
 * mark the vaults; when it is omitted, the vaults are worked out from `paths`.
 */
export class FileSet {
	readonly vaults: Vaults;
	readonly #files = new Map<string, string>();
	readonly #directories = new Map<string, string>( [ [ "", "" ] ] );
	readonly #filesByName = new Map<string, string[]>();

	constructor( paths: readonly string[], vaults: Vaults = Vaults.of( paths ) ) {
		this.vaults = vaults;
		for( const path of paths ) {
			const lowered = lower( path );
			this.#files.set( lowered, path );
			const name = nameOf( lowered );
			const named = this.#filesByName.get( name );
			if( named === undefined )
				this.#filesByName.set( name, [ path ] );
			else
				named.push( path );
			for( let slash = lowered.lastIndexOf( "/" ); slash > 0; slash = lowered.lastIndexOf( "/", slash - 1 ) ) {
				const directory = lowered.slice( 0, slash );
				if( this.#directories.has( directory ) )
					break;
				this.#directories.set( directory, path.slice( 0, slash ) );
			}
		}
	}

	/** [Claude] The paths of the folders, in lower case. */
	get directoryKeys(): Iterable<string> {
		return this.#directories.keys();
	}

	isDirectory( path: string ): boolean {
		return this.#directories.has( lower( path ) );
	}

	file( path: string ): string | undefined {
		return this.#files.get( lower( path ) );
	}

	entry( path: string ): string | undefined {
		return this.#files.get( lower( path ) ) ?? this.#directories.get( lower( path ) );
	}

	/**
	 * [Claude] Resolves a wiki link in a note of the vault whose root is `vault` the way Obsidian does: the name is a
	 * path relative to the root of the vault, or any trailing part of one, with ".md" implied when the name has no
	 * extension.
	 * [Claude] Only the files of that vault can match, because Obsidian sees no others.
	 * [Claude] Obsidian picks the shortest path when several files match; the verifier compares targets, so a change of
	 * pick shows up there.
	 */
	resolveWiki( vault: string, name: string ): string | undefined {
		const key = name.replaceAll( "\\", "/" ).replace( /^\/+/, "" );
		if( key === "" )
			return undefined;
		const withExtension = lower( hasExtension( key ) ? key : key + ".md" );
		let best: string | undefined;
		for( const path of this.#filesByName.get( nameOf( withExtension ) ) ?? [] ) {
			if( this.vaults.rootOf( path ) !== vault )
				continue;
			const lowered = lower( pathInVault( vault, path ) );
			if( ( lowered === withExtension || lowered.endsWith( "/" + withExtension ) ) && ( best === undefined || path.length < best.length ) )
				best = path;
		}
		return best;
	}

	/**
	 * [Claude] Resolves a Markdown or HTML link relative to the folder of its note; like Obsidian and the render hook of
	 * the blog, it also accepts a link to a note without its ".md".
	 */
	resolveRelative( directory: string, target: string ): string | undefined {
		const [ pathPart ] = splitSuffix( trimAngles( target.trim() ) );
		if( pathPart === "" )
			return undefined;
		const full = resolvedPath( directory, decoded( pathPart ) );
		if( full === undefined )
			return undefined;
		const found = this.entry( full );
		if( found !== undefined )
			return found;
		return hasExtension( full ) ? undefined : this.file( full + ".md" );
	}
}

function trimAngles( text: string ): string {
	return text.replace( /^[<>]+/, "" ).replace( /[<>]+$/, "" );
}

function splitSuffix( target: string ): [ string, string ] {
	const index = target.search( /[#?]/ );
	return index < 0 ? [ target, "" ] : [ target.slice( 0, index ), target.slice( index ) ];
}

function isLocal( target: string ): boolean {
	const trimmed = trimAngles( target.trim() );
	return trimmed.length > 0 && !trimmed.startsWith( "#" ) && !trimmed.startsWith( "/" ) &&
		!/^[A-Za-z][A-Za-z0-9+.-]*:/.test( trimmed ) && !trimmed.includes( "{{" );
}

/**
 * [Claude] Blanks out fenced code blocks and inline code spans, keeping every offset the same, so that text in code
 * that looks like a link is neither checked nor rewritten.
 */
function maskCode( content: string ): string {
	if( !content.includes( "`" ) && !content.includes( "~~~" ) )
		return content;
	const ranges: [ number, number ][] = [];
	let fence: string | undefined;
	for( let offset = 0; offset <= content.length; ) {
		let end = content.indexOf( "\n", offset );
		if( end < 0 )
			end = content.length;
		const line = content.slice( offset, end );
		const trimmed = line.trimStart();
		const isFenceLine = trimmed.startsWith( "```" ) || trimmed.startsWith( "~~~" );
		if( fence === undefined && isFenceLine ) {
			fence = trimmed.slice( 0, 3 );
			ranges.push( [ offset, end ] );
		} else if( fence !== undefined ) {
			ranges.push( [ offset, end ] );
			if( isFenceLine && trimmed.startsWith( fence ) )
				fence = undefined;
		} else if( line.includes( "`" ) )
			addInlineCodeRanges( ranges, offset, line );
		offset = end + 1;
	}
	const parts: string[] = [];
	let position = 0;
	for( const [ start, end ] of ranges ) {
		parts.push( content.slice( position, start ), content.slice( start, end ).replace( /[^\r\n]/g, " " ) );
		position = end;
	}
	parts.push( content.slice( position ) );
	return parts.join( "" );
}

function addInlineCodeRanges( ranges: [ number, number ][], offset: number, line: string ): void {
	let i = line.indexOf( "`" );
	while( i >= 0 && i < line.length ) {
		let run = 0;
		while( i + run < line.length && line[i + run] === "`" )
			run++;
		const close = line.indexOf( "`".repeat( run ), i + run );
		if( close < 0 ) {
			i = line.indexOf( "`", i + run );
			continue;
		}
		ranges.push( [ offset + i, offset + close + run ] );
		i = line.indexOf( "`", close + run );
	}
}

/**
 * [Claude] Returns whether the parts of the note where a link target can stand mention any of the names: the rest of
 * the line after "](", "[[" or "]:", and the quoted value of a `src` or `href` attribute.
 * [Claude] This looks at a small part of the text, which keeps the search for affected notes cheap enough to run over
 * the whole repository in the CPU time of a Worker.
 */
function linkTextMentions( content: string, names: RegExp ): boolean {
	for( const marker of [ "](", "[[", "]:" ] ) {
		let testedUpTo = -1;
		for( let i = content.indexOf( marker ); i >= 0; i = content.indexOf( marker, i + 2 ) ) {
			if( i < testedUpTo )
				continue;
			let end = content.indexOf( "\n", i );
			if( end < 0 )
				end = content.length;
			if( names.test( content.slice( i, end ) ) )
				return true;
			testedUpTo = end;
		}
	}
	for( let i = content.indexOf( "=" ); i >= 0; i = content.indexOf( "=", i + 1 ) ) {
		let open = i + 1;
		while( open < content.length && /\s/.test( content[open]! ) )
			open++;
		if( content[open] !== "\"" )
			continue;
		let nameEnd = i;
		while( nameEnd > 0 && /\s/.test( content[nameEnd - 1]! ) )
			nameEnd--;
		const attribute = /(?:^|[^\w])(?:src|href)$/i.test( content.slice( Math.max( 0, nameEnd - 5 ), nameEnd ) );
		if( !attribute )
			continue;
		const close = content.indexOf( "\"", open + 1 );
		if( names.test( content.slice( open, close < 0 ? content.length : close ) ) )
			return true;
	}
	return false;
}

/**
 * [Claude] Returns the span of the destination of an inline link that starts at `position`, right after "](": either in
 * angle brackets, or up to the first unbalanced ")" on the same line, without a trailing title in quotes.
 * [Claude] Spaces are allowed in it because Obsidian accepts them (`[x](My Note.md)`), although CommonMark does not.
 */
function markdownTargetSpan( text: string, position: number ): [ number, number ] | undefined {
	if( text[position] === "<" ) {
		const close = text.indexOf( ">", position );
		const newline = text.indexOf( "\n", position );
		return close < 0 || ( newline >= 0 && newline < close ) ? undefined : [ position + 1, close - position - 1 ];
	}
	let depth = 0;
	let end = position;
	for( ; end < text.length; end++ ) {
		const c = text[end];
		if( c === "\n" || c === "\r" )
			return undefined;
		if( c === "(" )
			depth++;
		else if( c === ")" ) {
			if( depth === 0 )
				break;
			depth--;
		}
	}
	if( end >= text.length )
		return undefined;
	const title = /\s+("[^"]*"|'[^']*')\s*$/.exec( text.slice( position, end ) );
	let length = title !== null ? title.index : end - position;
	while( length > 0 && /\s/.test( text[position + length - 1]! ) )
		length--;
	return length > 0 && !/\s/.test( text[position]! ) ? [ position, length ] : undefined;
}

function lineStarts( content: string ): number[] {
	const starts = [ 0 ];
	for( let i = content.indexOf( "\n" ); i >= 0; i = content.indexOf( "\n", i + 1 ) )
		starts.push( i + 1 );
	return starts;
}

function lineAt( starts: number[], position: number ): number {
	let low = 0;
	let high = starts.length - 1;
	while( low < high ) {
		const middle = ( low + high + 1 ) >> 1;
		if( starts[middle]! <= position )
			low = middle;
		else
			high = middle - 1;
	}
	return low + 1;
}

/**
 * [Claude] Returns the links of a note in the order they appear: inline Markdown links, reference definitions, HTML
 * `src` and `href` attributes, and wiki links; links to web addresses and anchors within the note are left out.
 */
export function parseLinks( notePath: string, content: string, files: FileSet ): Link[] {
	return resolvedLinks( findLinks( content ), notePath, files );
}

function findLinks( content: string ): Link[] {
	const masked = maskCode( content );
	const starts = lineStarts( content );
	const links: Link[] = [];
	const add = ( kind: LinkKind, start: number, length: number, target: string ) =>
		links.push( { index: 0, line: lineAt( starts, start ), kind, start, length, target, resolved: undefined } );

	for( let i = masked.indexOf( "](" ); i >= 0; i = masked.indexOf( "](", i + 2 ) ) {
		const span = markdownTargetSpan( masked, i + 2 );
		if( span === undefined )
			continue;
		const target = content.substr( span[0], span[1] );
		if( isLocal( target ) )
			add( "markdown", span[0], span[1], target );
	}
	if( masked.includes( "]:" ) )
		for( const match of masked.matchAll( /^[ \t]{0,3}\[[^\]^\n][^\]\n]*\]:[ \t]*(\S+)/dgm ) ) {
			const [ start, end ] = match.indices![1]!;
			const target = content.slice( start, end );
			if( isLocal( target ) )
				add( "markdown", start, end - start, target );
		}
	if( masked.includes( "=" ) )
		for( const match of masked.matchAll( /\b(?:src|href)\s*=\s*"([^"]*)"/dgi ) ) {
			const [ start, end ] = match.indices![1]!;
			const target = content.slice( start, end );
			if( isLocal( target ) )
				add( "html", start, end - start, target );
		}
	if( masked.includes( "[[" ) )
		for( const match of masked.matchAll( /\[\[([^[\]\n|#]*)(#[^[\]\n|]*)?(\|[^[\]\n]*)?\]\]/dg ) ) {
			const [ start, end ] = match.indices![1]!;
			const target = content.slice( start, end );
			if( target.trim() !== "" )
				add( "wiki", start, end - start, target );
		}
	links.sort( ( a, b ) => a.start - b.start );
	links.forEach( ( link, index ) => link.index = index );
	return links;
}

/**
 * [Claude] Resolves the links of a note; a note outside every vault has no wiki links, because only Obsidian reads
 * them, so text that looks like one is left out.
 */
function resolvedLinks( links: Link[], notePath: string, files: FileSet ): Link[] {
	const directory = parentOf( notePath );
	const vault = files.vaults.rootOf( notePath );
	return links.filter( link => link.kind !== "wiki" || vault !== undefined ).map( ( link, index ) => ( {
		...link,
		index,
		resolved: link.kind === "wiki" ? files.resolveWiki( vault!, link.target.trim() ) : files.resolveRelative( directory, link.target )
	} ) );
}

/**
 * [Claude] Maps paths from before a set of moves to after them; each move relocates a file, or a folder with
 * everything in it.
 */
export class Relocation {
	readonly moves: readonly Move[];
	readonly #loweredSources: string[];

	constructor( moves: readonly Move[] ) {
		this.moves = moves;
		this.#loweredSources = moves.map( move => lower( move.from ) );
	}

	moveOf( path: string ): Move | undefined {
		const lowered = lower( path );
		for( let i = 0; i < this.moves.length; i++ ) {
			const source = this.#loweredSources[i]!;
			if( lowered.startsWith( source ) && ( lowered.length === source.length || lowered[source.length] === "/" ) )
				return this.moves[i];
		}
		return undefined;
	}

	map( path: string ): string {
		const move = this.moveOf( path );
		if( move === undefined )
			return path;
		return equalPaths( path, move.from ) ? move.to : move.to + path.slice( move.from.length );
	}
}

function newTarget( link: Link, notePath: string, relocation: Relocation, after: FileSet ): string | undefined {
	const oldTarget = link.resolved!;
	const target = relocation.map( oldTarget );
	const newDirectory = parentOf( relocation.map( notePath ) );
	// [Claude] Keep a wiki link by bare name as written while the file name stays the same; if the move makes the name
	// resolve to another file, the verifier catches it.
	if( link.kind === "wiki" ) {
		const bareNameKept = !/[\\/]/.test( link.target ) && equalPaths( nameOf( oldTarget ), nameOf( target ) );
		if( target === oldTarget || bareNameKept )
			return undefined;
		const hasPath = /[\\/]/.test( link.target );
		let name = hasPath ? pathInVault( after.vaults.rootOf( target ) ?? "", target ) : nameOf( target );
		if( !hasExtension( link.target.trim() ) && endsWithMd( name ) )
			name = name.slice( 0, -3 );
		return name;
	}
	const angle = link.target.startsWith( "<" );
	const raw = angle ? link.target.slice( 1, -1 ) : link.target;
	const [ oldPathPart, suffix ] = splitSuffix( raw );
	const decodedOldPath = decoded( oldPathPart );
	// [Claude] Keep the link as written when it still reaches the moved target from the moved note, as links inside a
	// moved folder do.
	if( equalPaths( resolvedPath( newDirectory, decodedOldPath ), target ) )
		return undefined;
	// [Claude] Prefer the link as written with only the renamed segment replaced (so that `../../2025/x` stays in that
	// form instead of becoming `../x`), when that still reaches the target; otherwise use the shortest relative path,
	// as Obsidian does.
	let relative = relativePath( newDirectory, target );
	const move = relocation.moveOf( oldTarget );
	if( move !== undefined ) {
		const oldName = nameOf( move.from );
		const newName = nameOf( move.to );
		const segments = decodedOldPath.split( "/" );
		const renamed = segments.findIndex( segment => equalPaths( segment, oldName ) || equalPaths( segment, stemOf( oldName ) ) );
		if( renamed >= 0 ) {
			segments[renamed] = equalPaths( segments[renamed], oldName ) ? newName : stemOf( newName );
			const candidate = segments.join( "/" );
			if( equalPaths( resolvedPath( newDirectory, candidate ), target ) )
				relative = candidate.replace( /\/+$/, "" );
		}
	}
	if( oldPathPart.startsWith( "./" ) && !relative.startsWith( "../" ) && !relative.startsWith( "./" ) )
		relative = "./" + relative;
	if( oldPathPart.endsWith( "/" ) )
		relative += "/";
	if( !hasExtension( decodedOldPath ) && endsWithMd( relative ) )
		relative = relative.slice( 0, -3 );
	// [Claude] Write spaces as %20, as Obsidian does, unless the link was written with raw spaces.
	const encoded = oldPathPart.includes( "%" ) || ( !angle && link.kind === "markdown" && !oldPathPart.includes( " " ) );
	if( encoded )
		relative = relative.replaceAll( "%", "%25" ).replaceAll( " ", "%20" );
	const result = relative + suffix;
	return angle ? `<${result}>` : result;
}

function rewritten( content: string, notePath: string, links: Link[], relocation: Relocation, after: FileSet ):
	{ text: string; count: number } {
	let text = content;
	let count = 0;
	for( const link of [ ...links ].sort( ( a, b ) => b.start - a.start ) ) {
		if( link.resolved === undefined )
			continue;
		const replacement = newTarget( link, notePath, relocation, after );
		if( replacement === undefined || replacement === link.target )
			continue;
		text = text.slice( 0, link.start ) + replacement + text.slice( link.start + link.length );
		count++;
	}
	return { text, count };
}

function escapedForRegex( text: string ): string {
	return text.replace( /[.*+?^${}()|[\]\\]/g, "\\$&" );
}

/**
 * [Claude] Returns the spellings under which a name can appear in a link: as is, with spaces as %20, and fully
 * percent-encoded.
 */
function spellings( name: string ): string[] {
	const result = [ name, name.replaceAll( " ", "%20" ) ];
	try {
		result.push( encodeURI( name ), encodeURIComponent( name ) );
	} catch {
		// [Claude] Ignore a name with a lone surrogate, which has no percent-encoded form.
	}
	return result;
}

/**
 * [Claude] Refuses moves that would change the web address of a blog post or page, because the old address must then go
 * into the `aliases` of the bundle, which vault-links does on the PC and this server does not.
 */
function refuseBlogRenames( relocation: Relocation, relocatedPaths: string[], vaults: Vaults ): void {
	for( const path of relocatedPaths ) {
		const vault = vaults.rootOf( path );
		if( vault === undefined || lower( nameOf( path ) ) !== "index.md" )
			continue;
		const contentRoot = vault === "" ? blogContentRoot : `${vault}/${blogContentRoot}`;
		if( !isWithin( path, contentRoot ) )
			continue;
		const bundle = parentOf( path );
		const newBundle = parentOf( relocation.map( path ) );
		const section = bundle.slice( contentRoot.length + 1 ).split( "/" )[0]!;
		if( !equalPaths( nameOf( bundle ), nameOf( newBundle ) ) || !isWithin( newBundle, `${contentRoot}/${section}` ) )
			throw new ToolFailure( `Moving "${bundle}" would change the web address of a blog post; ` +
				"that needs an alias, so do it with vault-links on the PC." );
	}
}

function vaultDescription( root: string | undefined ): string {
	return root === undefined ? "outside every Obsidian vault" :
		root === "" ? "the Obsidian vault at the root of the repository" : `the Obsidian vault "${root}"`;
}

/**
 * [Claude] Refuses moves that take a file into a vault, out of one, or from one vault to another, because the wiki
 * links to and from the file would then have to be resolved and written against another root, or not at all.
 * [Claude] A move of a whole vault, `.obsidian` folder included, keeps each file in its vault, so it is allowed.
 */
function refuseVaultChanges( relocation: Relocation, relocated: Relocated[], before: Vaults, after: Vaults ): void {
	for( const { from, to } of relocated ) {
		const oldRoot = before.rootOf( from );
		const newRoot = after.rootOf( to );
		const expectedRoot = oldRoot === undefined ? undefined : relocation.map( oldRoot );
		if( !equalPaths( expectedRoot, newRoot ) )
			throw new ToolFailure( `Moving "${from}" to "${to}" would take it from ${vaultDescription( oldRoot )} to ` +
				`${vaultDescription( newRoot )}; this server moves files only within one vault, or only outside of every ` +
				"vault, because wiki links resolve relative to the root of the vault." );
	}
}

/**
 * [Claude] Checks the moves and returns their final form: each source spelled as in the repository, each destination
 * free, and no two sources overlapping.
 */
function checkedMoves( moves: Move[], linkedFiles: FileSet, allPaths: string[] ): Move[] {
	const result: Move[] = [];
	let allFiles: FileSet | undefined;
	for( const move of moves ) {
		const from = linkedFiles.entry( move.from ) ?? ( allFiles ??= new FileSet( allPaths ) ).entry( move.from );
		if( from === undefined || from === "" )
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
 * [Claude] Plans a set of moves, applied together: which files change path, and how every link to them, and every link
 * inside them, must change so that it still reaches the same target.
 * [Claude] `allPaths` lists every file of the repository; `notes` holds the text of every note (see `isNote`).
 * [Claude] Only the moved notes, and the notes whose links mention a relocated name or a folder that appears or
 * disappears, can hold a link whose target changes, so only those are parsed; this keeps the work within the CPU time
 * of a Worker.
 * [Claude] After rewriting, it parses those notes again against the files as they will be, and refuses the whole plan if
 * any link would reach anything other than the moved copy of its old target.
 */
export function planMoves( allPaths: string[], notes: ReadonlyMap<string, string>, moves: Move[] ): MovePlan {
	const linked = allPaths.map( path => !isExcluded( path ) );
	const linkedPaths = allPaths.filter( ( _, i ) => linked[i] );
	const beforeVaults = Vaults.of( allPaths );
	const before = new FileSet( linkedPaths, beforeVaults );
	const relocation = new Relocation( checkedMoves( moves, before, allPaths ) );

	const mappedPaths = allPaths.map( path => relocation.map( path ) );
	const relocated: Relocated[] = [];
	const finalPaths = new Map<string, string>();
	for( let i = 0; i < allPaths.length; i++ ) {
		const from = allPaths[i]!;
		const to = mappedPaths[i]!;
		if( to !== from )
			relocated.push( { from, to } );
		const key = lower( to );
		if( finalPaths.has( key ) )
			throw new ToolFailure( `"${to}" already exists.` );
		finalPaths.set( key, to );
	}
	const afterVaults = Vaults.of( mappedPaths );
	refuseVaultChanges( relocation, relocated, beforeVaults, afterVaults );
	refuseBlogRenames( relocation, relocated.map( ( { from } ) => from ), beforeVaults );
	const after = new FileSet( mappedPaths.filter( ( _, i ) => linked[i] ), afterVaults );
	for( const { to } of relocated ) {
		if( after.isDirectory( to ) )
			throw new ToolFailure( `"${to}" would be both a file and a folder.` );
		for( let directory = parentOf( to ); directory !== ""; directory = parentOf( directory ) )
			if( finalPaths.has( lower( directory ) ) )
				throw new ToolFailure( `"${finalPaths.get( lower( directory ) )}" would be both a file and a folder.` );
	}

	const names = new Set<string>();
	for( const move of relocation.moves )
		names.add( nameOf( move.from ) ).add( nameOf( move.to ) );
	for( const { from, to } of relocated )
		names.add( stemOf( nameOf( from ) ) ).add( stemOf( nameOf( to ) ) );
	for( const directory of before.directoryKeys )
		if( !after.isDirectory( directory ) )
			names.add( nameOf( directory ) );
	for( const directory of after.directoryKeys )
		if( !before.isDirectory( directory ) )
			names.add( nameOf( directory ) );
	const needles = [ ...new Set( [ ...names ].filter( name => name !== "" ).flatMap( spellings ) ) ];
	const needlePattern = new RegExp( needles.map( escapedForRegex ).join( "|" ), "i" );

	const rewrites = new Map<string, string>();
	const afterTexts = new Map<string, string>();
	let rewrittenLinkCount = 0;
	let checkedLinkCount = 0;
	const problems: string[] = [];
	for( const [ notePath, content ] of notes ) {
		const newPath = relocation.map( notePath );
		if( newPath === notePath && !linkTextMentions( content, needlePattern ) )
			continue;
		const foundLinks = findLinks( content );
		const oldLinks = resolvedLinks( foundLinks, notePath, before );
		const { text, count } = rewritten( content, notePath, oldLinks, relocation, after );
		if( count > 0 ) {
			rewrites.set( newPath, text );
			rewrittenLinkCount += count;
		}
		afterTexts.set( newPath, text );
		const newLinks = resolvedLinks( count > 0 ? findLinks( text ) : foundLinks, newPath, after );
		checkedLinkCount += newLinks.length;
		if( oldLinks.length !== newLinks.length ) {
			problems.push( `${newPath}: ${oldLinks.length} links before, ${newLinks.length} after.` );
			continue;
		}
		for( let i = 0; i < oldLinks.length; i++ ) {
			const oldLink = oldLinks[i]!;
			const newLink = newLinks[i]!;
			const expected = oldLink.resolved === undefined ? undefined : relocation.map( oldLink.resolved );
			if( !equalPaths( expected, newLink.resolved ) )
				problems.push( `${newPath}(${newLink.line}): "${newLink.target}" would reach ${newLink.resolved ?? "nothing"}, ` +
					`instead of ${expected ?? "nothing"}.` );
		}
	}
	if( problems.length > 0 )
		throw new ToolFailure( `Nothing was moved, because ${problems.length} links would change their target:\n` +
			problems.slice( 0, maximumMentionCount ).join( "\n" ) );
	const finalTexts = new Map( [ ...notes ].map( ( [ path, text ] ) => {
		const newPath = relocation.map( path );
		return [ newPath, afterTexts.get( newPath ) ?? text ];
	} ) );
	return { relocated, rewrites, rewrittenLinkCount, checkedLinkCount, mentions: mentions( relocation, finalTexts ) };
}

/**
 * [Claude] Lists the lines that still mention an old name after the moves, for a person to check: the parent folder and
 * name together, and the name alone only when it is long enough to be distinctive, so that a short name like
 * "Research" does not match every sentence that uses the word.
 */
function mentions( relocation: Relocation, texts: ReadonlyMap<string, string> ): string[] {
	const distinctiveNameLength = 16;
	const needles: string[] = [];
	const aliasLines = new Set<string>();
	for( const move of relocation.moves ) {
		const subject = lower( nameOf( move.from ) ) === "index.md" ? parentOf( move.from ) : move.from;
		const name = nameOf( subject );
		// [Claude] Look only for the plain spelling, because the spellings with %20 occur in links, which are rewritten.
		needles.push( `${nameOf( parentOf( subject ) )}/${name}` );
		// [Claude] Look for a note also by its name without ".md", because that is how text refers to a note.
		const shortName = endsWithMd( name ) ? name.slice( 0, -3 ) : name;
		if( shortName.length >= distinctiveNameLength )
			needles.push( shortName );
		aliasLines.add( `- /post/${name}/` );
	}
	// [Claude] Match case exactly, because a search that ignores case over every note would cost more CPU time than the
	// rest of the move; this list is only a hint for a person.
	const pattern = new RegExp( [ ...new Set( needles ) ].map( escapedForRegex ).join( "|" ) );
	const result: string[] = [];
	for( const [ path, text ] of texts ) {
		if( !pattern.test( text ) )
			continue;
		const lines = text.split( "\n" );
		for( let i = 0; i < lines.length && result.length < maximumMentionCount; i++ )
			if( pattern.test( lines[i]! ) && !aliasLines.has( lines[i]!.trim() ) )
				result.push( `${path}(${i + 1})` );
	}
	return result;
}
