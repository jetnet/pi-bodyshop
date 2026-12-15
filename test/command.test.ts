import assert from "node:assert/strict";
import { test } from "node:test";
import { parseCommand } from "../src/command.ts";
import { BodyshopError } from "../src/errors.ts";

test("empty input and show aliases show the overrides", () => {
	assert.deepEqual(parseCommand(""), { kind: "show" });
	assert.deepEqual(parseCommand("   "), { kind: "show" });
	assert.deepEqual(parseCommand("ls"), { kind: "show" });
	assert.deepEqual(parseCommand("last"), { kind: "last" });
	assert.deepEqual(parseCommand("help"), { kind: "help" });
});

test("set parses the path, the global flag, and a value with spaces", () => {
	assert.deepEqual(parseCommand("set core_parameters.steering_scale 0.5"), {
		kind: "set",
		global: false,
		path: ["core_parameters", "steering_scale"],
		value: 0.5,
	});
	assert.deepEqual(parseCommand('set -g chat_template_kwargs {"reasoning_effort": "max"}'), {
		kind: "set",
		global: true,
		path: ["chat_template_kwargs"],
		value: { reasoning_effort: "max" },
	});
	assert.deepEqual(parseCommand("set stop_reason hello world"), {
		kind: "set",
		global: false,
		path: ["stop_reason"],
		value: "hello world",
	});
});

test("a first token that is not a subcommand is the short form of set", () => {
	assert.deepEqual(parseCommand("temperature 0.7"), { kind: "set", global: false, path: ["temperature"], value: 0.7 });
	assert.deepEqual(parseCommand("--global top_p 0.9"), { kind: "set", global: true, path: ["top_p"], value: 0.9 });
});

test("unset, rm, and drop take exactly one path", () => {
	assert.deepEqual(parseCommand("unset temperature"), { kind: "unset", global: false, path: ["temperature"] });
	assert.deepEqual(parseCommand("rm -g temperature"), { kind: "unset", global: true, path: ["temperature"] });
	assert.deepEqual(parseCommand("drop reasoning_effort"), { kind: "drop", global: false, path: ["reasoning_effort"] });
	assert.throws(() => parseCommand("drop reasoning_effort extra"), BodyshopError);
	assert.throws(() => parseCommand("unset"), BodyshopError);
});

test("reset selects the model, the global scope, or everything", () => {
	assert.deepEqual(parseCommand("reset"), { kind: "reset", target: "model" });
	assert.deepEqual(parseCommand("reset -g"), { kind: "reset", target: "global" });
	assert.deepEqual(parseCommand("reset --all"), { kind: "reset", target: "all" });
	assert.throws(() => parseCommand("reset everything"), BodyshopError);
});

test("invalid input reports a BodyshopError", () => {
	assert.throws(() => parseCommand("temperature"), BodyshopError);
	assert.throws(() => parseCommand("set"), BodyshopError);
	assert.throws(() => parseCommand("set messages []"), BodyshopError);
	assert.throws(() => parseCommand("show extra"), BodyshopError);
	assert.throws(() => parseCommand("set temperature 1e400"), BodyshopError);
});
