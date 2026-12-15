import { BodyshopError } from "./errors.ts";

/** A field location in the request body, one key per nesting level: ["core_parameters", "steering_scale"]. */
export type BodyPath = readonly string[];

/** Segments that would reach Object.prototype through plain-object writes. */
export const UNSAFE_SEGMENTS: ReadonlySet<string> = new Set(["__proto__", "prototype", "constructor"]);

/**
 * Payload fields that carry the conversation, the system prompt, the tool definitions, or transport
 * settings in the request shapes Pi 1.10.0 builds (OpenAI chat and Responses, Anthropic, Mistral,
 * Bedrock, Gemini and Vertex, Google Interactions, and pi-messages with its `context` transcript).
 * Pi builds and parses these fields itself. The Google SDK reads `config.httpOptions` to choose the
 * request URL, and `config.automaticContinuation`, which Pi sets to false, lets the SDK open further
 * streams that bypass this hook. The Codex WebSocket transport sends `{ type: "response.create",
 * ...payload }`, so a top-level `type` would replace the frame type. The Anthropic SDK turns
 * `betas`, `user_profile_id`, and `workspace_id` into request headers. `conversation`,
 * `previous_response_id` (OpenAI Responses), `thread` (Anthropic), `config.cachedContent` and
 * `config.continuationToken` (Gemini and Vertex), and `cached_content`, `continuation_token`, and
 * `previous_interaction_id` (Google Interactions) select server-side conversation state or context
 * that the provider would continue from; Pi sends none of the Google Interactions ones itself
 * (`store: false`), and `webhook_config` routes result events to other URIs. Pi requests
 * `include: ["reasoning.encrypted_content"]` on Responses APIs to replay reasoning. Pi builds
 * `fallbacks` (Anthropic fallback models, each with its own output limit), `tool_stream`,
 * `provider` (OpenRouter routing), and `providerOptions.gateway` (Vercel AI Gateway routing) from
 * the model configuration; `functions` is the legacy Chat Completions tool-definition field; and
 * Vertex writes generated output to the destination in `config.generationOutputConfig` and selects a
 * model from `config.routingConfig`. Pi sets `store: false` on Chat Completions, Responses, Azure,
 * Codex, and Google Interactions; omitting it lets the provider retain the conversation. Pi sets `stream_options.include_usage` to read token usage and reads only the
 * first of `n` choices or of `config.candidateCount` Gemini candidates. An override could therefore break the session, send
 * credentials elsewhere, change headers, attach another conversation, or escape the hook. /body rejects these paths, their descendants, and their ancestors;
 * siblings such as `config.temperature` and `options.temperature` stay editable.
 */
export const PROTECTED_PATHS: readonly BodyPath[] = [
	["messages"],
	["input"],
	["contents"],
	["context"],
	["conversation"],
	["include"],
	["cached_content"],
	["continuation_token"],
	["previous_interaction_id"],
	["webhook_config"],
	["fallbacks"],
	["functions"],
	["tool_stream"],
	["provider"],
	["providerOptions", "gateway"],
	["previous_response_id"],
	["thread"],
	["betas"],
	["user_profile_id"],
	["workspace_id"],
	["system"],
	["system_instruction"],
	["instructions"],
	["tools"],
	["stream"],
	["store"],
	["stream_options", "include_usage"],
	["n"],
	["type"],
	["toolConfig", "tools"],
	["config", "systemInstruction"],
	["config", "tools"],
	["config", "httpOptions"],
	["config", "abortSignal"],
	["config", "automaticContinuation"],
	["config", "cachedContent"],
	["config", "continuationToken"],
	["config", "candidateCount"],
	["config", "generationOutputConfig"],
	["config", "routingConfig"],
];

/**
 * Fields that hold the output token limit in the request shapes Pi 1.10.0 builds (OpenAI chat,
 * Responses, Anthropic, Mistral, pi-messages, Gemini and Vertex, Google Interactions, Bedrock).
 * Prompt-cache refreshes replay a request capped at one output token, so an override of one of
 * these fields would lift that cap.
 */
