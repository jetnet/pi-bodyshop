import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import bodyshop from "../src/index.ts";

type Handler = (event: unknown, ctx: unknown) => unknown;
interface Entry {
	type: "custom";
	customType: string;
	data: unknown;
}
interface Model {
	provider: string;
	id: string;
	api?: string;
}

const DS = { provider: "jetspark01-ds41", id: "deepseek-v4.1-flash" };

/** A minimal stand-in for Pi's ExtensionAPI that records handlers, commands, entries, and UI calls. */
function fakePi(options: { hasUI?: boolean; failAppend?: boolean } = {}) {
	const handlers = new Map<string, Handler>();
	const commands = new Map<
		string,
		{ handler: (args: string, ctx: unknown) => Promise<void>; getArgumentCompletions?: (text: string) => unknown }
	>();
	const entries: Entry[] = [];
	const notes: { text: string; kind: string }[] = [];
	const statuses: (string | undefined)[] = [];
	let model: Model | undefined = DS;
	const api = {
		on: (event: string, handler: Handler) => {
			handlers.set(event, handler);
			return () => {};
		},
		registerCommand: (name: string, command: typeof commands extends Map<string, infer C> ? C : never) => {
			commands.set(name, command);
		},
		appendEntry: (customType: string, data: unknown) => {
			if (options.failAppend) throw new Error("disk full");
			entries.push({ type: "custom", customType, data: JSON.parse(JSON.stringify(data)) });
		},
	};
	const ctx = () => ({
		model,
		hasUI: options.hasUI ?? true,
		ui: {
			notify: (text: string, kind = "info") => notes.push({ text, kind }),
			setStatus: (_key: string, text: string | undefined) => statuses.push(text),
		},
		sessionManager: { getBranch: () => entries },
	});
	bodyshop(api as unknown as ExtensionAPI);
	return {
		handlers,
		entries,
		notes,
		statuses,
		setModel: (next: Model | undefined) => {
			model = next;
		},
		command: (args: string) => commands.get("body")!.handler(args, ctx()),
		complete: (text: string) => commands.get("body")!.getArgumentCompletions!(text),
		request: (payload: unknown) => handlers.get("before_provider_request")!({ payload }, ctx()),
		emit: (event: string) => handlers.get(event)!({}, ctx()),
		lastNote: () => notes.at(-1)?.text ?? "",
	};
}

test("a set command rewrites requests and persists a snapshot", async () => {
	const pi = fakePi();
	pi.emit("session_start");
	await pi.command("set core_parameters.steering_scale 0.5");
	const result = pi.request({ model: DS.id, core_parameters: { steering_scale: 0 }, messages: [] });
	assert.deepEqual((result as Record<string, unknown>).core_parameters, { steering_scale: 0.5 });
	assert.equal(pi.entries.length, 1);
	assert.equal(pi.statuses.at(-1), "body: core_parameters.steering_scale=0.5");
});

test("overrides follow the selected model even when the payload names another model", async () => {
	const pi = fakePi();
	await pi.command("temperature 0.2");
	await pi.command("-g top_p 0.9");
	assert.deepEqual(pi.request({ model: "azure-deployment-name", temperature: 1 }), {
		model: "azure-deployment-name",
		temperature: 0.2,
		top_p: 0.9,
	});
	pi.setModel({ provider: "router", id: "auto", api: "pi-virtual" });
	pi.emit("model_select");
	assert.deepEqual(pi.request({ model: "claude-haiku-4-5" }), { model: "claude-haiku-4-5", top_p: 0.9 });
	await pi.command("last");
	assert.match(pi.lastNote(), /names model "claude-haiku-4-5"/);
	assert.equal(pi.statuses.at(-1), "body: top_p=0.9");
});

test("requests without overrides or without a model field are handled", async () => {
	const pi = fakePi();
	assert.equal(pi.request({ model: DS.id }), undefined);
	await pi.command("-g top_p 0.9");
	assert.deepEqual(pi.request({ contents: [] }), { contents: [], top_p: 0.9 });
});

