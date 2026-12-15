import {
	type BodyshopState,
	GLOBAL_SCOPE,
	type Override,
	overridesTouching,
	parseModelScope,
	predictSkips,
	type SkippedOverride,
	scopeLabel,
} from "./overrides.ts";
import { type BodyPath, formatPath, isAddressable, PROTECTED_PATHS, samePath } from "./path.ts";
import { isPlainObject, sanitizeForDisplay } from "./value.ts";

const MAX_STRING_LENGTH = 200;

/** What the extension observed about the most recent provider request in this session. */
export interface RequestSnapshot {
	at: Date;
	/** Scope key of the model selected when the request was sent. */
	scope: string | undefined;
	/** The payload's model field (`model`, or `modelId` on Bedrock) as it reached this extension. */
	inputModel: unknown;
	/** The payload's model field as this extension passed it on. */
	outputModel: unknown;
	/** Overrides written into the request. */
	applied: Override[];
	/** Overrides that could not be written, with reasons. */
	skipped: SkippedOverride[];
	/** Top-level field names of the payload as this extension passed it on. */
	sentKeys: string[];
	/** The payload as this extension passed it on, without protected fields. */
	fields: Record<string, unknown>;
}

export function formatOverride(override: Override): string {
	return override.op.kind === "drop"
		? `${formatPath(override.path)}  (removed from the request)`
		: `${formatPath(override.path)} = ${JSON.stringify(override.op.value)}`;
}

function listOrNone(lines: readonly string[]): string[] {
	return lines.length > 0 ? lines.map((line) => `  ${line}`) : ["  (none)"];
}

/** Marks overrides that a later model override supersedes or that another override makes unappliable. */
function annotate(override: Override, effective: readonly Override[], conflicts: readonly SkippedOverride[]): string {
	if (!effective.includes(override)) return `${formatOverride(override)}  [superseded by a model override]`;
	const conflict = conflicts.find((item) => item.override === override);
	return conflict ? `${formatOverride(override)}  [cannot apply: ${conflict.reason}]` : formatOverride(override);
}

/**
 * Text for `/body`: the stored overrides of the active model and the global scope, marking global
 * overrides that a model override supersedes and overrides that another override makes unappliable,
 * and a count for other models.
 */
export function showText(state: BodyshopState, scope: string | undefined, effective: readonly Override[]): string {
	const conflicts = predictSkips(effective);
	const lines = [`Active model: ${scope ? scopeLabel(scope) : "(none)"}`, "", "Model overrides:"];
	lines.push(
		...listOrNone(
			(scope ? (state.scopes[scope] ?? []) : []).map((override) => annotate(override, effective, conflicts)),
		),
	);
	lines.push(
		"",
		"Global overrides (every model):",
		...listOrNone((state.scopes[GLOBAL_SCOPE] ?? []).map((override) => annotate(override, effective, conflicts))),
	);
	const others = Object.entries(state.scopes).filter(([name]) => name !== GLOBAL_SCOPE && name !== scope);
	if (others.length > 0) {
		lines.push("", "Other models:");
		for (const [name, overrides] of others) lines.push(`  ${scopeLabel(name)}: ${overrides.length} override(s)`);
	}
	lines.push("", "/body last shows which overrides the last request received.");
	return lines.join("\n");
}

/**
 * One line listing the overrides for the active model that touch `path`, in application order. It
 * describes configuration: whether Pi's own payload lets them apply is known per request (`/body last`).
 */
export function configuredLine(scope: string | undefined, effective: readonly Override[], path: BodyPath): string {
	if (!scope) return "";
	const conflicts = predictSkips(effective);
	const touching = overridesTouching(effective, path);
	const result =
		touching.length > 0
			? touching.map((override) => annotate(override, effective, conflicts)).join("; ")
			: `none; ${formatPath(path)} keeps the value Pi builds`;
	return `\nNow configured for ${scopeLabel(scope)}: ${result}`;
}

