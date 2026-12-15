import assert from "node:assert/strict";
import { test } from "node:test";
import {
	applyOverrides,
	type BodyshopState,
	effectiveOverrides,
	emptyState,
	GLOBAL_SCOPE,
	modelScope,
	normalizeState,
	type Override,
	parseModelScope,
	scopeLabel,
	withOverride,
	withoutOverride,
	withoutScope,
} from "../src/overrides.ts";

const MODEL = modelScope("jetspark01-ds41", "deepseek-v4.1-flash");
const set = (path: string[], value: unknown): Override => ({ path, op: { kind: "set", value } });
const drop = (path: string[]): Override => ({ path, op: { kind: "drop" } });
const apply = (payload: Record<string, unknown>, overrides: Override[]) => applyOverrides(payload, overrides).payload;

test("applyOverrides merges a nested field without losing siblings", () => {
	const payload = {
		model: "deepseek-v4.1-flash",
		core_parameters: { steering_scale: 0, other: 1 },
		messages: [{ role: "user", content: "hi" }],
	};
	const result = apply(payload, [set(["core_parameters", "steering_scale"], 0.5)]);
	assert.deepEqual(result.core_parameters, { steering_scale: 0.5, other: 1 });
	assert.equal(result.messages, payload.messages, "untouched fields keep their identity");
	assert.deepEqual(payload.core_parameters, { steering_scale: 0, other: 1 }, "the input payload stays unchanged");
});

test("applyOverrides creates missing or null intermediates", () => {
	assert.deepEqual(apply({}, [set(["a", "b", "c"], 1)]), { a: { b: { c: 1 } } });
	assert.deepEqual(apply({ a: null }, [set(["a", "b"], 1)]), { a: { b: 1 } });
});

test("applyOverrides skips paths through arrays or scalars and leaves the payload unchanged", () => {
	const payload = { stop: ["OLD", "KEEP"], temperature: 1 };
	const result = applyOverrides(payload, [
		set(["stop", "0"], "END"),
		drop(["stop", "1"]),
		set(["temperature", "x"], 1),
		set(["top_p"], 0.9),
	]);
	assert.deepEqual(result.payload, { stop: ["OLD", "KEEP"], temperature: 1, top_p: 0.9 });
	assert.deepEqual(
		result.skipped.map((item) => item.reason),
		[
			"stop is an array, not an object; replace it as a whole instead",
			"stop is an array, not an object; replace it as a whole instead",
			"temperature is a number, not an object; replace it as a whole instead",
		],
	);
	assert.deepEqual(result.applied, [set(["top_p"], 0.9)]);
});

test("applyOverrides drops fields and treats drops of missing fields as done", () => {
	assert.deepEqual(apply({ store: false, top_p: 1 }, [drop(["store"])]), { top_p: 1 });
	assert.deepEqual(apply({ a: { b: 1, c: 2 } }, [drop(["a", "b"])]), { a: { c: 2 } });
	const missing = applyOverrides({ a: 1 }, [drop(["x", "y"])]);
	assert.deepEqual(missing.payload, { a: 1 });
	assert.equal(missing.skipped.length, 0);
});

test("applyOverrides clones written values so later mutation cannot leak between requests", () => {
	const override = set(["chat_template_kwargs"], { reasoning_effort: "max" });
	const first = apply({}, [override]);
	(first.chat_template_kwargs as Record<string, unknown>).reasoning_effort = "low";
	assert.deepEqual(apply({}, [override]).chat_template_kwargs, { reasoning_effort: "max" });
});

test("withOverride replaces the same path and removes descendants, keeping ancestors first", () => {
	let state: BodyshopState = emptyState();
	state = withOverride(state, MODEL, set(["core_parameters", "steering_scale"], 0.5));
	state = withOverride(state, MODEL, set(["temperature"], 0.7));
	state = withOverride(state, MODEL, set(["core_parameters", "steering_scale"], 0.2));
	assert.deepEqual(state.scopes[MODEL], [set(["temperature"], 0.7), set(["core_parameters", "steering_scale"], 0.2)]);

	state = withOverride(state, MODEL, set(["core_parameters"], { x: 1 }));
	assert.deepEqual(state.scopes[MODEL], [set(["temperature"], 0.7), set(["core_parameters"], { x: 1 })]);

	state = withOverride(state, MODEL, set(["core_parameters", "steering_scale"], 0.9));
	assert.deepEqual(apply({}, state.scopes[MODEL]), {
		temperature: 0.7,
		core_parameters: { x: 1, steering_scale: 0.9 },
	});
});

test("effectiveOverrides applies model scope after global and removes superseded global entries", () => {
	let state = withOverride(emptyState(), GLOBAL_SCOPE, set(["temperature"], 0.3));
	state = withOverride(state, GLOBAL_SCOPE, set(["core_parameters", "x"], 1));
	state = withOverride(state, MODEL, set(["temperature"], 0.9));
	state = withOverride(state, MODEL, set(["core_parameters"], { y: 2 }));
	const effective = effectiveOverrides(state, [GLOBAL_SCOPE, MODEL]);
	assert.deepEqual(effective, [set(["temperature"], 0.9), set(["core_parameters"], { y: 2 })]);
	assert.deepEqual(apply({ temperature: 1 }, effective), { temperature: 0.9, core_parameters: { y: 2 } });
	assert.equal(
		apply({ temperature: 1 }, effectiveOverrides(state, [GLOBAL_SCOPE, modelScope("other", "x")])).temperature,
		0.3,
	);
});