export const OUTPUT_LIMIT_PATHS: readonly BodyPath[] = [
	["max_tokens"],
	["max_completion_tokens"],
	["max_output_tokens"],
	["maxTokens"],
	["options", "maxTokens"],
	["config", "maxOutputTokens"],
	["generation_config", "max_output_tokens"],
	["inferenceConfig", "maxTokens"],
];

/** Whether `prefix` equals `path` or names one of its ancestors. */
export function isPrefixOf(prefix: BodyPath, path: BodyPath): boolean {
	return prefix.length <= path.length && prefix.every((segment, index) => segment === path[index]);
}

/** Whether two paths address the same field. */
export function samePath(left: BodyPath, right: BodyPath): boolean {
	return left.length === right.length && isPrefixOf(left, right);
}

/** The protected path that `path` equals, contains, or lies inside, if any. */
export function protectedConflict(path: BodyPath): BodyPath | undefined {
	return PROTECTED_PATHS.find((guarded) => isPrefixOf(guarded, path) || isPrefixOf(path, guarded));
}

/** Formats a path back into the dot syntax that parsePath accepts. */
export function formatPath(path: BodyPath): string {
	return path.map((segment) => segment.replaceAll(".", "\\.")).join(".");
}

/**
 * Characters a path segment must not contain: whitespace, because the command splits its arguments
 * on whitespace, and control and bidirectional formatting characters, because paths are echoed to
 * the terminal.
 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: this pattern exists to find control characters.
const FORBIDDEN_CHARACTER = /[\s\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;

/** Most path segments a path may have; the same bound as the nesting of values. */
export const MAX_PATH_SEGMENTS = 64;

/** Whether a segment contains whitespace, a control character, or a bidirectional formatting character. */
export function hasForbiddenCharacter(segment: string): boolean {
	return FORBIDDEN_CHARACTER.test(segment);
}

/** Splits the dot syntax into segments without validating them; a backslash before a dot keeps the dot. */
export function splitPath(text: string): string[] {
	const segments: string[] = [];
	let current = "";
	for (let index = 0; index < text.length; index++) {
		const char = text[index];
		if (char === "\\" && text[index + 1] === ".") {
			current += ".";
			index++;
		} else if (char === ".") {
			segments.push(current);
			current = "";
		} else {
			current += char;
		}
	}
	segments.push(current);
	return segments;
}

/**
 * Whether the dot syntax can address a path: formatting it and splitting the text again yields the
 * same segments. A segment ending in a backslash before a separator fails, because the backslash
 * would escape the separator.
 */
export function isAddressable(path: BodyPath): boolean {
	return samePath(splitPath(formatPath(path)), path);
}

/**
 * Parses and validates a dot-separated path. A backslash before a dot keeps the dot inside the key,
 * so `a\.b.c` addresses the key "a.b" and then "c".
 */
export function parsePath(raw: string): string[] {
	const text = raw.trim();
	if (text === "") throw new BodyshopError("The path is empty.");
	const segments = splitPath(text);
	if (segments.length > MAX_PATH_SEGMENTS) {
		throw new BodyshopError(`The path has more than ${MAX_PATH_SEGMENTS} segments.`);
	}
	for (const segment of segments) {
		if (segment === "") throw new BodyshopError(`The path "${text}" contains an empty segment.`);
		if (UNSAFE_SEGMENTS.has(segment)) throw new BodyshopError(`The path segment "${segment}" is not allowed.`);
		if (hasForbiddenCharacter(segment)) {
			throw new BodyshopError(
				"The path contains whitespace or a control or bidirectional formatting character, which /body cannot address.",
			);
		}
	}
	const conflict = protectedConflict(segments);
	if (conflict) {
		throw new BodyshopError(
			`"${text}" overlaps ${formatPath(conflict)}, which Pi manages itself; /body does not change it (README lists the protected fields and why).`,
		);
	}
	return segments;
}