/** Footer text for the active model's overrides that no other override blocks, or undefined when none. */
export function statusText(effective: readonly Override[], maxLength = 80): string | undefined {
	const blocked = new Set(predictSkips(effective).map((item) => item.override));
	const shown = effective.filter((override) => !blocked.has(override));
	if (shown.length === 0) return undefined;
	const parts = shown.map((override) =>
		override.op.kind === "drop"
			? `-${formatPath(override.path)}`
			: `${formatPath(override.path)}=${JSON.stringify(override.op.value)}`,
	);
	// The footer bypasses the notification path, and values can come from a session file.
	const text = sanitizeForDisplay(`body: ${parts.join(" ")}`);
	return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
}

/**
 * Copies a payload for display and path completion. It leaves out protected fields (conversation,
 * system prompt, tool definitions, transport settings) without walking into them, shortens long
 * strings, and replaces values JSON cannot represent.
 */
export function summarizePayload(payload: Record<string, unknown>): Record<string, unknown> {
	return summarize(payload, []) as Record<string, unknown>;
}

function summarize(value: unknown, path: string[]): unknown {
	if (typeof value === "string" && value.length > MAX_STRING_LENGTH) {
		return `${value.slice(0, MAX_STRING_LENGTH)}… (${value.length} characters)`;
	}
	if (Array.isArray(value)) return value.map((item) => summarize(item, path));
	if (isPlainObject(value)) {
		// Object.fromEntries defines own properties, so a JSON key named "__proto__" stays visible.
		return Object.fromEntries(
			Object.entries(value)
				.filter(([key]) => !PROTECTED_PATHS.some((guarded) => samePath(guarded, [...path, key])))
				.map(([key, item]) => [key, summarize(item, [...path, key])]),
		);
	}
	if (typeof value === "object" && value !== null) return `[${value.constructor?.name ?? "object"}]`;
	if (typeof value === "function" || typeof value === "symbol" || typeof value === "bigint") return `[${typeof value}]`;
	return value;
}

function describeModelField(value: unknown): string {
	return value === undefined ? "no model field" : JSON.stringify(value);
}

/** Text for `/body last`. */
export function lastText(snapshot: RequestSnapshot | undefined): string {
	if (!snapshot) return "No provider request has gone out since this session started.";
	const selected = snapshot.scope ? parseModelScope(snapshot.scope) : undefined;
	const lines = [
		`Last request: ${snapshot.at.toLocaleTimeString()}, selected model ${snapshot.scope ? scopeLabel(snapshot.scope) : "(none)"}`,
	];
	if (!Object.is(snapshot.outputModel, snapshot.inputModel)) {
		lines.push(
			`An override changed the payload's model field from ${describeModelField(snapshot.inputModel)} to ${describeModelField(snapshot.outputModel)}.`,
		);
	} else if (typeof snapshot.outputModel === "string" && snapshot.outputModel !== selected?.modelId) {
		lines.push(
			`The payload names model ${JSON.stringify(snapshot.outputModel)} (a virtual-model route, a deployment alias, or a provider-specific ID).`,
		);
	}
	lines.push(snapshot.applied.length === 0 ? "Overrides applied: (none)" : "Overrides applied:");
	lines.push(...snapshot.applied.map((override) => `  ${formatOverride(override)}`));
	if (snapshot.skipped.length > 0) {
		lines.push("Overrides skipped:");
		lines.push(...snapshot.skipped.map((item) => `  ${formatOverride(item.override)}: ${item.reason}`));
	}
	lines.push(
		"",
		"Payload as this extension passed it on; extensions that run later can still change it.",
		"Conversation, system prompt, tool definitions, and transport settings are omitted:",
		JSON.stringify(snapshot.fields, null, 2),
	);
	return lines.join("\n");
}

/**
 * Leaf paths of an object up to `maxDepth` levels, in the dot syntax of /body. Paths whose text would
 * parse back to different keys (a key ending in a backslash before a separator) are left out.
 */
export function collectPaths(fields: Record<string, unknown>, maxDepth = 3): string[] {
	const paths: string[] = [];
	const walk = (value: Record<string, unknown>, prefix: string[]) => {
		for (const [key, item] of Object.entries(value)) {
			const path = [...prefix, key];
			if (isPlainObject(item) && Object.keys(item).length > 0 && path.length < maxDepth) walk(item, path);
			else if (isAddressable(path)) paths.push(formatPath(path));
		}
	};
	walk(fields, []);
	return paths;
}