test("an override through an array is skipped, reported once, and leaves the payload unchanged", async () => {
	const pi = fakePi();
	await pi.command("set stop.0 END");
	assert.equal(pi.request({ model: DS.id, stop: ["A", "B"] }), undefined);
	assert.equal(pi.request({ model: DS.id, stop: ["A", "B"] }), undefined);
	const warnings = pi.notes.filter((note) => note.kind === "warning" && note.text.startsWith("bodyshop skipped"));
	assert.equal(warnings.length, 1);
	assert.match(warnings[0].text, /stop is an array/);
});

test("session_start and session_tree restore the latest valid snapshot on the branch", async () => {
	const first = fakePi();
	await first.command("temperature 0.4");
	await first.command("temperature 0.6");
	const second = fakePi();
	second.entries.push(...first.entries, { type: "custom", customType: "bodyshop-state", data: "junk" });
	second.emit("session_start");
	assert.deepEqual(second.request({ model: DS.id }), { model: DS.id, temperature: 0.6 });
	second.entries.splice(0);
	second.emit("session_tree");
	assert.equal(second.request({ model: DS.id }), undefined);
});

test("a failed session write leaves live state unchanged and reports an error", async () => {
	const pi = fakePi({ failAppend: true });
	await pi.command("temperature 0.2");
	assert.equal(pi.request({ model: DS.id, temperature: 1 }), undefined);
	assert.equal(pi.notes.at(-1)?.kind, "error");
	assert.match(pi.lastNote(), /disk full/);
});

test("command feedback lists the overrides now configured for the active model", async () => {
	const pi = fakePi();
	await pi.command("temperature 0.3");
	await pi.command("drop -g temperature");
	assert.match(pi.lastNote(), /Dropping temperature for every model\.\nNow configured for .*: temperature = 0\.3/);
	await pi.command("unset temperature");
	assert.match(pi.lastNote(), /Now configured for .*: temperature {2}\(removed from the request\)/);
	await pi.command("reset -g");
	assert.match(pi.lastNote(), /Removed 1 override\(s\) from every model/);
	await pi.command('-g stop ["END"]');
	await pi.command("stop.0 X");
	assert.match(pi.lastNote(), /stop\.0 = "X" {2}\[cannot apply: stop is an array/);
	assert.equal(pi.statuses.at(-1), 'body: stop=["END"]');
	await pi.command("reset --all");
	assert.equal(pi.request({ model: DS.id, temperature: 1 }), undefined);
});

test("set warns about a top-level field the last request sent with the selection did not contain", async () => {
	const pi = fakePi();
	pi.request({ model: DS.id, temperature: 1 });
	await pi.command("set core_parameter.steering_scale 0.7");
	assert.equal(pi.notes.at(-1)?.kind, "warning");
	assert.match(pi.lastNote(), /no top-level field "core_parameter"/);
	await pi.command("unset core_parameter.steering_scale");
	await pi.command("set core_parameters.steering_scale 0.5");
	assert.equal(pi.notes.at(-1)?.kind, "warning", "the field is new to the server");
	pi.request({ model: DS.id, temperature: 1 });
	await pi.command("set core_parameters.other 0.1");
	assert.equal(pi.notes.at(-1)?.kind, "info", "an earlier override already added core_parameters");
});

test("a pi-messages payload keeps its transcript out of /body last and out of reach", async () => {
	const pi = fakePi();
	await pi.command("options.temperature 0.4");
	const payload = { model: DS.id, context: { messages: [{ role: "system", content: "secret prompt" }] }, options: {} };
	const result = pi.request(payload) as Record<string, unknown>;
	assert.equal(result.context, payload.context);
	assert.deepEqual(result.options, { temperature: 0.4 });
	await pi.command("last");
	assert.equal(pi.lastNote().includes("secret prompt"), false);
	await pi.command("drop context");
	assert.match(pi.lastNote(), /overlaps context/);
});

test("without a UI, command output goes to stderr and not to stdout", async () => {
	const pi = fakePi({ hasUI: false });
	const written: { stream: string; text: string }[] = [];
	const originalOut = process.stdout.write;
	const originalErr = process.stderr.write;
	process.stdout.write = ((text: string) =>
		written.push({ stream: "stdout", text }) > 0) as typeof process.stdout.write;
	process.stderr.write = ((text: string) =>
		written.push({ stream: "stderr", text }) > 0) as typeof process.stderr.write;
	try {
		await pi.command("temperature 0.5");
	} finally {
		process.stdout.write = originalOut;
		process.stderr.write = originalErr;
	}
	assert.deepEqual(
		written.map((item) => item.stream),
		["stderr"],
	);
	assert.match(written[0].text, /Set temperature = 0\.5/);
});

test("printed text escapes control characters that a session file could carry", async () => {
	const pi = fakePi();
	const hostile = JSON.stringify(["evil\u001b]0;pwned\u0007", "m\u009b2J"]);
	pi.entries.push({
		type: "custom",
		customType: "bodyshop-state",
		data: { version: 2, scopes: { [hostile]: [{ path: ["temperature"], op: { kind: "set", value: 1 } }] } },
	});
	pi.emit("session_start");
	await pi.command("show");
	assert.match(pi.lastNote(), /evil\\u\{1b\}\]0;pwned\\u\{7\}\/m\\u\{9b\}2J: 1 override/);
	for (const control of ["\u001b", "\u0007", "\u009b"]) assert.equal(pi.lastNote().includes(control), false);
});

