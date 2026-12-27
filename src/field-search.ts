/*
 * [Claude] Finds the files that have lines of the form "field: value" whose values meet a set of conditions, and sorts
 * them by such values.
 */
import { maximumPathMatchCount } from "./search.ts";

export const fieldTests = [ "equals", "not_equals", "less", "greater", "less_or_equal", "greater_or_equal", "contains",
	"matches", "missing" ] as const;

export type FieldTest = typeof fieldTests[number];

/**
 * [Claude] Names the lines that hold the values of a field: the lines that start, after any indentation, with `field`
 * and then `divider`, with optional spaces between them.
 * With `list`, the values are instead the items of the lines that start with "- " right under such a line, as in a
 * list of tags.
 */
export interface FieldSelector {
	readonly field: string;
	readonly divider: string;
	readonly list: boolean;
	readonly caseInsensitive: boolean;
}

export interface FieldCondition extends FieldSelector {
	readonly test: FieldTest;
	readonly value: string | undefined;
	readonly numeric: boolean;
	readonly not: boolean;
}

export interface SortKey {
	readonly field: string;
	readonly divider: string;
	readonly numeric: boolean;
	readonly descending: boolean;
}

export interface FieldQuery {
	readonly conditions: readonly FieldCondition[];
	readonly sort: readonly SortKey[];
}

const listItemPattern = /^\s*-(?:\s+(.*))?$/;

function folded( text: string, caseInsensitive: boolean ): string {
	return caseInsensitive ? text.toLowerCase() : text;
}

/**
 * [Claude] Returns the values of the field in the lines, trimmed, in order; a blank value is no value, so that a field
 * left blank, such as an empty `completed:`, compares like a missing one instead of as less than every value.
 */
function fieldValues( lines: readonly string[], selector: FieldSelector ): string[] {
	const field = folded( selector.field, selector.caseInsensitive );
	const values: string[] = [];
	for( let i = 0; i < lines.length; i++ ) {
		const line = lines[i]!.trimStart();
		if( !folded( line, selector.caseInsensitive ).startsWith( field ) )
			continue;
		const rest = line.slice( field.length ).trimStart();
		if( !rest.startsWith( selector.divider ) )
			continue;
		if( !selector.list ) {
			values.push( rest.slice( selector.divider.length ).trim() );
			continue;
		}
		for( let j = i + 1; j < lines.length; j++ ) {
			const item = listItemPattern.exec( lines[j]! );
			if( item === null )
				break;
			values.push( ( item[1] ?? "" ).trim() );
		}
	}
	return values.filter( value => value !== "" );
}

/**
 * [Claude] Returns the number that the text spells, or `undefined` if it spells none; `Number` alone would read a blank
 * text as 0.
 */
function numberOf( text: string ): number | undefined {
	const number = text.trim() === "" ? NaN : Number( text );
	return Number.isFinite( number ) ? number : undefined;
}

/**
 * [Claude] Compares two values as plain strings, by their UTF-16 code units, so that dates written year-month-day sort
 * in time order; `localeCompare` would apply the collation rules of a language instead.
 */
function compareStrings( a: string, b: string ): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * [Claude] Returns the regular expression of a `matches` condition, or the error message of JavaScript if the value is
 * not a valid one.
 * The expression is unanchored, as in grep, so a caller who wants the whole value to match writes "^" and "$".
 */
function patternOf( condition: FieldCondition ): RegExp | string {
	try {
		return new RegExp( condition.value ?? "", condition.caseInsensitive ? "iu" : "u" );
	} catch( error ) {
		return error instanceof Error ? error.message : String( error );
	}
}

/**
 * [Claude] Is the compiled expression of each `matches` condition, so that it is compiled once per query instead of
 * once per value.
 */
const patterns = new WeakMap<FieldCondition, RegExp>();

function valueMeets( value: string, condition: FieldCondition ): boolean {
	if( condition.test === "matches" ) {
		let pattern = patterns.get( condition );
		if( pattern === undefined ) {
			const compiled = patternOf( condition );
			if( typeof compiled === "string" )
				throw new Error( compiled );
			pattern = compiled;
			patterns.set( condition, pattern );
		}
		return pattern.test( value );
	}
	const expected = folded( condition.value ?? "", condition.caseInsensitive );
	const actual = folded( value, condition.caseInsensitive );
	if( condition.test === "contains" )
		return actual.includes( expected );
	let order: number;
	if( condition.numeric ) {
		const number = numberOf( actual );
		if( number === undefined )
			return false;
		order = number - numberOf( expected )!;
	} else
		order = compareStrings( actual, expected );
	switch( condition.test ) {
		case "equals": return order === 0;
		case "not_equals": return order !== 0;
		case "less": return order < 0;
		case "greater": return order > 0;
		case "less_or_equal": return order <= 0;
		case "greater_or_equal": return order >= 0;
		case "missing": throw new Error( "unreachable" );
	}
}