test("withoutOverride and withoutScope remove entries and report what they removed", () => {
	let state = withOverride(emptyState(), MODEL, set(["temperature"], 0.7));
	state = withOverride(state, MODEL, drop(["store"]));
	assert.equal(withoutOverride(state, MODEL, ["top_p"]).removed, false);
	const removed = withoutOverride(state, MODEL, ["temperature"]);
	assert.equal(removed.removed, true);
	assert.deepEqual(removed.state.scopes[MODEL], [drop(["store"])]);
	const cleared = withoutScope(removed.state, MODEL);
	assert.equal(cleared.removed, 1);
	assert.equal(MODEL in cleared.state.scopes, false);
});

test("normalizeState drops well-formed overrides that current rules forbid", () => {
	const state = normalizeState({
		version: 2,
		scopes: {
			[MODEL]: [
				set(["temperature"], 0.7),
				drop(["reasoning_effort"]),
				set(["config", "temperature"], 0.2),
				drop(["store"]),
				set(["config", "routingConfig"], {}),
				{ path: ["__proto__", "x"], op: { kind: "set", value: 1 } },
				{ path: ["messages"], op: { kind: "drop" } },
				{ path: ["context", "messages"], op: { kind: "set", value: [] } },
				{ path: ["config", "httpOptions", "baseUrl"], op: { kind: "set", value: "https://elsewhere" } },
				{ path: ["config", "automaticContinuation"], op: { kind: "set", value: true } },
				{ path: ["config"], op: { kind: "set", value: {} } },
				{ path: ["team name"], op: { kind: "set", value: 1 } },
				{ path: ["a\u001b]0;x\u0007"], op: { kind: "set", value: 1 } },
				{ path: ["type"], op: { kind: "set", value: "x" } },
			],
		},
	});
	assert.deepEqual(state, {
		version: 2,
		scopes: { [MODEL]: [set(["temperature"], 0.7), drop(["reasoning_effort"]), set(["config", "temperature"], 0.2)] },
	});
});

test("normalizeState rejects snapshots that are not well-formed version 2 data", () => {
	assert.equal(normalizeState(undefined), undefined);
	assert.equal(normalizeState("junk"), undefined);
	assert.equal(normalizeState({ scopes: {} }), undefined);
	assert.equal(normalizeState({ version: 1, scopes: {} }), undefined);
	assert.equal(normalizeState({ version: 2, scopes: [] }), undefined);
	assert.equal(normalizeState({ version: 2, scopes: { "*": null } }), undefined);
	assert.equal(normalizeState({ version: 2, scopes: { "provider/model": [set(["x"], 1)] } }), undefined);
	assert.equal(normalizeState({ version: 2, scopes: { '["p", "m"]': [set(["x"], 1)] } }), undefined, "not canonical");
	assert.equal(
		normalizeState({ version: 2, scopes: { [MODEL]: [set(["x"], 1), { path: [], op: { kind: "drop" } }] } }),
		undefined,
	);
	assert.equal(
		normalizeState({ version: 2, scopes: { [MODEL]: [{ path: ["a"], op: { kind: "rename" } }] } }),
		undefined,
	);
	assert.equal(normalizeState({ version: 2, scopes: { [MODEL]: [{ path: ["a"], op: { kind: "set" } }] } }), undefined);
	const infinite = JSON.parse(
		`{"version": 2, "scopes": {${JSON.stringify(MODEL)}: [{"path": ["a"], "op": {"kind": "set", "value": {"x": 1e400}}}]}}`,
	);
	assert.equal(normalizeState(infinite), undefined);
	const proto = JSON.parse('{"version": 2, "scopes": {"__proto__": [{"path": ["x"], "op": {"kind": "drop"}}]}}');
	assert.equal(normalizeState(proto), undefined);
	assert.deepEqual(normalizeState({ version: 2, scopes: {} }), emptyState());
});

test("normalizeState rejects a snapshot holding more than MAX_OVERRIDES overrides", () => {
	const many = (count: number) => Array.from({ length: count }, (_, index) => set([`f${index}`], index));
	assert.equal(normalizeState({ version: 2, scopes: { "*": many(256) } })?.scopes["*"]?.length, 256);
	assert.equal(normalizeState({ version: 2, scopes: { "*": many(200), [MODEL]: many(57) } }), undefined);
});

test("model scope keys keep provider and model IDs apart even when both contain slashes", () => {
	const a = modelScope("corp/eu", "chat");
	const b = modelScope("corp", "eu/chat");
	assert.notEqual(a, b);
	assert.deepEqual(parseModelScope(a), { provider: "corp/eu", modelId: "chat" });
	assert.equal(scopeLabel(b), "corp/eu/chat");
	assert.equal(scopeLabel(GLOBAL_SCOPE), "every model");
	assert.equal(parseModelScope(GLOBAL_SCOPE), undefined);
});

test("applyOverrides ignores inherited members such as toString on the way", () => {
	assert.deepEqual(apply({ metadata: {} }, [set(["metadata", "toString", "x"], 1)]), {
		metadata: { toString: { x: 1 } },
	});
});

test("applyOverrides treats class instances as non-objects", () => {
	const signal = new AbortController().signal;
	const result = applyOverrides({ holder: signal }, [set(["holder", "x"], 1)]);
	assert.equal(result.payload.holder, signal);
	assert.match(result.skipped[0].reason, /holder is an instance of AbortSignal/);
});
