# The SDK wire format: a reference for Go, Java and C#

This page describes the HTTP requests an attached agent makes. **It is a reference, not a tested SDK**: there is no
Go, Java or C# client in this repository, and nothing here has been run from those languages. The Python SDK
(`sdk/python`) and the TypeScript SDK (`sdk/typescript`) make exactly these requests and are tested against the
service by `dev/smoke/attached.py`. The contract the service is held to is `agentfactory/contract/doors.json` and
`shapes.json`.

## Every request

- `Authorization: Bearer <the attached agent's key>`. The key reads `afatt_` and 43 characters. It works once a second
  person has approved the attachment, and stops working when the agent is detached.
- JSON bodies, `Content-Type: application/json`.
- Refusals are `{"error": "<plain sentence>"}` with the status that fits (400 wrong in itself, 401 the key, 403 not
  allowed, 404 not there or not this agent's, 409 conflicts with how the run stands, 423 locked down or blocked, 429
  rate limited, 402 a budget, 501 not built). The gateway answers OpenAI's shape instead:
  `{"error": {"message", "type", "code", "param", "control", "completion"}}`.
- `X-Agentfactory-Run: <run id>` names the run a model or tool call belongs to.
- `X-Agentfactory-Subagent: <name>` names the agent inside the attached agent that makes a model call or a `tools/call`
  (see Agents inside one agent).

## A run

| Request | Body | Answer |
|---|---|---|
| `POST /api/sdk/runs` | `{"agent": "<id>", "run": {"input": {…}, "trace_id"?: "…", "parent_run"?: "<run of the same agent>", "started_at"?: "<ISO 8601>", "user"?: {"email", "name"?}}}`. `user` is the person the run is for, as the agent states it: shown beside the agent and counted in that person's costs; it changes no permission. | 201 `{"run_id", "state": "running", "entries", "run_url", "protocol": "live"}` |
| `POST /api/sdk/runs/{run}/entries` | `{"entries": [{"id": "<your id>", "kind": "note" \| "error", "title", "detail"?, "node"?, "data"?, "because"?: ["<run>#<seq>" or an earlier id], "tainted"?}]}` | `{"run", "accepted", "total"}`. An id sent again is not added again; the same id with other content is 409. `data` may not hold `cost_usd`, `tokens`, `model`, `approved`, `by`, `outcome`, `control` and the like. |
| `POST /api/sdk/runs/{run}/gate` | `{"prompt", "node"?, "approvers"?: [roles], "shape"?: "decision" \| "form" \| "verdicts", "fields"?, "items"?, "verdicts"?, "timeout_s"?, "on_timeout"?: "abort" \| "escalate", "escalate_to"?, "external"?, "tool"?}` | 201 `{"gate", "run", "state": "suspended", "deadline"}` |
| `GET /api/sdk/runs/{run}/control?wait=<0..25>` | | `{"kill": {reason, by, at} \| null, "answer": {gate, answer, by, at} \| null, "steer": {guidance, model, hold_at_next_gate, by, at} \| null}`. Waits up to `wait` seconds for something to hand over. A kill comes on every poll; an answer and a steer once each. |
| `POST /api/sdk/runs/{run}/finish` | `{"state": "done" \| "failed" \| "killed", "result"?: {…}, "error"?: "…", "dropped_entries"?: n}` | `{"run_id", "state", "entries", "run_url", "protocol"}`. `killed` only after a stop; a stopped run cannot finish `done`. |
| `GET /api/sdk/runs/{run}` | | `{"id", "agent", "state", "error", "suspension", "answer", "reported_by"}` |
| `GET /api/sdk` | | what these doors are, their addresses and what is recorded |

A run waiting at a gate refuses model and tool calls (409) until the agent has taken the answer from the control poll.
A run whose agent sends nothing for `ATTACHED_RUN_LEASE_S` seconds (default 300) is closed as abandoned; a control
poll in progress counts as sending.

## Model calls

