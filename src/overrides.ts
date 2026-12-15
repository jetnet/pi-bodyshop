import {
	type BodyPath,
	formatPath,
	hasForbiddenCharacter,
	isAddressable,
	isPrefixOf,
	MAX_PATH_SEGMENTS,
	OUTPUT_LIMIT_PATHS,
	protectedConflict,
	samePath,
	UNSAFE_SEGMENTS,
} from "./path.ts";
import { describeKind, isFiniteJson, isPlainObject } from "./value.ts";

/** What an override does to its field: write a value, or remove the field from the request. */
export type Operation = { kind: "set"; value: unknown } | { kind: "drop" };

/** One change to the request body. */
export interface Override {
	path: string[];
	op: Operation;
}

/**
 * Overrides grouped by scope: GLOBAL_SCOPE applies to every model, and a model scope key (see
 * modelScope) to one provider/model pair.
 */
export interface BodyshopState {
	version: 2;
	scopes: Record<string, Override[]>;
}

/** An override that could not be applied to a payload, with the reason. */
export interface SkippedOverride {
	override: Override;
	reason: string;
}

export const GLOBAL_SCOPE = "*";

/**
 * Most overrides a state may hold across all scopes. Applying and displaying overrides is quadratic
 * in their number, and a restored snapshot is untrusted; a snapshot above this bound is ignored.
 */
export const MAX_OVERRIDES = 256;

/** Number of overrides across all scopes. */
export function overrideCount(state: BodyshopState): number {
	return Object.values(state.scopes).reduce((sum, overrides) => sum + overrides.length, 0);
}

/**
 * The scope key of one model. Provider and model IDs may both contain slashes, so the key is the
 * JSON array `["provider","modelId"]` rather than a joined string; scopeLabel renders it for display.
 */
export function modelScope(provider: string, modelId: string): string {
	return JSON.stringify([provider, modelId]);
}

/** The provider and model ID of a model scope key, or undefined for the global scope or a malformed key. */
export function parseModelScope(scope: string): { provider: string; modelId: string } | undefined {
	if (scope === GLOBAL_SCOPE) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(scope);
	} catch {
		return undefined;
	}
	if (!Array.isArray(parsed) || parsed.length !== 2) return undefined;
	const [provider, modelId] = parsed;
	if (typeof provider !== "string" || typeof modelId !== "string" || provider === "" || modelId === "")
		return undefined;
	return modelScope(provider, modelId) === scope ? { provider, modelId } : undefined;
}

/**
 * Display text for a scope: `provider/modelId`, or "every model" for the global scope. IDs can come
 * from a session file or models.json, so line breaks and tabs in them are shown as escapes rather
 * than starting new lines in the surrounding text.
 */
export function scopeLabel(scope: string): string {
	const model = parseModelScope(scope);
	if (!model) return "every model";
	const inline = (id: string) => id.replace(/[\n\t\r]/g, (char) => JSON.stringify(char).slice(1, -1));
	return `${inline(model.provider)}/${inline(model.modelId)}`;
}

export function emptyState(): BodyshopState {
	return { version: 2, scopes: {} };
}

/**
 * Adds an override to an ordered list. A later override for the same path or for an ancestor path
 * replaces the earlier overrides it covers, because writing or removing a parent supersedes them.
 */
function supersede(overrides: readonly Override[], override: Override): Override[] {
	return [...overrides.filter((existing) => !isPrefixOf(override.path, existing.path)), override];
}

/** Adds an override to a scope; overrides for ancestor paths stay in front, so the new one applies after them. */
export function withOverride(state: BodyshopState, scope: string, override: Override): BodyshopState {
	return { version: 2, scopes: { ...state.scopes, [scope]: supersede(state.scopes[scope] ?? [], override) } };
}

/** Removes the override for exactly this path from a scope. */
export function withoutOverride(
	state: BodyshopState,
	scope: string,
	path: BodyPath,
): { state: BodyshopState; removed: boolean } {
	const existing = state.scopes[scope] ?? [];
	const kept = existing.filter((override) => !samePath(override.path, path));
	if (kept.length === existing.length) return { state, removed: false };
	return { state: replaceScope(state, scope, kept), removed: true };
}

/** Removes every override of one scope and reports how many there were. */
export function withoutScope(state: BodyshopState, scope: string): { state: BodyshopState; removed: number } {
	const removed = state.scopes[scope]?.length ?? 0;
	return { state: replaceScope(state, scope, []), removed };
}