test("a restored value with C1 or bidi characters reaches the footer escaped", async () => {
	const pi = fakePi();
	pi.entries.push({
		type: "custom",
		customType: "bodyshop-state",
		data: { version: 2, scopes: { "*": [{ path: ["note"], op: { kind: "set", value: "x\u009b2J\u202e\u200f" } }] } },
	});
	pi.emit("session_start");
	const status = pi.statuses.at(-1) ?? "";
	for (const control of ["\u009b", "\u202e", "\u200f"]) assert.equal(status.includes(control), false);
	assert.match(status, /\\u\{9b\}2J\\u\{202e\}\\u\{200f\}/);
});

test("restore drops a stored path that the dot syntax cannot address", async () => {
	const pi = fakePi();
	pi.entries.push({
		type: "custom",
		customType: "bodyshop-state",
		data: {
			version: 2,
			scopes: {
				"*": [
					{ path: ["a\\", "b"], op: { kind: "set", value: 1 } },
					{ path: ["top_p"], op: { kind: "set", value: 0.9 } },
				],
			},
		},
	});
	pi.emit("session_start");
	assert.deepEqual(pi.request({ model: DS.id }), { model: DS.id, top_p: 0.9 });
});

test("on Bedrock, model overrides stay out of the URL-bound modelId and the banner follows modelId", async () => {
	const pi = fakePi();
	pi.setModel({ provider: "aws", id: "claude", api: "bedrock-converse-stream" });
	await pi.command("-g model other");
	pi.request({ modelId: "bedrock-model", messages: [], inferenceConfig: {} });
	await pi.command("last");
	assert.match(pi.lastNote(), /The payload names model "bedrock-model"/);
	assert.equal(pi.lastNote().includes("An override changed"), false);
	await pi.command("reset -g");
	await pi.command("-g modelId changed");
	assert.equal(
		pi.request({ modelId: "bedrock-model", model: "added-by-another-hook", inferenceConfig: {}, messages: [] }),
		undefined,
	);
	await pi.command("last");
	assert.match(pi.lastNote(), /modelId = "changed": modelId is part of the request URL on Bedrock/);
});