`POST /api/a2a/gateway/v1/chat/completions` with OpenAI's chat completion request: `model` (`auto`, a tier or a model
the agent's policy lets it name), `messages`, `temperature`, `max_tokens` or `max_completion_tokens`,
`response_format` (`text`, `json_object` or `json_schema`), `seed`, `user`, `tools`, `tool_choice`, `parallel_tool_calls`,
`reasoning_effort`, `stream` and `stream_options` (`include_usage`). The answer is OpenAI's `chat.completion` with
`cost_usd` (null when the model has no price set), `screened` (every verdict that flagged or withheld something, each with
its `action`, `control` and `reasons`) and `run_entry`, the run's record of the call. `GET /api/a2a/gateway/v1/models`
lists what the agent may call, each model with its prices (below).

`usage` on every answer, streamed too: `prompt_tokens` (every input token, cached ones included), `completion_tokens`
(every output token, the model's thinking included), `total_tokens`, `prompt_tokens_details.cached_tokens` (the input the
provider read from its cache: Gemini's `cachedContentTokenCount`, Claude's cache reads; 0 when none) and
`completion_tokens_details.reasoning_tokens` (the thinking inside `completion_tokens`: Gemini's `thoughtsTokenCount`; 0
when the provider reports none, as Claude does not). A stream sends the usage in its usage chunk when
`stream_options.include_usage` is true, and on its finish chunk otherwise.

`cost_usd` prices the uncached input at `price_in`, the cached input at `price_cached_in`, input written to the cache
(Claude) at `price_cache_write` and the output at `price_out`; a prompt longer than the model's
`long_context.threshold_tokens` is priced at its `long_context` prices. The run's spend, the agent's daily cost limit and
the period budgets add up these same figures.

Request settings, checked against the model the call goes to before anything is counted or sent:
- `response_format` `json_object` is passed on (`text.format` on the Responses API); Claude takes none and refuses it with
  400 `unsupported_parameter` (send `json_schema`). `json_schema` is passed on as before.
- `seed` (a whole number) is passed on to Gemini and other OpenAI-compatible models (`random_seed` for Mistral); a model
  whose endpoint takes none (Claude, the Responses API) refuses it with 400 `unsupported_parameter`, `param` `seed`.
