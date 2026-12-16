# pi-bodyshop

A Pi extension that edits the request body Pi sends to the model, from the chat. Type `/body <field> <value>` and the next request carries it: sampling parameters such as `temperature`, server-specific fields such as `core_parameters.steering_scale`, or anything else the endpoint accepts. No model reload, no `models.json` edit.

```text
/body core_parameters.steering_scale 0.5     the next request carries {"core_parameters": {"steering_scale": 0.5}}
/body last                                   shows what the last request received
```

## Install

```sh
pi install ~/src/pi-bodyshop     # adds the package to ~/.pi/agent/settings.json
pi -e ~/src/pi-bodyshop          # or: load it for one run only
```

## Commands

| Command | Effect |
|---|---|
| `/body` | Show the overrides for the active model and the global ones. |
| `/body [set] [-g] <path> <value>` | Set a field. Without `-g` it applies to the active model only; with `-g` to every model. `set` may be omitted. |
| `/body unset [-g] <path>` | Remove an override from one scope. A global override for the same path, or else Pi's own value, applies again. |
| `/body drop [-g] <path>` | Remove the field from the request body. |
| `/body reset [-g \| --all]` | Clear the active model's overrides, the global ones (`-g`), or all of them (`--all`). |
| `/body last` | Show the last request: applied and skipped overrides, and the payload (protected fields omitted). |
| `/body help` | Show the command summary. |

Aliases: `rm` for `unset`, `ls` and `list` for `show`.

Examples:

| Command | Next request |
|---|---|
| `/body core_parameters.steering_scale 0.5` | `core_parameters.steering_scale` is `0.5`; other fields in `core_parameters` stay. |
| `/body set chat_template_kwargs {"reasoning_effort": "max"}` | `chat_template_kwargs` is replaced by that object. |
| `/body -g top_p 0.9` | `top_p` is `0.9` for every model. |
| `/body stop ["END"]` | `stop` is the list `["END"]`. |
| `/body drop reasoning_effort` | The request has no `reasoning_effort` field; the server's default applies. |
| `/body unset core_parameters.steering_scale` | The override is gone; Pi's value applies again. |

The footer shows the overrides in effect for the active model, for example `body: core_parameters.steering_scale=0.5`. Autocomplete suggests subcommands, `-g`, stored override paths, fields of the last request, and common sampling parameters.

## How a request is changed

```mermaid
sequenceDiagram
    actor You
    participant B as bodyshop
    participant P as Pi
    participant S as Provider SDK
    participant M as Model server

    You->>B: /body core_parameters.steering_scale 0.5
    B->>P: save snapshot in the session
    B-->>You: confirmation + "Now configured for ..."

    Note over P: next turn
    P->>P: build the payload (+ samplingParams on OpenAI-style APIs)
    P->>B: before_provider_request(payload)
    Note over B: 1. collect overrides: global, then model
    Note over B: 2. possible cache refresh (output limit ≤ 16): keep the limit
    Note over B: 3. skip fields the SDK moves into the URL or overwrites
    Note over B: 4. apply the rest, skip paths through arrays or scalars
    B-->>You: warning the first time an override is skipped
    B->>P: rewritten payload (recorded for /body last)
    P->>S: payload, after any later extensions
    S->>M: HTTP request
```

Overrides reach only requests that go through Pi's `before_provider_request` event: the agent's own turns and prompt-cache refreshes. Pi 1.10.0 sends its built-in compaction and branch summaries without this event, so those carry no overrides.

## Paths and values

| Rule | Example |
|---|---|
| Dots nest objects. Missing or `null` objects on the way are created. | `core_parameters.steering_scale` |
| A backslash keeps a dot inside a key. | `a\.b.c` is the key `a.b`, then `c` |
| Every segment is an object key, including numbers. | `logit_bias.50256` |
| Arrays and scalars are replaced as a whole; a path never indexes into them. | `/body stop ["END"]`, not `/body stop.0 END` |
| A path has at most 64 segments and no whitespace, control, or bidirectional formatting characters. | |

A path that runs through an existing array or scalar (for example `stop.0` when `stop` is a list) does not change the request: the override is skipped and reported. When `stop` is missing, `stop.0` creates the object `{"0": ...}`.

Values are parsed as JSON when they are valid JSON; any other text becomes a string. The confirmation shows the resulting type.

| You type | Value |
|---|---|
| `0.5` | `0.5` (number) |
| `true`, `null` | boolean, null |
| `max` or `"max"` | `"max"` (string) |
| `["END"]`, `{"a": 1}` | array, object |

Numbers must be finite, and arrays and objects may nest at most 64 levels.

## Scopes

| Scope | How to set | Applies to |
|---|---|---|
| Model | no flag | requests sent while that `provider/model` is selected |
| Global | `-g` | requests to every model |