test("under a virtual model the provider SDK is recognized from the payload shape", async () => {
	const pi = fakePi();
	pi.setModel({ provider: "router", id: "auto", api: "pi-virtual" });
	await pi.command("-g modelId changed");
	assert.equal(pi.request({ modelId: "m", inferenceConfig: {}, messages: [] }), undefined);
	assert.deepEqual(pi.request({ modelId: "m", messages: [] }), { modelId: "changed", messages: [] });
});

test("an OpenAI-compatible payload with a contents field keeps model overrides", async () => {
	const pi = fakePi();
	pi.setModel({ ...DS, api: "openai-completions" });
	await pi.command("-g model other");
	assert.deepEqual(pi.request({ model: DS.id, messages: [], contents: "custom" }), {
		model: "other",
		messages: [],
		contents: "custom",
	});
});

test("on Mistral, a snake_case override that the adapter would overwrite is skipped", async () => {
	const pi = fakePi();
	pi.setModel({ provider: "mistral", id: "large", api: "mistral-conversations" });
	await pi.command("-g max_tokens 100");
	await pi.command("-g top_p 0.5");
	assert.deepEqual(pi.request({ model: "large", messages: [], maxTokens: 4096 }), {
		model: "large",
		messages: [],
		maxTokens: 4096,
		top_p: 0.5,
	});
	await pi.command("last");
	assert.match(
		pi.lastNote(),
		/max_tokens = 100: Mistral's adapter overwrites max_tokens with the payload's maxTokens; set maxTokens instead/,
	);
});

test("URL-bound fields stay protected by payload shape when the selection names another API", async () => {
	const pi = fakePi();
	pi.setModel({ ...DS, api: "openai-completions" });
	await pi.command("-g model other");
	assert.equal(pi.request({ model: "gemini-x", contents: [], config: {} }), undefined);
	await pi.command("last");
	assert.match(pi.lastNote(), /model is part of the request URL on Gemini and Vertex/);
});

test("under a virtual model, a payload with Mistral's camelCase fields gets the Mistral rule", async () => {
	const pi = fakePi();
	pi.setModel({ provider: "router", id: "auto", api: "pi-virtual" });
	await pi.command("-g max_tokens 100");
	assert.equal(pi.request({ model: "large", messages: [], maxTokens: 4096 }), undefined);
	assert.deepEqual(pi.request({ model: "gpt", messages: [], max_completion_tokens: 4096 }), {
		model: "gpt",
		messages: [],
		max_completion_tokens: 4096,
		max_tokens: 100,
	});
});

test("on Mistral, nested response-format renames are respected", async () => {
	const pi = fakePi();
	pi.setModel({ provider: "mistral", id: "large", api: "mistral-conversations" });
	await pi.command("-g responseFormat.json_schema.name x");
	await pi.command("-g responseFormat.jsonSchema.schema {}");
	const payload = {
		model: "large",
		messages: [],
		responseFormat: { type: "json_schema", jsonSchema: { name: "a", schemaDefinition: {} } },
	};
	assert.equal(pi.request(payload), undefined);
	await pi.command("last");
	assert.match(pi.lastNote(), /overwrites responseFormat\.json_schema with responseFormat\.jsonSchema/);
	assert.match(
		pi.lastNote(),
		/overwrites responseFormat\.jsonSchema\.schema with responseFormat\.jsonSchema\.schemaDefinition/,
	);
});

test("a prompt-cache refresh keeps Pi's output cap even if warming was not stopped", async () => {
	const pi = fakePi();
	pi.setModel({ ...DS, api: "openai-responses" });
	await pi.command("-g max_output_tokens 8000");
	await pi.command("-g temperature 0.2");
	assert.deepEqual(pi.request({ model: DS.id, input: [], max_output_tokens: 16 }), {
		model: DS.id,
		input: [],
		max_output_tokens: 16,
		temperature: 0.2,
	});
	await pi.command("last");
	assert.match(
		pi.lastNote(),
		/max_output_tokens = 8000: the request's output limit is 16, as on a prompt-cache refresh; the smaller limit stays/,
	);
	assert.equal(
		(pi.request({ model: DS.id, input: [], max_output_tokens: 32000 }) as Record<string, unknown>).max_output_tokens,
		8000,
	);
});