- `reasoning_effort` must be one the model takes: its `reasoning_efforts` in `/v1/models` (Gemini: `none`, `minimal`,
  `low`, `medium`, `high`; Claude: `none`, `low` to `max`; any other model: OpenAI's values). Another value is 400
  `invalid_value`, `param` `reasoning_effort`, with `error.accepted` listing the values it takes.
- A fallback of the policy that cannot take one of these is passed over (`tried` says why), never sent the call without it.

Every answer, and every 402 and 429, carries rate-limit headers: `x-ratelimit-limit-requests` and
`x-ratelimit-remaining-requests` (requests_per_minute), `x-ratelimit-limit-tokens` and `x-ratelimit-remaining-tokens`
(tokens_per_day), `x-ratelimit-limit-cost-usd` and `x-ratelimit-remaining-cost-usd` (cost_per_day_usd),
`x-ratelimit-limit-budget-usd` and `x-ratelimit-remaining-budget-usd` (the period budget with least left), each only when
that limit is set; and `x-ratelimit-binding` (the limit with least left, or the one that refused the call:
`requests_per_minute`, `tokens_per_day`, `cost_per_day_usd`, `budget:<scope>:<key>:<period>`, `gateway_capacity`,
`upstream`, or `none`) with `x-ratelimit-limit` and `x-ratelimit-remaining` for it. Every 429 carries `Retry-After` in
seconds: the rate limit's next free place, the time until the oldest counted call leaves the 24-hour window
(tokens_per_day), the provider's own, or 5 when the gateway is busy.

A call naming a run that waits at a gate (`POST /api/sdk/runs/{run}/gate`) is refused 409 `run_not_open` with `error.gate`
(the gate's key, or a list when it waits at several) and `error.state` `suspended`: nothing is sent, counted or charged.
Wait on the control poll for the answer, then call again.

Every answer, and every refusal the gateway recorded, carries where the call's time went, in milliseconds: the header
`X-Agentfactory-Timing: total_ms=…, model_ms=…, model_tries=…, model_last_try_ms=…, screen_ms=…`, and the same figures as
`timing` in an answer and `error.timing` in a refusal. `model_ms` is the whole wait for the model: every try and the
pauses between tries (a try that times out or comes back broken is sent again, up to four times); it is absent when no
model was called. `model_last_try_ms` is the try that answered. `screen_ms` is the screener. What is left of
`total_ms` is the gateway's own work. `diagnose_ms` is added when a blocked call was diagnosed.

`GET /api/a2a/gateway/v1/policy` is the agent's own settings, read-only, for a settings page of its own. People change
them in the console; the key changes nothing. It answers:

- `models`: `allowed` (the same models as `/v1/models`, each with `label`, `tier`, `connection`, the connection's
  `kind` (`vertex`, `openai` or `anthropic`) and the `location` its calls are processed in (a Vertex AI location such
  as `europe-west1`, `us` or `global`; null for a connection that names none), its prices in USD per million tokens
  (`price_in`, `price_cached_in`, `price_cache_write`, `price_out`, null when no price is set; `long_context`
  `{threshold_tokens, price_in, price_cached_in, price_out}` or null), `context_window` (null when not known),
  `reasoning_efforts`, `prices_defaulted` (the prices filled in from the model's family because a platform admin set
  none, with `prices_source` saying from what) and its `fallbacks`; `/v1/models` lists the same prices),
  `default` (what the policy names for `auto`), `auto`
  (the model `auto` reaches now), `tiers` and the policy's `fallbacks`.
- `limits`: `requests_per_minute` (the last 60 seconds), `tokens_per_day` and `cost_per_day_usd` (the last 24 hours,
  rolling), each `{limit, used, remaining}`; `limit` is null when none is set, `remaining` null when it cannot be known.
  `cost_per_run_usd` is `{limit, on_cost, scope}`: the cost guardian's limit on one run when it watches this agent
  (null when it does not), and what it does past it (`hold`, `stop` or `raise`). It is one figure for every agent the
  guardian watches, checked about every 10 seconds.
- `budgets`: the period budgets that apply (the deployment's, the use case's): `amount_usd`, `period` (a rolling day,
  week or month), `spent_usd`, `remaining_usd`.
- `spend`: the agent's answered calls over `last_24h`, `last_30d`, `today_utc` and `month_utc`: `calls`, `tokens_in`,
  `tokens_out`, `cost_usd` (the priced calls) and `unpriced_calls`.
- `policy`: `data_class`, `screening` (`off` when the agent's policy switches screening off, the `flagged` controls,
  the `preset` they amount to, the `screener` in use, `refused_tool_result`: `refuse_call` or `withhold`, and
  `refused_tool_result_from`: the agent's policy or the deployment's control),
  `diagnose_blocks`, and `unpriced_models` (`refuse` or `count_zero`).
- `run`, with `?run=<id>`: one of the agent's own runs with its `state`, `model_calls`, tokens (`tokens_in`,
  `tokens_out`, `tokens_cached_in`, `tokens_reasoning_out`), `cost_usd` and `tool_calls`. Any other run is 404.
- `not_kept`: what the platform holds no value for (how long a model's provider keeps what it is sent). A deployment
  without this door answers 501 `not_built`.

`GET /api/sdk/runs/{run}` also answers what the run's model calls used and cost: `tokens` (`in`, `out`, `total`,
`cached_in`, `cache_write_in`, `reasoning_out`), `cost_usd` (null when a call reached a model with no price set) and
`unpriced_models`.

- `reasoning_effort` is passed on as sent when the model takes it (above) and recorded in the run's `model.call`; a value
  the endpoint still refuses comes back as its 400.
- Gemini models on Vertex AI are called through Gemini's native API (unless the deployment or the model is set to the
  compatible endpoint), translated both ways: the answer is the same chat-completions shape. A tool call's thought
  signature is `extra_content.google.thought_signature`, as before; send it back untouched. A blocked reply or prompt is
  400 `model_blocked` with Gemini's own reason in `blocked.native_finish_reason` or `blocked.block_reason`.