function replaceScope(state: BodyshopState, scope: string, overrides: Override[]): BodyshopState {
	const scopes = { ...state.scopes };
	if (overrides.length === 0) delete scopes[scope];
	else scopes[scope] = overrides;
	return { version: 2, scopes };
}

/**
 * Collects the overrides of the given scopes in application order (later scopes win) and removes
 * those that a later override for the same or an ancestor path supersedes.
 */
export function effectiveOverrides(state: BodyshopState, scopes: readonly string[]): Override[] {
	let result: Override[] = [];
	for (const scope of scopes) for (const override of state.scopes[scope] ?? []) result = supersede(result, override);
	return result;
}

/** The effective overrides that touch `path`: the same path, an ancestor, or a descendant. */
export function overridesTouching(overrides: readonly Override[], path: BodyPath): Override[] {
	return overrides.filter((override) => isPrefixOf(override.path, path) || isPrefixOf(path, override.path));
}

/**
 * Applies overrides in order and returns a new payload. The input payload and the stored override
 * values stay unchanged: objects along each path are copied, and every written value is cloned.
 * A missing or null field on the way to a nested `set` becomes an empty object. An override whose
 * path runs through an array or a scalar is skipped, because writing into it would change the
 * field's type and lose its other elements.
 */
export function applyOverrides(
	payload: Record<string, unknown>,
	overrides: readonly Override[],
): { payload: Record<string, unknown>; applied: Override[]; skipped: SkippedOverride[] } {
	let result = payload;
	const applied: Override[] = [];
	const skipped: SkippedOverride[] = [];
	for (const override of overrides) {
		const outcome = applyOne(result, override);
		if (typeof outcome === "string") {
			skipped.push({ override, reason: outcome });
		} else {
			result = outcome;
			applied.push(override);
		}
	}
	return { payload: result, applied, skipped };
}

/** Returns the rewritten payload, or the reason the override cannot apply. */
function applyOne(root: Record<string, unknown>, override: Override): Record<string, unknown> | string {
	const { path, op } = override;
	const copy = { ...root };
	let cursor = copy;
	for (let index = 0; index < path.length - 1; index++) {
		const key = path[index];
		// Own properties only: an inherited member such as toString is not a payload field.
		const child = Object.hasOwn(cursor, key) ? cursor[key] : undefined;
		if (child === undefined || child === null) {
			if (op.kind === "drop") return root;
			const created: Record<string, unknown> = {};
			cursor[key] = created;
			cursor = created;
		} else if (isPlainObject(child)) {
			const next = { ...child };
			cursor[key] = next;
			cursor = next;
		} else {
			return `${formatPath(path.slice(0, index + 1))} is ${describeKind(child)}, not an object; replace it as a whole instead`;
		}
	}
	const last = path[path.length - 1];
	if (op.kind === "drop") delete cursor[last];
	else cursor[last] = structuredClone(op.value);
	return copy;
}

/**
 * Mistral's adapter renames these payload fields from camelCase to snake_case when it serializes the
 * request (`pi-ai/dist/api/mistral-conversations.js`, toMistralWirePayload), overwriting a snake_case
 * field of the same name. Inside the response format it also renames `jsonSchema` to `json_schema`,
 * and inside that schema object `schemaDefinition` to `schema`.
 */
const MISTRAL_RENAMES: readonly (readonly [string, string])[] = [
	["topP", "top_p"],
	["maxTokens", "max_tokens"],
	["randomSeed", "random_seed"],
	["responseFormat", "response_format"],
	["toolChoice", "tool_choice"],
	["presencePenalty", "presence_penalty"],
	["frequencyPenalty", "frequency_penalty"],
	["parallelToolCalls", "parallel_tool_calls"],
	["reasoningEffort", "reasoning_effort"],
	["promptMode", "prompt_mode"],
	["promptCacheKey", "prompt_cache_key"],
	["safePrompt", "safe_prompt"],
];

/** How the provider SDK of a request treats payload fields after the hook. */
export interface SdkRules {
	/** The field the SDK moves into the request URL, with the API name for messages. */
	urlBound?: { key: "modelId" | "model"; api: string };
	/**
	 * Whether Mistral's camelCase-to-snake_case renaming applies: "api" when the selected model is a
	 * Mistral model, "shape" when the selection is virtual or unknown and the payload looks like
	 * Mistral's, false otherwise.
	 */
	mistral: "api" | "shape" | false;
}