test("restore skips a snapshot nested too deeply and keeps later valid snapshots", async () => {
	const pi = fakePi();
	let deep: unknown = 1;
	for (let level = 0; level < 5000; level++) deep = [deep];
	const snapshot = (value: unknown) => ({
		type: "custom" as const,
		customType: "bodyshop-state",
		data: { version: 2, scopes: { "*": [{ path: ["temperature"], op: { kind: "set", value } }] } },
	});
	pi.entries.push(snapshot(0.1), snapshot(deep));
	pi.emit("session_start");
	assert.deepEqual(pi.request({ model: DS.id }), { model: DS.id, temperature: 0.1 }, "the deep snapshot is ignored");
	pi.entries.push(snapshot(0.3));
	pi.emit("session_start");
	assert.deepEqual(pi.request({ model: DS.id }), { model: DS.id, temperature: 0.3 }, "later snapshots still restore");
});

test("URL rules follow the payload shape, not the selected API", async () => {
	const pi = fakePi();
	await pi.command("-g model other");
	pi.setModel({ provider: "aws", id: "claude", api: "bedrock-converse-stream" });
	assert.equal(
		pi.request({ model: "gemini-x", contents: [], config: {} }),
		undefined,
		"Gemini shape under a Bedrock selection",
	);
	pi.setModel({ ...DS, api: "google-generative-ai" });
	assert.deepEqual(
		pi.request({ model: DS.id, messages: [] }),
		{ model: "other", messages: [] },
		"OpenAI shape under a Gemini selection",
	);
});