- Claude models are named `anthropic/claude-…` (for example `anthropic/claude-opus-5-5`); everything else is unchanged. Send a Claude reply's tool calls back untouched: the first carries the turn's thinking under `extra_content`.

Tool calling, as Chat Completions does it. Run against this service: the official `openai` Python client (both
gateways, with and without streaming, answers sent back as returned and as `model_dump()` gives them) and a LangGraph
ReAct agent using `ChatOpenAI` on the Chat Completions API, without streaming. Other clients that use Chat Completions
(the OpenAI Agents SDK, CrewAI through LiteLLM, AutoGen, LangChain streaming, the TypeScript `openai` client) have not
been run. A request field or message key outside those named here is refused with 400, not dropped.

- `tools` of type `function` (any other type is 400, naming it); `tool_choice` `none`, `auto`, `required` or
  `{"type": "function", "function": {"name": …}}`; `parallel_tool_calls`. All are passed to the model as sent.
- The answer's `message.tool_calls`, with `finish_reason` `"tool_calls"`, are the model's endpoint's own entries. Send
  each back in the next request's assistant message exactly as it came (content null or empty): the gateway passes
  it back untouched, so a field the provider attached is kept (Vertex AI attaches a Gemini model's thought signature
  under `extra_content`, which the next turn must carry). The gateway keeps it only if the client sends it back:
  `ChatOpenAI` (langchain-openai 1.8.5) does not. Nothing here has been run against Vertex AI.
- Answer each with a `tool` message: `tool_call_id` and `content` (a string, or parts of type `text`). A `tool`
  message naming no earlier tool call is 400.
- Each proposed tool call is screened as model output (its name and arguments; a block is 400 `response_screened`)
  and recorded in the run's `model.call` as `tool_calls` (id, name, arguments masked). Each tool result is screened
  as a prompt (a block is 400 `prompt_screened`), recorded as `tool_results` (call id, tool, size, the verdict), and
  marks the run as having read untrusted content, exactly as a broker result does: the broker then refuses tools that
  act or send data outside, in that run and in the agent's other runs for the taint window. A call naming no run marks
  the agent alone.
- Each tool result is screened once: sent again in a later call (same `tool_call_id`, same content), its verdict is
  reused, and `tool_results` says `reused: true`.
- A blocked tool result (400 `prompt_screened`, naming the `tool_call_id` and the control, `param` the message) refuses
  every call that carries it: replace or remove that message's content before calling again. When the agent's policy
  (`refused_tool_result`: `refuse` or `withhold`, set by people in the console or a reviewed policy change) or, when
  it sets none, the deployment's control says `withhold` (`policy.screening.refused_tool_result`), the call goes on
  instead: the model is sent the line "[withheld by screening (<control>): this tool result was not shown to the
  model]" in place of that content, and the answer's `screened` names it with `action: "withheld"` and its `call`.
- An agent whose policy switches screening off is screened at no step; each call is recorded with control `screening.off`
  and `timing.screen_ms` is 0.
- The legacy `functions` and `function_call` fields are refused (400): use `tools` and `tool_choice`.

`stream: true` answers server-sent events in OpenAI's `chat.completion.chunk` shape: a chunk with the role, the content,
each tool call (`index`, `id`, `type` and `function.name`, then `function.arguments`), a chunk with `finish_reason`
(which also carries `cost_usd`, `screened` and `run_entry`), a usage chunk with empty `choices` when
`stream_options.include_usage` is true, then `data: [DONE]`. **The stream arrives whole, after screening**: the gateway
calls the model without streaming, screens the whole answer, and only then sends it as events, all at once, not token
by token. A refusal comes before any event, as the JSON error with its status.