function meets( lines: readonly string[], condition: FieldCondition ): boolean {
	const values = fieldValues( lines, condition );
	const holds = condition.test === "missing" ? values.length === 0 : values.some( value => valueMeets( value, condition ) );
	return holds !== condition.not;
}

/**
 * [Claude] Returns the reason why the conditions and sort keys cannot be used, or `undefined` if they can.
 */
export function fieldQueryProblem( query: FieldQuery ): string | undefined {
	for( const condition of query.conditions ) {
		const name = `The condition on "${condition.field}" with the test "${condition.test}"`;
		if( condition.test === "missing" ) {
			if( condition.value !== undefined )
				return `${name} takes no value.`;
			if( condition.numeric )
				return `${name} cannot be numeric.`;
			continue;
		}
		if( condition.value === undefined || condition.value.trim() === "" )
			return `${name} needs a value.`;
		if( condition.numeric && ( condition.test === "contains" || condition.test === "matches" ) )
			return `${name} cannot be numeric.`;
		if( condition.test === "matches" ) {
			const compiled = patternOf( condition );
			if( typeof compiled === "string" )
				return `${name} has a value that is not a valid regular expression: ${compiled}`;
		}
		if( condition.numeric && numberOf( condition.value ) === undefined )
			return `${name} is numeric, but its value "${condition.value}" is not a number.`;
	}
	return undefined;
}

/**
 * [Claude] Represents the sort value of a file for one key: the first value of the field, as a number for a numeric
 * key, or `undefined` when the file has no such value, or no number for a numeric key.
 */
type SortValue = string | number | undefined;

function sortValue( lines: readonly string[], key: SortKey ): SortValue {
	const first = fieldValues( lines, { field: key.field, divider: key.divider, list: false, caseInsensitive: false } )[0];
	return first === undefined ? undefined : key.numeric ? numberOf( first ) : first;
}

/**
 * [Claude] Compares the sort values of two files for one key, putting a file without a value after every file with one,
 * in either direction.
 */
function compareSortValues( a: SortValue, b: SortValue, key: SortKey ): number {
	if( a === undefined || b === undefined )
		return a === b ? 0 : a === undefined ? 1 : -1;
	const order = typeof a === "number" && typeof b === "number" ? a - b : compareStrings( String( a ), String( b ) );
	return key.descending ? -order : order;
}

/**
 * [Claude] Returns the paths of the files that meet every condition, ordered by the sort keys, the first key deciding
 * and each next one only breaking ties, and then by path.
 */
export function findFiles( texts: ReadonlyMap<string, string>, query: FieldQuery ): string[] {
	const found: { path: string; values: SortValue[] }[] = [];
	for( const [ path, text ] of texts ) {
		const lines = text.split( "\n" ).map( line => line.replace( /\r$/, "" ) );
		if( query.conditions.every( condition => meets( lines, condition ) ) )
			found.push( { path, values: query.sort.map( key => sortValue( lines, key ) ) } );
	}
	found.sort( ( a, b ) => {
		for( let i = 0; i < query.sort.length; i++ ) {
			const order = compareSortValues( a.values[i], b.values[i], query.sort[i]! );
			if( order !== 0 )
				return order;
		}
		return a.path.localeCompare( b.path );
	} );
	return found.map( file => file.path );
}

function matchTotal( count: number ): string {
	return count === 1 ? "1 file matches." : `${count} files match.`;
}

/**
 * [Claude] Returns how many files match and their paths in order.
 * After `maximumPathMatchCount` paths it stops listing them, and a notice at the top says so.
 */
export function findFilesResult( texts: ReadonlyMap<string, string>, query: FieldQuery ): string {
	const paths = findFiles( texts, query );
	const total = matchTotal( paths.length );
	if( paths.length === 0 )
		return total;
	const header = paths.length > maximumPathMatchCount
		? `TRUNCATED: ${total} Only the first ${maximumPathMatchCount} are listed. Add conditions or a folder to narrow it, or ` +
			"use count_files to count them."
		: total;
	return [ header, "", ...paths.slice( 0, maximumPathMatchCount ) ].join( "\n" );
}

export function countFilesResult( texts: ReadonlyMap<string, string>, query: FieldQuery ): string {
	return matchTotal( findFiles( texts, { conditions: query.conditions, sort: [] } ).length );
}
