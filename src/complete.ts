import { ALIASES, SUBCOMMANDS } from "./command.ts";

/** One autocomplete entry. Pi replaces the whole argument text after `/body ` with `value`. */
export interface Completion {
	value: string;
	label: string;
	description?: string;
}

/** Sampling fields that OpenAI-compatible servers commonly accept. */
export const COMMON_PATHS = [
	"temperature",
	"top_p",
	"top_k",
	"min_p",
	"presence_penalty",
	"frequency_penalty",
	"repetition_penalty",
	"max_tokens",
	"seed",
	"stop",
];

/** Candidate paths for completion; every list must already exclude protected paths. */
export interface PathSources {
	/** Paths worth setting or dropping: stored overrides, fields of the last request, common names. */
	known: readonly string[];
	/** Paths of the active model's overrides, offered by `unset`. */
	model: readonly string[];
	/** Paths of global overrides, offered by `unset -g`. */
	global: readonly string[];
}

const MAX_ITEMS = 40;
const GLOBAL_FLAGS = new Set(["-g", "--global"]);

/**
 * Suggests arguments for `/body`. `argumentText` is everything typed after `/body `, and each
 * suggestion's value is the complete replacement for it, as Pi's command autocomplete expects.
 * Leading whitespace is kept so the replacement lines up with what the user typed.
 */
export function completeArguments(argumentText: string, sources: PathSources): Completion[] | null {
	const lead = /^\s*/.exec(argumentText)?.[0] ?? "";
	const text = argumentText.slice(lead.length);
	const unique = (items: readonly string[]) => [...new Set(items)];
	const tokens = text.split(/\s+/);
	const finished = tokens.slice(0, -1);
	const partial = tokens[tokens.length - 1];
	const head = text.slice(0, text.length - partial.length);
	// A field named like a flag is read as the flag unless a flag has already been given (the parser
	// consumes at most one), so it is offered only after `-g` or `--global`.
	const flagGiven = tokens.slice(0, -1).some((token) => GLOBAL_FLAGS.has(token));
	const pathsOnly = (paths: readonly string[]) =>
		flagGiven ? [...paths] : paths.filter((path) => !GLOBAL_FLAGS.has(path));
	const offer = (candidates: readonly string[], trailing: string, flags: readonly string[] = []) =>
		limit(
			[
				...flags.map((flag) => ({ text: flag, trailing: " ", description: "every model" as string | undefined })),
				...unique(pathsOnly(candidates)).map((candidate) => ({ text: candidate, trailing, description: undefined })),
			]
				.filter((item) => item.text.startsWith(partial))
				.map((item) => ({
					value: `${lead}${head}${item.text}${item.trailing}`,
					label: item.text,
					...(item.description && { description: item.description }),
				})),
		);

	if (finished.length === 0) {
		const subcommands = SUBCOMMANDS.map((name) => ({
			value: `${lead}${name} `,
			label: name,
			description: "subcommand",
		}));
		const flags = [...GLOBAL_FLAGS].map((flag) => ({
			value: `${lead}${flag} `,
			label: flag,
			description: "every model",
		}));
		// A path spelled like a subcommand, alias, or flag would run that instead, so it gets `set`.
		const reserved = new Set<string>([...SUBCOMMANDS, ...Object.keys(ALIASES)]);
		const paths = unique(pathsOnly(sources.known)).map((path) => ({
			value: reserved.has(path) ? `${lead}set ${path} ` : `${lead}${path} `,
			label: path,
			description: "set this field",
		}));
		return limit([...subcommands, ...flags, ...paths].filter((item) => item.label.startsWith(partial)));
	}

	const [first] = finished;
	const global = finished.some((token) => GLOBAL_FLAGS.has(token));
	const flagged = finished.length > 1 && GLOBAL_FLAGS.has(finished[1]);
	/** Flags are offered only right after the subcommand, where the grammar accepts them. */
	const flagsHere = finished.length === 1 ? [...GLOBAL_FLAGS] : [];
	const pathPosition = finished.length === 1 || (finished.length === 2 && flagged);

	if (GLOBAL_FLAGS.has(first)) return finished.length === 1 ? offer(sources.known, " ") : null;
	switch (first) {
		case "set":
			return pathPosition ? offer(sources.known, " ", flagsHere) : null;
		case "drop":
			return pathPosition ? offer(sources.known, "", flagsHere) : null;
		case "unset":
		case "rm":
			return pathPosition ? offer(global ? sources.global : sources.model, "", flagsHere) : null;
		case "reset":
			if (finished.length !== 1) return null;
			return limit(
				["-g", "--all"]
					.filter((flag) => flag.startsWith(partial))
					.map((flag) => ({ value: `${lead}${head}${flag}`, label: flag })),
			);
		default:
			return null;
	}
}

function limit(items: Completion[]): Completion[] | null {
	return items.length > 0 ? items.slice(0, MAX_ITEMS) : null;
}
