import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type Command, parseCommand, USAGE } from "./command.ts";
import { COMMON_PATHS, completeArguments } from "./complete.ts";
import { BodyshopError } from "./errors.ts";
import {
	collectPaths,
	configuredLine,
	lastText,
	type RequestSnapshot,
	showText,
	statusText,
	summarizePayload,
} from "./format.ts";
import {
	applyOverrides,
	type BodyshopState,
	effectiveOverrides,
	emptyState,
	GLOBAL_SCOPE,
	MAX_OVERRIDES,
	modelScope,
	normalizeState,
	type Override,
	overrideCount,
	partitionSdkBound,
	refreshLimit,
	type SkippedOverride,
	scopeLabel,
	sdkRulesFor,
	touchesOutputLimit,
	withOverride,
	withoutOverride,
	withoutScope,
} from "./overrides.ts";
import { formatPath, parsePath } from "./path.ts";
import { describeValue, isPlainObject, sanitizeForDisplay } from "./value.ts";

/** Session entry type that stores a full snapshot of the overrides after every change. */
const ENTRY_TYPE = "bodyshop-state";
const STATUS_KEY = "bodyshop";

/** The key that names the model in a payload of this shape: `model` on most APIs, `modelId` on Bedrock. */
function modelKey(payload: Record<string, unknown>): "model" | "modelId" {
	return !Object.hasOwn(payload, "model") && Object.hasOwn(payload, "modelId") ? "modelId" : "model";
}