Not built, and refused: `n` above 1, image and audio content, and the Responses API (`/responses` answers 501).

**A model that refuses the content** is answered 400 `model_blocked` (not 502), journalled with the tokens and cost of
a refused reply, which the provider bills. Setting the content aside is the agent's choice; sending it again changes
nothing. `error.blocked` says what the model's endpoint gave:

```json
{"error": {"code": "model_blocked", "message": "…", "completion": "acmp-…",
  "blocked": {"stage": "reply", "finish_reason": "content_filter", "model": "google/gemini-2.5-pro",
              "diagnosis": {"source": "vertex_native", "reproduced": true, "stage": "reply", "finish_reasons": ["SAFETY"],
                            "safety_ratings": [{"category": "HARM_CATEGORY_HARASSMENT", "probability": "HIGH",
                                                "severity": "HARM_SEVERITY_MEDIUM", "blocked": true}],
                            "tokens_in": 26, "tokens_out": 296, "cost_usd": 0.002992}}}}
```

- `stage` is `prompt` or `reply`; `finish_reason` (a reply) or `block_reason`, `block_reason_message` and
  `safety_ratings` (a prompt) as the endpoint gave them. Vertex AI's OpenAI-compatible endpoint gives a Gemini reply it
  blocked as `finish_reason: "content_filter"` and a blocked prompt as no choice at all: that is answered `stage:
  "prompt"`, `block_reason: null`, `inferred: true`.
- `diagnosis` is there only when the agent's policy has `diagnose_blocks` on and the model is a Google model on Vertex
  AI: the gateway asked Gemini's native API (`generateContent`) the same request once more and read its answer.
  `reproduced` false means Gemini answered that time (it is not deterministic) and `finish_reasons` says how it ended.
  `block_reason`, `block_reason_message`, `finish_reasons`, `finish_message` and `safety_ratings` (only those that
  blocked or rated MEDIUM or above) are Gemini's, never the content. When Gemini reproduced the block, `blocked.stage`
  is its stage and `inferred` is gone. `tokens_in`, `tokens_out` (thinking included) and `cost_usd` (null: no price set)
  are the second call's; they are also counted in the call's own cost.
- A diagnosis that could not be made is `{"source": "vertex_native", "error": "<sentence>"}`; the refusal is the same.

**The residual risk.** A tool the agent declares to the model and runs itself is outside the broker: the platform
screens and records its arguments and its result, but cannot refuse it, gate it or hold it for a person. A tool
granted through the broker (`/api/a2a/mcp/{agent}`, below) stays under the agent's grants, its gates and the outbound
rule. Call sensitive tools (anything that writes, sends data outside or acts on a system) through the broker.

## Tool calls

`POST /api/a2a/mcp/{agent}`: MCP over Streamable HTTP, revision 2026-07-28. Each request is its own POST carrying
`MCP-Protocol-Version: 2026-07-28`, `Mcp-Method: <method>`, for `tools/call` also `Mcp-Name: <tool>`, and
`params._meta` with `io.modelcontextprotocol/protocolVersion` and `io.modelcontextprotocol/clientCapabilities`. Methods:
`server/discover`, `ping`, `tools/list`, `tools/call` (and `initialize`, answered for clients of revision 2025-11-25).
A `tools/call` names the run in `X-Agentfactory-Run`.

The result of `tools/call` is MCP's `CallToolResult`. Besides an ordinary result (`isError: false`, `_meta` with
`agentfactory/untrusted` and `agentfactory/entry`), `structuredContent.outcome` says what happened:

- `"held"`: the call waits for a person at gate `structuredContent.gate`. Poll control until its answer; when it is
  approved, send the same call again with exactly the same arguments, which the approval lets through once.
