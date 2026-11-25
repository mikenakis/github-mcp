/*
 * [Claude] Reads the front matter of Markdown notes and finds the notes whose front matter meets a set of conditions.
 */
import { parse } from "yaml";
import { maximumMatchCount } from "./search.ts";

/**
 * [Claude] Represents the front matter of a note as the values of each field, keyed by the name of the field in lower
 * case: a list gives its items, an empty field gives no values, and any other field gives its one value, all as text.
 */
export type FrontMatter = Record<string, string[]>;

const frontMatterPattern = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

function valueTexts( value: unknown ): string[] {
	if( value === null || value === undefined )
		return [];
	if( Array.isArray( value ) )
		return value.flatMap( valueTexts );
	if( typeof value === "object" )
		return [ JSON.stringify( value ) ];
	return [ String( value ) ];
}

/**
 * [Claude] Returns the front matter of the text, or `undefined` if the text has none, or front matter that is not a
 * YAML mapping.
 */
export function parseFrontMatter( text: string ): FrontMatter | undefined {
	const match = frontMatterPattern.exec( text.startsWith( "﻿" ) ? text.slice( 1 ) : text );
	if( match === null )
		return undefined;
	let parsed: unknown;
	try {
		// [Claude] Keep dates such as 2026-11-14 as written, because the "core" schema of YAML 1.2 has no timestamps.
		parsed = parse( match[1]!, { schema: "core" } );
	} catch {
		return undefined;
	}
	if( parsed === null )
		return {};
	if( typeof parsed !== "object" || Array.isArray( parsed ) )
		return undefined;
	const result: FrontMatter = {};
	for( const [ key, value ] of Object.entries( parsed as Record<string, unknown> ) )
		result[key.trim().toLowerCase()] = valueTexts( value );
	return result;
}

export const conditionTests = [ "equals", "not_equals", "contains", "not_contains", "empty", "not_empty" ] as const;

export interface Condition {
	readonly field: string;
	readonly test: typeof conditionTests[number];
	readonly value?: string | undefined;
}

/**
 * [Claude] Returns the text in the form in which values are compared: trimmed, in lower case, and without a leading
 * "#", so that a tag matches whether or not the caller writes it the way Obsidian shows it.
 */
function normalized( text: string ): string {
	return text.trim().toLowerCase().replace( /^#/, "" );
}

/**
 * [Claude] Returns whether a value of the field equals the expected value.
 * In the field `tags`, a value also equals each of the tags nested under it, as a tag search in Obsidian does, so
 * "errands" equals "errands/kind/bank".
 */
function valueEquals( field: string, value: string, expected: string ): boolean {
	return value === expected || ( field === "tags" && value.startsWith( expected + "/" ) );
}

function meets( frontMatter: FrontMatter, condition: Condition ): boolean {
	const field = condition.field.trim().toLowerCase();
	const values = ( frontMatter[field] ?? [] ).map( normalized ).filter( value => value !== "" );
	const expected = normalized( condition.value ?? "" );
	switch( condition.test ) {
		case "equals": return values.some( value => valueEquals( field, value, expected ) );
		case "not_equals": return !values.some( value => valueEquals( field, value, expected ) );
		case "contains": return values.some( value => value.includes( expected ) );
		case "not_contains": return !values.some( value => value.includes( expected ) );
		case "empty": return values.length === 0;
		case "not_empty": return values.length > 0;
	}
}

/**
 * [Claude] Returns the reason why the conditions cannot be tested, or `undefined` if they can: every test except
 * `empty` and `not_empty` needs a value.
 */
export function conditionsProblem( conditions: readonly Condition[] ): string | undefined {
	for( const condition of conditions ) {
		const needsValue = condition.test !== "empty" && condition.test !== "not_empty";
		if( needsValue && normalized( condition.value ?? "" ) === "" )
			return `The condition on "${condition.field}" with the test "${condition.test}" needs a value.`;
		if( !needsValue && condition.value !== undefined )
			return `The condition on "${condition.field}" with the test "${condition.test}" takes no value.`;
	}
	return undefined;
}

export interface NoteQuery {
	readonly conditions: readonly Condition[];
	/** [Claude] The fields whose values the result shows beside the path of each note. */
	readonly fields: readonly string[];
	readonly countOnly: boolean;
}

function plural( count: number, singular: string, pluralForm: string ): string {
	return `${count} ${count === 1 ? singular : pluralForm}`;
}

/**
 * [Claude] Returns the notes, of those that have front matter, that meet every condition: their number, and unless
 * only the number is asked for, their paths in order, each with the values of the fields asked for.
 * After `maximumMatchCount` notes it stops listing them, and a notice at the top says so.
 */
export function noteQueryResult( notes: ReadonlyMap<string, FrontMatter | undefined>, query: NoteQuery ): string {
	const matching = [ ...notes ]
		.filter( ( entry ): entry is [ string, FrontMatter ] => entry[1] !== undefined &&
			query.conditions.every( condition => meets( entry[1]!, condition ) ) )
		.sort( ( a, b ) => a[0].localeCompare( b[0] ) );
	const total = `${plural( matching.length, "note matches", "notes match" )}.`;
	if( query.countOnly || matching.length === 0 )
		return total;
	const lines = matching.slice( 0, maximumMatchCount ).map( ( [ path, frontMatter ] ) => {
		const shown = query.fields.map( field => `${field}: ${( frontMatter[field.trim().toLowerCase()] ?? [] ).join( ", " )}` );
		return shown.length === 0 ? path : `${path} | ${shown.join( " | " )}`;
	} );
	const header = matching.length > maximumMatchCount
		? `TRUNCATED: ${total} Only the first ${maximumMatchCount} are listed. Add conditions or a folder to narrow it.`
		: total;
	return [ header, "", ...lines ].join( "\n" );
}