export default function bodyshop(pi: ExtensionAPI): void {
	let state: BodyshopState = emptyState();
	let last: RequestSnapshot | undefined;
	/** Scope of the selected model, kept for autocomplete, which receives no context. */
	let activeScope: string | undefined;
	/** Skipped overrides already reported, so a skip is announced once rather than on every request. */
	const reportedSkips = new Set<string>();

	const scopeOf = (ctx: ExtensionContext): string | undefined =>
		ctx.model ? modelScope(ctx.model.provider, ctx.model.id) : undefined;

	const effectiveFor = (scope: string | undefined): Override[] =>
		effectiveOverrides(state, scope ? [GLOBAL_SCOPE, scope] : [GLOBAL_SCOPE]);

	const refresh = (ctx: ExtensionContext): void => {
		activeScope = scopeOf(ctx);
		if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, statusText(effectiveFor(activeScope)));
	};

	/** Restores the latest valid snapshot on the active branch; entries on abandoned branches do not count. */
	const restore = (ctx: ExtensionContext): void => {
		state = emptyState();
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type !== "custom" || entry.customType !== ENTRY_TYPE) continue;
			// A snapshot that cannot be validated must not stop later snapshots from restoring.
			let restored: BodyshopState | undefined;
			try {
				restored = normalizeState(entry.data);
			} catch {
				restored = undefined;
			}
			if (restored) state = restored;
		}
		last = undefined;
		reportedSkips.clear();
		refresh(ctx);
	};

	pi.on("session_start", (_event, ctx) => restore(ctx));
	pi.on("session_tree", (_event, ctx) => restore(ctx));
	pi.on("model_select", (_event, ctx) => refresh(ctx));

	// Pi 1.10.0 passes only the payload to this event, not the model the request targets. Overrides
	// therefore follow the selected model: under a virtual model they reach whichever physical model
	// the router picks, and the payload's `model` field may be a deployment alias or a provider ID.
	// The payload shape identifies Bedrock and Gemini/Vertex for the URL rules; the selected model's
	// `api` adds the Mistral rule (see sdkRulesFor).
	pi.on("before_provider_request", (event, ctx) => {
		const payload = event.payload;
		if (!isPlainObject(payload)) return undefined;
		const scope = scopeOf(ctx);
		const overrides = effectiveFor(scope);
		// A prompt-cache refresh keeps Pi's output cap even when the warming decision could not stop it
		// (a later extension chose to warm, or an override changed after the decision).
		const limit = refreshLimit(payload);
		const capSkips: SkippedOverride[] = [];
		const uncapped =
			limit === undefined
				? overrides
				: overrides.filter((override) => {
						if (!touchesOutputLimit([override])) return true;
						capSkips.push({
							override,
							reason: `the request's output limit is ${limit}, as on a prompt-cache refresh; the smaller limit stays`,
						});
						return false;
					});
		const rules = sdkRulesFor(ctx.model?.api, payload);
		// The Mistral rule depends on camelCase fields that overrides may add, so it sees the payload
		// with every override applied; the request then gets only the overrides the SDK keeps.
		const tentative = rules.mistral ? applyOverrides(payload, uncapped).payload : payload;
		const sdkBound = partitionSdkBound(rules, tentative, uncapped);
		const applied = applyOverrides(payload, sdkBound.kept);
		const result = { ...applied, skipped: [...capSkips, ...sdkBound.skipped, ...applied.skipped] };
		// Read the same key before and after: Bedrock routes by `modelId` even when an override adds `model`.
		const modelFieldKey = rules.urlBound?.key === "modelId" ? "modelId" : modelKey(payload);
		last = {
			at: new Date(),
			scope,
			inputModel: payload[modelFieldKey],
			outputModel: result.payload[modelFieldKey],
			applied: result.applied,
			skipped: result.skipped,
			sentKeys: Object.keys(result.payload),
			fields: summarizePayload(result.payload),
		};
		for (const { override, reason } of result.skipped) {
			const key = `${scope}\u0000${JSON.stringify(override.path)}\u0000${reason}`;
			if (reportedSkips.has(key)) continue;
			reportedSkips.add(key);
			const text = sanitizeForDisplay(`bodyshop skipped ${formatPath(override.path)}: ${reason}.`);
			if (ctx.hasUI) ctx.ui.notify(text, "warning");
			else process.stderr.write(`${text}\n`);
		}
		return result.applied.length > 0 ? result.payload : undefined;
	});

	// Prompt-cache refreshes replay the last request with an output limit of one token and keep the
	// payload hook. An override of the output limit would lift that cap, so warming stops instead.
	pi.on("cache_warming_decision", (_event, ctx) =>
		touchesOutputLimit(effectiveFor(scopeOf(ctx))) ? { action: "stop" as const } : undefined,
	);

	const report = (ctx: ExtensionCommandContext, raw: string, kind: "info" | "warning" | "error" = "info"): void => {
		// Paths, values, and payload fields can come from a session file; keep terminal controls inert.
		const text = sanitizeForDisplay(raw);
		// Without a UI, stdout belongs to the mode's own output (final text or JSONL events).
		if (ctx.hasUI) ctx.ui.notify(text, kind);
		else process.stderr.write(`${text}\n`);
	};

	/** Persists a snapshot first and changes live state only if the session accepted it. */
	const commit = (ctx: ExtensionCommandContext, next: BodyshopState): boolean => {
		if (overrideCount(next) > MAX_OVERRIDES) {
			report(ctx, `bodyshop holds at most ${MAX_OVERRIDES} overrides; remove some with unset or reset first.`, "error");
			return false;
		}
		try {
			pi.appendEntry(ENTRY_TYPE, next);
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			report(ctx, `Could not save the change to the session (${reason}); nothing changed.`, "error");
			return false;
		}
		state = next;
		refresh(ctx);
		return true;
	};

	/** Resolves the scope a command writes to; model-scoped commands need an active model. */
	const targetScope = (ctx: ExtensionCommandContext, global: boolean): string => {
		if (global) return GLOBAL_SCOPE;
		const scope = scopeOf(ctx);
		if (!scope) throw new BodyshopError("No model is active. Select one with /model, or use -g for every model.");
		return scope;
	};

	/** Warns when a set adds a top-level field the last request to the same selection did not contain. */
	const unknownFieldNote = (path: string[], scope: string, ctx: ExtensionCommandContext): string => {
		const relevant = scope === GLOBAL_SCOPE ? scopeOf(ctx) : scope;
		if (!last || last.scope !== relevant || last.sentKeys.includes(path[0])) return "";
		return `\nNote: the last request had no top-level field "${path[0]}". Servers often ignore unknown fields silently; check the spelling.`;
	};

	const run = (command: Command, ctx: ExtensionCommandContext): void => {
		const active = scopeOf(ctx);
		switch (command.kind) {
			case "show":
				report(ctx, showText(state, active, effectiveFor(active)));
				return;
			case "help":
				report(ctx, USAGE);
				return;
			case "last":
				report(ctx, lastText(last));
				return;
			case "set": {
				const scope = targetScope(ctx, command.global);
				const next = withOverride(state, scope, { path: command.path, op: { kind: "set", value: command.value } });
				if (!commit(ctx, next)) return;
				const note = unknownFieldNote(command.path, scope, ctx);
				report(
					ctx,
					`Set ${formatPath(command.path)} = ${describeValue(command.value)} for ${scopeLabel(scope)}.${configuredLine(active, effectiveFor(active), command.path)}${note}`,
					note ? "warning" : "info",
				);
				return;
			}
			case "drop": {
				const scope = targetScope(ctx, command.global);
				if (!commit(ctx, withOverride(state, scope, { path: command.path, op: { kind: "drop" } }))) return;
				report(
					ctx,
					`Dropping ${formatPath(command.path)} for ${scopeLabel(scope)}.${configuredLine(active, effectiveFor(active), command.path)}`,
				);
				return;
			}
			case "unset": {
				const scope = targetScope(ctx, command.global);
				const result = withoutOverride(state, scope, command.path);
				if (!result.removed) {
					report(ctx, `${scopeLabel(scope)} has no override for ${formatPath(command.path)}.`, "warning");
					return;
				}
				if (!commit(ctx, result.state)) return;
				report(
					ctx,
					`Removed the override for ${formatPath(command.path)} from ${scopeLabel(scope)}.${configuredLine(active, effectiveFor(active), command.path)}`,
				);
				return;
			}
			case "reset": {
				if (command.target === "all") {
					const count = Object.values(state.scopes).reduce((sum, overrides) => sum + overrides.length, 0);
					if (commit(ctx, emptyState())) report(ctx, `Removed all ${count} override(s).`);
					return;
				}
				const scope = targetScope(ctx, command.target === "global");
				const result = withoutScope(state, scope);
				if (commit(ctx, result.state)) report(ctx, `Removed ${result.removed} override(s) from ${scopeLabel(scope)}.`);
				return;
			}
		}
	};

	const pathsOf = (overrides: readonly Override[] | undefined) =>
		(overrides ?? []).map((override) => formatPath(override.path));

	/** Whether /body would accept the path; completion must not offer paths that the command rejects. */
	const isAccepted = (path: string): boolean => {
		try {
			parsePath(path);
			return true;
		} catch {
			return false;
		}
	};

	pi.registerCommand("body", {
		description:
			"Set, remove, or drop request body fields: /body [set] [-g] <path> <value> | unset | drop | reset | last",
		getArgumentCompletions: (argumentText) => {
			const model = activeScope ? pathsOf(state.scopes[activeScope]) : [];
			const global = pathsOf(state.scopes[GLOBAL_SCOPE]);
			const lastPaths = last ? collectPaths(last.fields) : [];
			const known = [...model, ...global, ...lastPaths, ...COMMON_PATHS].filter(isAccepted);
			return completeArguments(argumentText, { known, model, global });
		},
		handler: async (args, ctx) => {
			try {
				run(parseCommand(args), ctx);
			} catch (error) {
				if (!(error instanceof BodyshopError)) throw error;
				report(ctx, error.message, "error");
			}
		},
	});
}