- `"refused"`: the policy refused it; `control` names the rule and `entry` the run's record.
- `"error"`: the call was made and failed.

## Agents inside one agent

An attached agent is one identity (one key, one policy) and may hold several agents of its own, for example a SAST
pipeline's triage, fix and report agents. It names the one making each call in a header:

```
X-Agentfactory-Subagent: triage
```

- On a model call (`POST /api/a2a/gateway/v1/chat/completions`) and a broker `tools/call`. Without the header a call is
  unlabelled.
- The name is 1 to 63 characters, lowercase letters, digits and hyphens, starting with a letter or a digit
  (`^[a-z0-9][a-z0-9-]{0,62}$`). Any other value is refused with 400 naming the rule, before anything is recorded
  (the gateway: code `invalid_subagent`; the broker: JSON-RPC error -32600).
- The platform records the name on everything the call writes: the run's `model.call`, `tool.call`, `tool.result`,
  `denied`, `error`, `gate.open` and `taint` entries carry `data.subagent`, and so does the gateway's own row of the
  call. A finding counts for the name its `finding.record` call carried.
- The platform checks the name's form, not its meaning, and shows it as reported by the agent. The agents inside share
  the run, its policy, grants and budgets: stopping the run stops all of them, and there is no stop per name.
- `GET /api/subagents?workload=<id>` (a person signed in to the console, permission `view`) lists the names with their
  calls, models, tokens, cost, tools, refusals and findings; the unlabelled calls are one row with `name: null`.

A client that sends its own requests through an OpenAI or LangChain client sets the header next to the run's, one
client per agent inside:

```python
ChatOpenAI(model="auto", base_url=".../api/a2a/gateway/v1", api_key=key, use_responses_api=False,
           default_headers={"X-Agentfactory-Run": run_id, "X-Agentfactory-Subagent": "triage"})
```

## Reporting findings

A finding is a `tools/call` of the built-in tool `finding.record` through the broker, naming the run in
`X-Agentfactory-Run`. The agent's policy must grant `finding.record` (at attachment, or through a reviewed policy
change once approved; a second person approves either). `tools/list` then lists it with its `inputSchema`; it is
`write` risk, not a sink, and takes any data class, and a gate at `write` or below holds each call.

```json
{"jsonrpc": "2.0", "id": 7, "method": "tools/call", "params": {"name": "finding.record", "arguments": {
  "severity": "high", "title": "SQL injection in the orders search", "summary": "The search term reaches the query unescaped.",
  "detail": {"file": "app/orders.py", "line_start": 42, "cwe": "CWE-89"}, "recommendation": "Bind the term as a query parameter.",
  "confidence": 0.9, "evidence": [{"entry": "<run id>#2", "label": "the scan step", "kind": "tool"}]}}}
```

`severity` (`critical`, `high`, `medium`, `low` or `info`), `title` and `summary` are required; `detail` (an object),
`recommendation`, `confidence` (0 to 1) and `evidence` (at most 50 entries of the same run, each `<run id>#<n>`, with
an optional `label` and `kind`: `tool`, `model`, `retrieval`, `gate` or `deliverable`) are optional. The result's
`structuredContent` is `{"finding": "fnd-…", "severity", "title", "status": "open", "evidence": ["<run>#<n>", …]}`; the
first evidence item is the run's own `tool.call` entry for this call. The finding is filed with the run's id, the
agent's id and the workload the deployment names the agent for (`WORKLOAD_AGENTS`).

Without the grant, the JSON-RPC `result` is a tool error, recorded on the run as `denied`:

```json
{"content": [{"type": "text", "text": "refused: capability: 'my-agent' was not granted 'finding.record' (it holds: nothing)"}], "isError": true,
 "structuredContent": {"outcome": "refused", "control": "capability", "reason": "'my-agent' was not granted 'finding.record' (it holds: nothing)", "entry": "<run id>#3"}}
```

A run that is not the agent's own is a JSON-RPC error with HTTP status 404, and nothing is recorded.