- Model overrides apply after global ones, so they win for the same path, and a model override of a parent object replaces global overrides inside it.
- `set`, `drop`, and `unset` confirm with a line `Now configured for <model>: ...` that lists what is configured at that path. That is configuration; whether an override reaches a request also depends on the payload Pi builds, which `/body last` shows.
- `/body` marks global overrides that a model override supersedes and overrides that another override blocks (for example a global `stop = ["END"]` with a model `stop.0`).
- The selected model decides the scope. Pi does not tell extensions which model a request targets, so under a virtual model the overrides reach whichever physical model the router picks, and with Azure deployment-name mapping the payload's `model` field holds the deployment name.

## Fields /body never changes

These fields carry what Pi itself builds, reads back, or routes by. `/body` rejects a path that equals one of them, lies inside one, or contains one: `config` is rejected, `config.temperature` is allowed.

| Field | API | Why |
|---|---|---|
| `messages`, `input`, `contents`, `context` | Chat Completions, Anthropic, Mistral, Bedrock; Responses, Google Interactions; Gemini, Vertex; pi-messages | The conversation. `context` is the pi-messages transcript, including the system prompt and tools. |
| `system`, `instructions`, `system_instruction`, `config.systemInstruction` | Anthropic, Bedrock; Responses; Google Interactions; Gemini, Vertex | The system prompt. |
| `tools`, `functions`, `toolConfig.tools`, `config.tools` | most APIs; Chat Completions (legacy); Bedrock; Gemini, Vertex | Tool definitions. |
| `stream`, `tool_stream` | most APIs; Chat Completions | Streaming mode that Pi parses. |
| `store` | Chat Completions, Responses, Azure, Codex, Google Interactions | Pi sets `false`; without it the provider may retain the conversation. |
| `stream_options.include_usage` | Chat Completions | Pi reads token usage from it. |
| `n`, `config.candidateCount` | Chat Completions; Gemini, Vertex | Pi reads only the first choice. |
| `include` | Responses, Azure, Codex | Pi requests `reasoning.encrypted_content` to replay reasoning. |
| `conversation`, `previous_response_id` | Responses | Attach server-side conversation state. |
| `thread` | Anthropic | Continuation thread that Pi manages. |
| `config.cachedContent`, `config.continuationToken` | Gemini, Vertex | Attach server-side context. |
| `cached_content`, `continuation_token`, `previous_interaction_id` | Google Interactions | Attach stored state. Pi never sends them (`store: false`). |
| `webhook_config` | Google Interactions | Sends result events to other URIs. |
| `type` | Codex WebSocket | The frame is `{"type": "response.create", ...payload}`. |
| `betas`, `user_profile_id`, `workspace_id` | Anthropic | The SDK turns them into request headers. |
| `config.httpOptions` | Gemini, Vertex | The SDK builds the request URL from it, so the request and its credentials could go elsewhere. |
| `config.abortSignal` | Gemini, Vertex | Pi's cancellation signal. |
| `config.automaticContinuation` | Gemini, Vertex | Pi sets it to `false`; otherwise the SDK opens further streams that bypass this extension. |
| `config.generationOutputConfig` | Vertex | Where generated output is written. |
| `config.routingConfig` | Vertex | Lets the server choose the model, bypassing the selected one. |
| `fallbacks` | Anthropic | Fallback models Pi builds from the model configuration, each with its own output limit. |
| `provider`, `providerOptions.gateway` | OpenRouter, Vercel AI Gateway | Upstream routing Pi builds from the model configuration. |

## Overrides that are skipped

Some overrides would not reach the server as written. The extension skips them, warns once, and lists them with the reason under "Overrides skipped" in `/body last`.

| Situation | Why | Instead |
|---|---|---|
| The path runs through an array or scalar | Writing into it would change the field's type | Replace the field as a whole |
| `modelId` on Bedrock | The SDK puts it into the request URL | Select the model with `/model` |
| `model` on Gemini or Vertex | The SDK puts it into the request URL | Select the model with `/model` |
| A Mistral snake_case field whose camelCase source is in the payload | Mistral's adapter writes the camelCase value over it | Set the camelCase field (table below) |
| `…json_schema` or `…json_schema.schema` inside Mistral's response format, when `jsonSchema` or `schemaDefinition` is present | Same overwrite, one level down | Set `jsonSchema` or `schemaDefinition` |
| An output-limit field on a request whose limit is 16 or less | It may be a prompt-cache refresh (see below) | — |

Mistral renames: `topP`, `maxTokens`, `randomSeed`, `responseFormat`, `toolChoice`, `presencePenalty`, `frequencyPenalty`, `parallelToolCalls`, `reasoningEffort`, `promptMode`, `promptCacheKey`, `safePrompt` become `top_p`, `max_tokens`, `random_seed`, `response_format`, `tool_choice`, `presence_penalty`, `frequency_penalty`, `parallel_tool_calls`, `reasoning_effort`, `prompt_mode`, `prompt_cache_key`, `safe_prompt`.

How the SDK is recognized:

| SDK | Recognized by |
|---|---|
| Bedrock | Payload has `modelId` and `inferenceConfig` (Pi builds every Bedrock request this way) |
| Gemini, Vertex | Payload has a `contents` array, a `config` object, and no `messages` |
| Mistral | Selected model's API is `mistral-conversations`; or, when the selection is a virtual model, the payload has one of the camelCase fields above next to `messages` |

