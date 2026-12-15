import assert from "node:assert/strict";
import { test } from "node:test";
import { completeArguments, type PathSources } from "../src/complete.ts";
import { collectPaths, configuredLine, lastText, showText, statusText, summarizePayload } from "../src/format.ts";
import {
	effectiveOverrides,
	emptyState,
	GLOBAL_SCOPE,
	modelScope,
	type Override,
	withOverride,
} from "../src/overrides.ts";

const MODEL = modelScope("jetspark01-ds41", "deepseek-v4.1-flash");
const LABEL = "jetspark01-ds41/deepseek-v4.1-flash";
const set = (path: string[], value: unknown): Override => ({ path, op: { kind: "set", value } });
const sources = (known: string[], model: string[] = [], global: string[] = []): PathSources => ({
	known,
	model,
	global,
});

test("statusText lists the effective overrides and truncates long text", () => {
	assert.equal(statusText([]), undefined);
	assert.equal(
		statusText([{ path: ["store"], op: { kind: "drop" } }, set(["temperature"], 0.9)]),
		"body: -store temperature=0.9",
	);
	const long = statusText([set(["x"], "a".repeat(200))], 40);
	assert.equal(long?.length, 40);
	assert.ok(long?.endsWith("…"));
});

test("showText separates scopes and marks superseded global overrides", () => {
	let state = withOverride(emptyState(), MODEL, set(["core_parameters", "steering_scale"], 0.5));
	state = withOverride(state, GLOBAL_SCOPE, set(["top_p"], 0.9));
	state = withOverride(state, GLOBAL_SCOPE, set(["core_parameters", "steering_scale"], 0.1));
	state = withOverride(state, modelScope("other", "model"), set(["temperature"], 1));
	const text = showText(state, MODEL, effectiveOverrides(state, [GLOBAL_SCOPE, MODEL]));
	assert.match(text, /Active model: jetspark01-ds41\/deepseek-v4.1-flash/);
	assert.match(text, /core_parameters\.steering_scale = 0\.5\n/);
	assert.match(text, /top_p = 0\.9\n/);
	assert.match(text, /core_parameters\.steering_scale = 0\.1 {2}\[superseded by a model override\]/);
	assert.match(text, /other\/model: 1 override/);
});