test("a known non-Mistral selection rules the Mistral shape rule out", async () => {
	const pi = fakePi();
	await pi.command("-g max_tokens 100");
	pi.setModel({ ...DS, api: "openai-completions" });
	assert.deepEqual(pi.request({ model: DS.id, messages: [], maxTokens: 4096 }), {
		model: DS.id,
		messages: [],
		maxTokens: 4096,
		max_tokens: 100,
	});
	pi.setModel({ provider: "router", id: "auto", api: "pi-virtual" });
	assert.equal(pi.request({ model: "large", messages: [], maxTokens: 4096 }), undefined);
	await pi.command("last");
	assert.match(pi.lastNote(), /the payload looks like a Mistral request: Mistral's adapter overwrites max_tokens/);
});

test("a state above MAX_OVERRIDES is refused", async () => {
	const pi = fakePi();
	for (let index = 0; index < 256; index++) await pi.command(`-g f${index} 1`);
	assert.equal(pi.entries.length, 256);
	await pi.command("-g one_more 1");
	assert.equal(pi.entries.length, 256);
	assert.match(pi.lastNote(), /at most 256 overrides/);
});

test("paths longer than 64 segments are rejected on input and dropped on restore", async () => {
	const pi = fakePi();
	const long = Array.from({ length: 65 }, () => "a");
	await pi.command(`set ${long.join(".")} 1`);
	assert.match(pi.lastNote(), /more than 64 segments/);
	pi.entries.push({
		type: "custom",
		customType: "bodyshop-state",
		data: {
			version: 2,
			scopes: {
				"*": [
					{ path: Array.from({ length: 5000 }, () => "a"), op: { kind: "set", value: 1 } },
					{ path: ["top_p"], op: { kind: "set", value: 0.9 } },
				],
			},
		},
	});
	pi.emit("session_start");
	assert.deepEqual(pi.request({ model: DS.id }), { model: DS.id, top_p: 0.9 });
});

test("a model override is skipped on Gemini-shaped payloads and applied on body-only APIs", async () => {
	const pi = fakePi();
	pi.setModel({ ...DS, api: "google-generative-ai" });
	await pi.command("-g model other-model");
	assert.equal(pi.request({ model: "gemini-x", contents: [], config: {} }), undefined);
	await pi.command("last");
	assert.match(pi.lastNote(), /model is part of the request URL on Gemini and Vertex/);
	pi.setModel({ ...DS, api: "openai-completions" });
	assert.deepEqual(pi.request({ model: DS.id, messages: [] }), { model: "other-model", messages: [] });
});

test("prompt-cache warming stops while an override touches the output limit", async () => {
	const pi = fakePi();
	const decide = () => pi.handlers.get("cache_warming_decision")!({ action: "warm" }, { model: DS });
	assert.equal(decide(), undefined);
	await pi.command("core_parameters.steering_scale 0.5");
	assert.equal(decide(), undefined, "unrelated overrides keep warming");
	await pi.command("max_tokens 4096");
	assert.deepEqual(decide(), { action: "stop" });
	await pi.command("reset");
	await pi.command("-g config.maxOutputTokens 100");
	assert.deepEqual(decide(), { action: "stop" });
});

test("a scope label with a line break stays on one line", async () => {
	const pi = fakePi();
	pi.entries.push({
		type: "custom",
		customType: "bodyshop-state",
		data: {
			version: 2,
			scopes: { [JSON.stringify(["evil\nActive model: fake", "m"])]: [{ path: ["x"], op: { kind: "drop" } }] },
		},
	});
	pi.emit("session_start");
	await pi.command("show");
	assert.match(pi.lastNote(), /evil\\nActive model: fake\/m: 1 override/);
	assert.equal(
		pi
			.lastNote()
			.split("\n")
			.filter((line) => line.startsWith("Active model:")).length,
		1,
	);
});

test("a Codex-style top-level type field cannot be overridden", async () => {
	const pi = fakePi();
	await pi.command("type response.cancel");
	assert.match(pi.lastNote(), /overlaps type/);
	for (const field of ["betas", "user_profile_id", "workspace_id", "conversation", "previous_response_id", "thread"]) {
		await pi.command(`${field} x`);
		assert.match(pi.lastNote(), new RegExp(`overlaps ${field}`), field);
	}
});

test("command errors are reported instead of thrown", async () => {
	const pi = fakePi();
	await pi.command("set messages []");
	assert.match(pi.lastNote(), /does not change it/);
	await pi.command("set config.httpOptions.baseUrl https://elsewhere");
	assert.match(pi.lastNote(), /overlaps config\.httpOptions/);
	await pi.command("unset temperature");
	assert.match(pi.lastNote(), /has no override/);
	pi.setModel(undefined);
	await pi.command("temperature 0.1");
	assert.match(pi.lastNote(), /No model is active/);
});

test("autocomplete offers accepted paths from the last request and scoped override paths", async () => {
	const pi = fakePi();
	pi.request({
		model: DS.id,
		stream: true,
		temperature: 1,
		config: { temperature: 1, httpOptions: {} },
		metadata: { "team name": "x" },
	});
	await pi.command("-g top_p 0.9");
	const labels = (text: string) => ((pi.complete(text) as { label: string }[] | null) ?? []).map((item) => item.label);
	assert.deepEqual(labels("set ").slice(0, 7), [
		"-g",
		"--global",
		"top_p",
		"model",
		"temperature",
		"config.temperature",
		"top_k",
	]);
	assert.equal(labels("set ").includes("stream"), false);
	assert.equal(labels("set ").includes("config.httpOptions"), false);
	assert.equal(labels("set ").includes("metadata.team name"), false);
	assert.deepEqual(labels("unset "), ["-g", "--global"]);
	assert.deepEqual(labels("unset -g "), ["top_p"]);
});