/**
 * Determines the SDK rules for a request from the payload Pi built (before overrides) and the
 * selected model's `api`. The selection can name a model other than the one the request was built
 * for (a virtual model routes elsewhere; the selection can change while a request is prepared), so
 * the URL rules follow the payload shape alone, which Pi builds the same way on every request:
 * Bedrock `modelId` with `inferenceConfig`, and Gemini and Vertex a `contents` array with a `config`
 * object and no `messages`. Mistral's payload has no shape of its own, so its rule applies for the
 * Mistral API and, when the selection is virtual or unknown, for a payload whose own fields include
 * one of Mistral's camelCase names next to `messages`.
 */
export function sdkRulesFor(api: string | undefined, payload: Record<string, unknown>): SdkRules {
	const bedrock = Object.hasOwn(payload, "modelId") && Object.hasOwn(payload, "inferenceConfig");
	const google =
		Array.isArray(payload.contents) && isPlainObject(payload.config) && !Object.hasOwn(payload, "messages");
	// A known non-Mistral selection rules Mistral out: its payload can hold camelCase names merged from
	// samplingParams, which the OpenAI SDK sends as written.
	const routedElsewhere = api === undefined || api === "pi-virtual";
	const mistral =
		api === "mistral-conversations"
			? "api"
			: routedElsewhere &&
					Object.hasOwn(payload, "messages") &&
					MISTRAL_RENAMES.some(([camel]) => Object.hasOwn(payload, camel))
				? "shape"
				: false;
	return {
		urlBound: bedrock
			? { key: "modelId", api: "Bedrock" }
			: google
				? { key: "model", api: "Gemini and Vertex" }
				: undefined,
		mistral,
	};
}

/**
 * Separates overrides that the provider SDK would not send as written: the URL-bound model field,
 * and on Mistral a snake_case field that the adapter overwrites with its camelCase source.
 * /body edits the body; the selected model decides the URL. `payload` is the payload after all
 * overrides, because camelCase fields that overrides add are renamed too.
 */
export function partitionSdkBound(
	rules: SdkRules,
	payload: Record<string, unknown>,
	overrides: readonly Override[],
): { kept: Override[]; skipped: SkippedOverride[] } {
	const kept: Override[] = [];
	const skipped: SkippedOverride[] = [];
	for (const override of overrides) {
		const reason = sdkSkipReason(rules, payload, override.path);
		if (reason) skipped.push({ override, reason });
		else kept.push(override);
	}
	return { kept, skipped };
}

function sdkSkipReason(rules: SdkRules, payload: Record<string, unknown>, path: readonly string[]): string | undefined {
	const [root] = path;
	if (rules.urlBound && root === rules.urlBound.key) {
		return `${root} is part of the request URL on ${rules.urlBound.api}; select the model with /model instead`;
	}
	if (!rules.mistral) return undefined;
	const rename = MISTRAL_RENAMES.find(([, snake]) => snake === root);
	const reason =
		rename && Object.hasOwn(payload, rename[0])
			? `Mistral's adapter overwrites ${root} with the payload's ${rename[0]}; set ${rename[0]} instead`
			: mistralFormatReason(payload, path);
	// Recognized by shape only: the request is probably, not certainly, a Mistral request.
	return reason && rules.mistral === "shape" ? `the payload looks like a Mistral request: ${reason}` : reason;
}

/** The nested renames inside Mistral's response format (`jsonSchema` and `schemaDefinition`). */
function mistralFormatReason(payload: Record<string, unknown>, path: readonly string[]): string | undefined {
	if (path.length < 2 || (path[0] !== "responseFormat" && path[0] !== "response_format")) return undefined;
	// The wire response_format comes from responseFormat when present (that case is skipped above).
	const format = path[0] === "responseFormat" ? payload.responseFormat : payload.response_format;
	if (!isPlainObject(format)) return undefined;
	const base = path[0];
	if (path[1] === "json_schema" && Object.hasOwn(format, "jsonSchema")) {
		return `Mistral's adapter overwrites ${base}.json_schema with ${base}.jsonSchema; set ${base}.jsonSchema instead`;
	}
	if (path.length >= 3 && path[2] === "schema" && (path[1] === "json_schema" || path[1] === "jsonSchema")) {
		const schema = format[path[1]];
		if (isPlainObject(schema) && Object.hasOwn(schema, "schemaDefinition")) {
			return `Mistral's adapter overwrites ${base}.${path[1]}.schema with ${base}.${path[1]}.schemaDefinition; set schemaDefinition instead`;
		}
	}
	return undefined;
}