The payload shape decides for Bedrock and Gemini, so a selection that names another model than the request does not matter. A Mistral request under a selection with another known API (for example after switching models while a request is prepared) is not recognized; this keeps camelCase fields that `samplingParams` adds to an OpenAI-compatible request from being mistaken for Mistral. When Mistral is recognized only by payload shape, the skip reason starts with "the payload looks like a Mistral request".

Not predicted: the Bedrock SDK builds requests from its operation schema, so fields outside it, including an added `model`, are not expected to reach the server (not verified against a live request).

## Prompt-cache warming

Pi keeps prompt caches warm by replaying the last request with an output limit of one token; OpenAI Responses, Azure OpenAI Responses, and Codex raise that to their minimum of 16. Refreshes go through the same event, so an override of the output limit would lift Pi's cap. The extension prevents that in two ways:

1. While an override touches an output-limit field, it asks Pi to stop warming (`cache_warming_decision`). Output-limit fields: `max_tokens`, `max_completion_tokens`, `max_output_tokens`, `maxTokens`, `options.maxTokens`, `config.maxOutputTokens`, `generation_config.max_output_tokens`, `inferenceConfig.maxTokens`.
2. The payload hook treats any request whose output limit is 16 or less as a possible refresh and keeps that limit. This covers the cases the first step cannot: an extension loaded later that chooses to warm, or an override changed after the decision.

Limits of this protection:

- Bedrock adds the thinking budget to the limit when reasoning is on, so its refreshes can exceed 16 and only step 1 protects them. To rule out other extensions overriding step 1, set `"cacheWarming": "off"` in Pi's global settings. Anthropic is not affected: Pi does not replay budget-based thinking requests for warming, and adaptive thinking keeps the limit of one token.
- An ordinary request with a limit of 16 or less (a model or `samplingParams` configured that low, or a limit Pi clamped to the remaining context) is treated as a possible refresh too: the smaller limit stays.
- Changing an override while idle stops warming only when the change touches an output-limit field (step 1). Other changes do not: the refresh carries the current overrides, as the next request will, so it warms the cache entry that request reads.

## Interaction with Pi and other extensions

- Pi merges `samplingParams` from `models.json` before this event on `openai-completions`, `openai-responses`, and `azure-openai-responses`, so a `/body` override of the same path wins.
- Other extensions that handle `before_provider_request` run in load order and can still change the payload afterwards.
- `/body last` shows the payload as this extension passed it on, not the bytes on the wire. It names the payload's model field (`model`, or `modelId` on Bedrock) when it differs from the selected model and says when an override changed it.
- Endpoints often ignore unknown fields silently. When `set` adds a top-level field that the last request with the same model did not contain, the confirmation becomes a warning naming the field; fields added by earlier overrides count as present.

## Session storage

- Each change is saved as a session entry of type `bodyshop-state` (format version 2) before it takes effect. If Pi cannot write it, the change is reported as failed and nothing changes. The entry does not enter the model context.
- On session start, resume, and `/tree` navigation the latest valid snapshot on the active branch is restored. A new session starts without overrides.
- Pi writes a new session file only with the first message. Overrides set before it are written together with that message and are lost if Pi exits before any message.
- Model scopes are stored as the JSON pair `["provider", "modelId"]`, because both IDs may contain slashes.
- The state holds at most 256 overrides across all scopes; a command that would exceed it is refused.

## Threat model

The person typing `/body` is the operator, and every override is deliberate. The operator is responsible for what a field does to the model's output and to cost (for example `max_tokens`, `temperature`, a reasoning effort, or `model` on APIs that send it in the body) and for how a server treats unknown fields.

The extension guarantees:

1. **Pi keeps control of what it manages.** Protected fields are never changed, and overrides the SDK would move into the URL or overwrite are skipped, as far as the SDK is recognized.
2. **Session data is untrusted.** A snapshot with a malformed scope or override, a non-finite number, nesting deeper than 64 levels, or more than 256 overrides is ignored as a whole, and the previous snapshot stays in effect. Overrides whose paths current rules forbid, or that the dot syntax cannot address, are dropped individually. Text shown to you has control and bidirectional formatting characters escaped, and model IDs show line breaks and tabs as escapes.
3. **Pi's own cost caps hold**, within the limits listed under "Prompt-cache warming".
4. **It reports what it did.** `/body last` lists applied and skipped overrides with reasons.

Out of reach: requests that do not pass through `before_provider_request`, and provider APIs that Pi 1.10.0 does not build.

## Output

- In the terminal UI and RPC mode, command output is a notification.
- In print and JSON modes, which have no UI, it goes to stderr, so stdout keeps only the mode's own output.

## Development

```sh
npm install
npm test        # node:test unit tests, including a fake ExtensionAPI
npm run check   # biome format and lint, then tsc --noEmit
```

The core logic (`src/path.ts`, `src/value.ts`, `src/overrides.ts`, `src/command.ts`, `src/format.ts`, `src/complete.ts`) does not depend on Pi at runtime; `src/index.ts` wires it to Pi's extension API.
