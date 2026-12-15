import { BodyshopError } from "./errors.ts";
import { parsePath } from "./path.ts";
import { parseValue } from "./value.ts";

/** A parsed /body command. `global` selects the scope shared by all models instead of the active model. */
export type Command =
	| { kind: "show" }
	| { kind: "help" }
	| { kind: "last" }
	| { kind: "set"; global: boolean; path: string[]; value: unknown }
	| { kind: "unset"; global: boolean; path: string[] }
	| { kind: "drop"; global: boolean; path: string[] }
	| { kind: "reset"; target: "model" | "global" | "all" };

export const SUBCOMMANDS = ["set", "unset", "drop", "reset", "show", "last", "help"] as const;

export const ALIASES: Record<string, (typeof SUBCOMMANDS)[number]> = {
	rm: "unset",
	ls: "show",
	list: "show",
};

export const USAGE = [
	"/body                                 show overrides for the active model",
	"/body [set] [-g] <path> <value>       set a field; -g applies to every model",
	"/body unset [-g] <path>               remove an override from one scope; a global override or Pi's value applies again",
	"/body drop [-g] <path>                remove the field from the request body",
	"/body reset [-g | --all]              clear the active model's, the global, or all overrides",
	"/body last                            show the overrides the last request received and its payload (protected fields omitted)",
	"",
	"Paths use dots for nesting: core_parameters.steering_scale. Paths cannot index into arrays; replace an",
	'array as a whole, for example /body stop ["END"]. Values are JSON when they parse as JSON',
	'(0.5, true, null, {"a": 1}); any other text is a string. Model overrides apply after global ones.',
].join("\n");

interface Token {
	token: string;
	rest: string;
}

/** Splits off the first whitespace-separated token and keeps the remainder verbatim. */
function nextToken(text: string): Token | undefined {
	const match = /^\s*(\S+)([\s\S]*)$/.exec(text);
	return match ? { token: match[1], rest: match[2] } : undefined;
}

function takeGlobalFlag(text: string): { global: boolean; rest: string } {
	const next = nextToken(text);
	if (next && (next.token === "-g" || next.token === "--global")) return { global: true, rest: next.rest };
	return { global: false, rest: text };
}

function expectNoArguments(name: string, rest: string): void {
	if (rest.trim() !== "") throw new BodyshopError(`/body ${name} takes no arguments.`);
}

/** Parses the text after `/body`. A first token that is not a subcommand starts the short form of `set`. */
export function parseCommand(args: string): Command {
	const first = nextToken(args);
	if (!first) return { kind: "show" };
	const name = ALIASES[first.token] ?? first.token;
	switch (name) {
		case "show":
		case "help":
		case "last":
			expectNoArguments(name, first.rest);
			return { kind: name };
		case "reset":
			return parseReset(first.rest);
		case "set":
			return parseSet(first.rest, "/body set [-g] <path> <value>");
		case "unset":
		case "drop":
			return parsePathCommand(name, first.rest);
		default:
			return parseSet(args, "/body [-g] <path> <value>");
	}
}

function parseSet(text: string, usage: string): Command {
	const { global, rest } = takeGlobalFlag(text);
	const pathToken = nextToken(rest);
	if (!pathToken) throw new BodyshopError(`Usage: ${usage}`);
	const path = parsePath(pathToken.token);
	if (pathToken.rest.trim() === "") {
		throw new BodyshopError(`Missing value for ${pathToken.token}. Usage: ${usage}`);
	}
	return { kind: "set", global, path, value: parseValue(pathToken.rest) };
}

function parsePathCommand(kind: "unset" | "drop", text: string): Command {
	const { global, rest } = takeGlobalFlag(text);
	const pathToken = nextToken(rest);
	if (!pathToken) throw new BodyshopError(`Usage: /body ${kind} [-g] <path>`);
	expectNoArguments(`${kind} ${pathToken.token}`, pathToken.rest);
	return { kind, global, path: parsePath(pathToken.token) };
}

function parseReset(text: string): Command {
	const flag = nextToken(text);
	if (!flag) return { kind: "reset", target: "model" };
	expectNoArguments(`reset ${flag.token}`, flag.rest);
	if (flag.token === "-g" || flag.token === "--global") return { kind: "reset", target: "global" };
	if (flag.token === "--all" || flag.token === "all") return { kind: "reset", target: "all" };
	throw new BodyshopError(`Unknown reset option "${flag.token}". Usage: /body reset [-g | --all]`);
}