/**
 * Largest output limit of a prompt-cache refresh: Pi caps a refresh at one output token, and some
 * adapters raise that to a provider minimum (16 on OpenAI Responses and Codex). Pi's ordinary
 * requests carry the model's output limit, far above this.
 */
export const REFRESH_LIMIT_MAX = 16;

/** The output limit of a payload that looks like a prompt-cache refresh, or undefined. */
export function refreshLimit(payload: Record<string, unknown>): number | undefined {
	// An ordinary request whose configured or context-clamped limit is this small looks the same;
	// treating it as a refresh keeps the smaller limit, and the skip reason says "possible".
	for (const path of OUTPUT_LIMIT_PATHS) {
		let cursor: unknown = payload;
		for (const key of path) cursor = isPlainObject(cursor) && Object.hasOwn(cursor, key) ? cursor[key] : undefined;
		if (typeof cursor === "number" && cursor <= REFRESH_LIMIT_MAX) return cursor;
	}
	return undefined;
}

/** Whether any override touches a field that holds the output token limit (see OUTPUT_LIMIT_PATHS). */
export function touchesOutputLimit(overrides: readonly Override[]): boolean {
	return overrides.some((override) =>
		OUTPUT_LIMIT_PATHS.some((limit) => isPrefixOf(limit, override.path) || isPrefixOf(override.path, limit)),
	);
}

/**
 * Predicts which of the given overrides another override in the same list makes unappliable, by
 * applying them to an empty payload: for example a global `stop = ["END"]` followed by a model
 * `stop.0`. Conflicts with fields that Pi itself builds are known only per request (`/body last`).
 */
export function predictSkips(overrides: readonly Override[]): SkippedOverride[] {
	return applyOverrides({}, overrides).skipped;
}

/**
 * Rebuilds state from persisted data, or returns undefined when the data is not a well-formed
 * version 2 snapshot, so that restore keeps the previous snapshot instead of an empty or partial
 * one. Well-formed overrides that current rules forbid (protected, unsafe, or unaddressable paths,
 * whitespace or control characters) are dropped individually, because those rules can tighten
 * between versions.
 */
export function normalizeState(data: unknown): BodyshopState | undefined {
	if (!isPlainObject(data) || data.version !== 2 || !isPlainObject(data.scopes)) return undefined;
	const scopes: Record<string, Override[]> = {};
	let total = 0;
	for (const [scope, overrides] of Object.entries(data.scopes)) {
		if (!isValidScope(scope) || !Array.isArray(overrides)) return undefined;
		total += overrides.length;
		if (total > MAX_OVERRIDES || !overrides.every(isWellFormedOverride)) return undefined;
		const allowed = overrides.filter((override) => isAllowedPath(override.path)).map(copyOverride);
		if (allowed.length > 0) scopes[scope] = allowed;
	}
	return { version: 2, scopes };
}

function isValidScope(scope: string): boolean {
	return scope === GLOBAL_SCOPE || parseModelScope(scope) !== undefined;
}

function isWellFormedOverride(value: unknown): value is Override {
	if (!isPlainObject(value) || !Array.isArray(value.path) || value.path.length === 0) return false;
	if (!value.path.every((segment) => typeof segment === "string" && segment !== "")) return false;
	const op = value.op;
	if (!isPlainObject(op)) return false;
	return op.kind === "drop" || (op.kind === "set" && "value" in op && isFiniteJson(op.value));
}

function isAllowedPath(path: readonly string[]): boolean {
	return (
		path.length <= MAX_PATH_SEGMENTS &&
		!path.some((segment) => UNSAFE_SEGMENTS.has(segment) || hasForbiddenCharacter(segment)) &&
		!protectedConflict(path) &&
		isAddressable(path)
	);
}

function copyOverride(override: Override): Override {
	return {
		path: [...override.path],
		op: override.op.kind === "drop" ? { kind: "drop" } : { kind: "set", value: override.op.value },
	};
}
