import { BodyshopError } from "./errors.ts";

/** Whether a value is a plain object, as JSON parsing or an object literal creates; class instances do not count. */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const prototype = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

/**
 * Parses a command value. Valid JSON keeps its JSON type (`0.5`, `true`, `null`, `"max"`, `{"a": 1}`);
 * any other text becomes a string, so `max` and `"max"` both produce the string "max".
 */
export function parseValue(raw: string): unknown {
	const text = raw.trim();
	if (text === "")
		throw new BodyshopError("The value is empty. Use unset to remove an override or drop to remove a field.");
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return text;
	}
	assertFinite(value, text);
	return value;
}

/** JSON.parse turns literals such as 1e400 into Infinity, which JSON.stringify would then send as null. */
function assertFinite(value: unknown, text: string): void {
	if (!isFiniteJson(value)) {
		throw new BodyshopError(
			`The value ${text} has a number that does not fit in a finite number, or nests deeper than ${MAX_VALUE_DEPTH} levels.`,
		);
	}
}

/**
 * Deepest array or object nesting a value may have. Session files are parsed with JSON.parse, which
 * accepts deeper values than recursive validation could walk; the limit applies to commands and
 * restored snapshots alike.
 */
export const MAX_VALUE_DEPTH = 64;

/**
 * Whether a value survives a JSON round trip unchanged and nests at most MAX_VALUE_DEPTH levels:
 * null, booleans, strings, finite numbers, and arrays and plain objects of those. Session files are parsed with JSON.parse, which turns
 * literals such as 1e400 into Infinity; JSON.stringify would then send null.
 */
export function isFiniteJson(value: unknown, depth = 0): boolean {
	if (value === null || typeof value === "boolean" || typeof value === "string") return true;
	if (typeof value === "number") return Number.isFinite(value);
	if (depth >= MAX_VALUE_DEPTH) return false;
	if (Array.isArray(value)) return value.every((item) => isFiniteJson(item, depth + 1));
	if (isPlainObject(value)) return Object.values(value).every((item) => isFiniteJson(item, depth + 1));
	return false;
}

/**
 * Control characters that a terminal could interpret: C0 except tab and newline, DEL, C1, and the
 * bidirectional formatting characters. Text echoed to the user can come from a session file or a
 * payload, so it is escaped before display.
 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: this pattern exists to find control characters.
const DISPLAY_UNSAFE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** Replaces terminal control characters with visible `\u{...}` escapes. */
export function sanitizeForDisplay(text: string): string {
	return text.replace(DISPLAY_UNSAFE, (char) => `\\u{${char.codePointAt(0)?.toString(16)}}`);
}

/** Names the JSON type of a value: number, string, boolean, null, array, or object. */
export function jsonType(value: unknown): string {
	if (value === null) return "null";
	if (Array.isArray(value)) return "array";
	return typeof value;
}

/** Describes a non-object field for messages: "an array", "a number", "an AbortSignal instance". */
export function describeKind(value: unknown): string {
	if (Array.isArray(value)) return "an array";
	if (typeof value === "object" && value !== null)
		return `an instance of ${value.constructor?.name ?? "a non-plain class"}`;
	return `a ${jsonType(value)}`;
}

/** Renders a value with its JSON type, for example `0.5 (number)` or `"0.5" (string)`. */
export function describeValue(value: unknown): string {
	return `${JSON.stringify(value)} (${jsonType(value)})`;
}
