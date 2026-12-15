import assert from "node:assert/strict";
import { test } from "node:test";
import { BodyshopError } from "../src/errors.ts";
import { formatPath, isAddressable, isPrefixOf, parsePath, protectedConflict } from "../src/path.ts";
import { describeValue, isFiniteJson, parseValue, sanitizeForDisplay } from "../src/value.ts";

test("parsePath splits on dots and keeps escaped dots inside a key", () => {
	assert.deepEqual(parsePath("temperature"), ["temperature"]);
	assert.deepEqual(parsePath("core_parameters.steering_scale"), ["core_parameters", "steering_scale"]);
	assert.deepEqual(parsePath("a\\.b.c"), ["a.b", "c"]);
	assert.equal(formatPath(["a.b", "c"]), "a\\.b.c");
});

test("parsePath rejects empty segments and prototype keys", () => {
	for (const bad of [
		"",
		"a..b",
		".a",
		"a.",
		"__proto__.x",
		"a.constructor",
		"a.prototype",
		"metadata.team name",
		"a\u001b[31m",
		"x.\u009b2J",
	]) {
		assert.throws(() => parsePath(bad), BodyshopError, bad);
	}
});

test("parsePath rejects protected paths, their descendants, and their ancestors", () => {
	for (const bad of [
		"messages",
		"messages.0",
		"input",
		"contents",
		"system",
		"system_instruction",
		"instructions",
		"tools",
		"stream",
		"toolConfig",
		"toolConfig.tools",
		"config",
		"config.httpOptions",
		"config.httpOptions.baseUrl",
		"config.systemInstruction",
		"config.tools",
		"config.abortSignal",
		"config.automaticContinuation",
		"context",
		"context.messages",
		"type",
		"stream_options",
		"stream_options.include_usage",
		"n",
		"config.cachedContent",
		"config.continuationToken",
		"config.candidateCount",
		"include",
		"cached_content",
		"continuation_token",
		"previous_interaction_id",
		"webhook_config.uris",
		"fallbacks",
		"functions",
		"tool_stream",
		"provider",
		"providerOptions.gateway",
		"providerOptions",
		"config.generationOutputConfig.outputUriPrefix",
		"store",
		"config.routingConfig",
	]) {
		assert.throws(() => parsePath(bad), BodyshopError, bad);
	}
	for (const good of [
		"config.temperature",
		"toolConfig.toolChoice",
		"tool_choice",
		"options.temperature",
		"logit_bias.50256",
		"providerOptions.other",
	]) {
		assert.doesNotThrow(() => parsePath(good), good);
	}
	assert.deepEqual(protectedConflict(["config"]), ["config", "systemInstruction"]);
	assert.equal(protectedConflict(["config", "temperature"]), undefined);
});

test("isAddressable rejects a segment ending in a backslash before a separator", () => {
	assert.equal(isAddressable(["a\\", "b"]), false);
	assert.equal(isAddressable(["a.b", "c"]), true);
	assert.equal(isAddressable(["c", "a\\"]), true);
});

test("isPrefixOf matches the same path and ancestors only", () => {
	assert.equal(isPrefixOf(["a"], ["a", "b"]), true);
	assert.equal(isPrefixOf(["a", "b"], ["a", "b"]), true);
	assert.equal(isPrefixOf(["a", "b"], ["a"]), false);
	assert.equal(isPrefixOf(["a"], ["ab"]), false);
});

test("parseValue keeps JSON types and falls back to strings", () => {
	assert.equal(parseValue("0.5"), 0.5);
	assert.equal(parseValue(" true "), true);
	assert.equal(parseValue("null"), null);
	assert.equal(parseValue('"max"'), "max");
	assert.equal(parseValue("max"), "max");
	assert.equal(parseValue("+0.5"), "+0.5");
	assert.deepEqual(parseValue('{"reasoning_effort": "max"}'), { reasoning_effort: "max" });
	assert.deepEqual(parseValue('["a", "b"]'), ["a", "b"]);
});

test("parseValue rejects empty text and non-finite numbers", () => {
	assert.throws(() => parseValue("   "), BodyshopError);
	assert.throws(() => parseValue("1e400"), BodyshopError);
	assert.throws(() => parseValue('{"a": [1, -1e999]}'), BodyshopError);
});

test("isFiniteJson accepts JSON values and rejects non-finite numbers and non-JSON values", () => {
	assert.equal(isFiniteJson({ a: [1, "x", null, true] }), true);
	assert.equal(isFiniteJson({ a: [Number.POSITIVE_INFINITY] }), false);
	assert.equal(isFiniteJson(undefined), false);
	assert.equal(isFiniteJson(new Date()), false);
	let deep: unknown = 1;
	for (let level = 0; level < 64; level++) deep = [deep];
	assert.equal(isFiniteJson(deep), true);
	assert.equal(isFiniteJson([deep]), false);
	assert.throws(() => parseValue(`${"[".repeat(65)}1${"]".repeat(65)}`), BodyshopError);
});

test("sanitizeForDisplay escapes terminal control characters but keeps newlines and tabs", () => {
	assert.equal(sanitizeForDisplay("a\u001b]0;x\u0007b"), "a\\u{1b}]0;x\\u{7}b");
	assert.equal(sanitizeForDisplay("c\u009b2J\u202e"), "c\\u{9b}2J\\u{202e}");
	assert.equal(sanitizeForDisplay("\u061c\u200e\u200f"), "\\u{61c}\\u{200e}\\u{200f}");
	assert.equal(sanitizeForDisplay("line\n\tnext"), "line\n\tnext");
});

test("describeValue shows the JSON type", () => {
	assert.equal(describeValue(0.5), "0.5 (number)");
	assert.equal(describeValue("0.5"), '"0.5" (string)');
	assert.equal(describeValue(null), "null (null)");
	assert.equal(describeValue([1]), "[1] (array)");
});