test("configuredLine lists configured overrides at a path and marks blocked ones", () => {
	const effective = [set(["temperature"], 0.3)];
	assert.equal(configuredLine(MODEL, effective, ["temperature"]), `\nNow configured for ${LABEL}: temperature = 0.3`);
	assert.match(configuredLine(MODEL, effective, ["top_p"]), /none; top_p keeps the value Pi builds/);
	assert.equal(configuredLine(undefined, effective, ["top_p"]), "");
	const conflicting = [set(["stop"], ["END"]), set(["stop", "0"], "X")];
	assert.match(configuredLine(MODEL, conflicting, ["stop"]), /stop\.0 = "X" {2}\[cannot apply: stop is an array/);
});

test("statusText leaves out overrides that another override blocks", () => {
	assert.equal(statusText([set(["stop"], ["END"]), set(["stop", "0"], "X")]), 'body: stop=["END"]');
});

test("summarizePayload removes protected fields at every listed depth and shortens long strings", () => {
	const summary = summarizePayload({
		model: "m",
		messages: [{ role: "user" }],
		contents: [{ role: "user" }],
		context: { messages: [{ role: "system", content: "secret" }] },
		options: { temperature: 0.7, sessionId: "s" },
		tools: [],
		system: "x",
		stream: true,
		config: {
			temperature: 0.2,
			systemInstruction: "secret prompt",
			tools: [],
			httpOptions: { baseUrl: "u" },
			abortSignal: new AbortController().signal,
			automaticContinuation: false,
		},
		nested: { prompt: "p".repeat(300) },
	});
	assert.deepEqual(Object.keys(summary), ["model", "options", "config", "nested"]);
	assert.deepEqual(summary.config, { temperature: 0.2 });
	assert.match((summary.nested as { prompt: string }).prompt, /… \(300 characters\)$/);
});

test("lastText reports applied and skipped overrides and the payload model", () => {
	assert.match(lastText(undefined), /No provider request/);
	const text = lastText({
		at: new Date(),
		scope: modelScope("router", "auto"),
		inputModel: "claude-haiku-4-5",
		outputModel: "claude-haiku-4-5",
		applied: [set(["temperature"], 0.5)],
		skipped: [{ override: set(["stop", "0"], "x"), reason: "stop is an array, not an object" }],
		sentKeys: ["model", "temperature"],
		fields: { model: "claude-haiku-4-5", temperature: 0.5 },
	});
	assert.match(text, /names model "claude-haiku-4-5"/);
	assert.match(text, /Overrides applied:\n {2}temperature = 0\.5/);
	assert.match(text, /Overrides skipped:\n {2}stop\.0 = "x": stop is an array/);
	assert.match(text, /extensions that run later can still change it/);
	const changed = lastText({
		at: new Date(),
		scope: MODEL,
		inputModel: "deployment-a",
		outputModel: "deployment-b",
		applied: [set(["model"], "deployment-b")],
		skipped: [],
		sentKeys: ["model"],
		fields: { model: "deployment-b" },
	});
	assert.match(changed, /An override changed the payload's model field from "deployment-a" to "deployment-b"/);
	const removed = lastText({
		at: new Date(),
		scope: MODEL,
		inputModel: "deepseek-v4.1-flash",
		outputModel: undefined,
		applied: [{ path: ["model"], op: { kind: "drop" } }],
		skipped: [],
		sentKeys: [],
		fields: {},
	});
	assert.match(removed, /from "deepseek-v4.1-flash" to no model field/);
});

test("summarizePayload keeps a JSON key named __proto__ as an own property", () => {
	const summary = summarizePayload(JSON.parse('{"metadata": {"__proto__": {"x": 1}}}'));
	assert.deepEqual(Object.keys(summary.metadata as object), ["__proto__"]);
});

test("collectPaths leaves out paths whose text parses back to different keys", () => {
	assert.deepEqual(collectPaths({ "a\\": { b: 1 }, "c.d": 2 }), ["c\\.d"]);
});

test("collectPaths lists leaf paths up to the depth limit", () => {
	assert.deepEqual(collectPaths({ a: 1, b: { c: 2, d: { e: 3, f: { g: 4 } } }, empty: {} }), [
		"a",
		"b.c",
		"b.d.e",
		"b.d.f",
		"empty",
	]);
});

test("completeArguments suggests subcommands, the global flag, and paths for the first token", () => {
	assert.deepEqual(completeArguments("te", sources(["temperature", "top_p"])), [
		{ value: "temperature ", label: "temperature", description: "set this field" },
	]);
	const labels = completeArguments("", sources([]))?.map((item) => item.label);
	assert.deepEqual(labels, ["set", "unset", "drop", "reset", "show", "last", "help", "-g", "--global"]);
	assert.deepEqual(completeArguments("  se", sources([]))?.[0], {
		value: "  set ",
		label: "set",
		description: "subcommand",
	});
	const last = completeArguments("la", sources(["last"]))?.find((item) => item.description === "set this field");
	assert.deepEqual(last, { value: "set last ", label: "last", description: "set this field" });
});

test("completeArguments returns full argument replacements after a subcommand or flag", () => {
	assert.deepEqual(completeArguments("set core", sources(["core_parameters.steering_scale", "temperature"])), [
		{ value: "set core_parameters.steering_scale ", label: "core_parameters.steering_scale" },
	]);
	assert.deepEqual(completeArguments("set -g top", sources(["top_p"])), [{ value: "set -g top_p ", label: "top_p" }]);
	assert.deepEqual(completeArguments("-g top", sources(["top_p"])), [{ value: "-g top_p ", label: "top_p" }]);
	assert.deepEqual(completeArguments("drop st", sources(["store"])), [{ value: "drop store", label: "store" }]);
	assert.deepEqual(completeArguments("unset t", sources(["top_p"], ["temperature"], ["top_k"])), [
		{ value: "unset temperature", label: "temperature" },
	]);
	assert.deepEqual(completeArguments("unset -g t", sources(["top_p"], ["temperature"], ["top_k"])), [
		{ value: "unset -g top_k", label: "top_k" },
	]);
	assert.deepEqual(completeArguments("reset -", sources([])), [
		{ value: "reset -g", label: "-g" },
		{ value: "reset --all", label: "--all" },
	]);
	assert.deepEqual(
		completeArguments("unset -", sources([], ["temperature"]))?.map((item) => item.value),
		["unset -g ", "unset --global "],
	);
	assert.deepEqual(
		completeArguments("drop ", sources(["store"]))?.map((item) => item.value),
		["drop -g ", "drop --global ", "drop store"],
	);
	assert.deepEqual(completeArguments("set -g -", sources(["x", "-g"])), [{ value: "set -g -g ", label: "-g" }]);
	assert.equal(
		completeArguments("set -", sources(["-g"]))?.some((item) => item.value === "set -g " && !item.description),
		false,
	);
	assert.equal(
		completeArguments("-", sources(["-g", "--global"]))?.filter((item) => item.description === "set this field").length,
		0,
	);
	assert.equal(completeArguments("set temperature 0", sources(["temperature"])), null);
	assert.equal(completeArguments("show x", sources(["x"])), null);
});
