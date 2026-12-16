# Saros SDK for TypeScript

Run an agent you wrote outside Saros under the platform's record, cost accounting, policy and gates. The SDK
needs nothing but `fetch`; the package ships its TypeScript source, which Node 23.6 or later runs as it is.

```sh
npm install ./sdk/typescript      # the package is @agentfactory/sdk
```

## Before the first run

1. A person with the configure permission attaches the agent under Configuration, Third-party agents, with the tools
   it is granted, its gates and its model policy. The answer shows the agent's key (`afatt_…`) once.
2. A second person approves the attachment. Until then every door refuses the key and says why.

## A run

```ts
import { AgentFactory, Killed, Refused } from "@agentfactory/sdk";

const af = new AgentFactory({ endpoint: "https://agents.example.com", apiKey: process.env.AGENTFACTORY_KEY ?? "", agent: "my-agent" });

await af.run({ case: "C-42" }, async (run) => {
  await run.step("Read the case", { detail: "three files", node: "triage" });
  const reply = await run.chat([{ role: "user", content: "Summarise the case in one sentence." }]); // model "auto": the agent's policy picks
  await run.callTool("finding.record", { severity: "low", title: "…", summary: reply.text });
  run.result({ summary: reply.text });
});
```

| Call | What the platform does |
|---|---|
| `af.run(input, work)` | Opens a run of the agent (`POST /api/sdk/runs`), admitted as any start is: refused during a lockdown (423), while the agent is paused (409), past a rate limit (429) or a budget (402). Finishes it done with `run.result(...)` when `work` resolves, killed when it was stopped, failed when `work` throws (the error is rethrown). |
| `run.step(title, {…})` | Adds a `note` to the run's record (`kind: "error"` for a failure inside the agent), marked as reported by the agent. Sending the same `entryId` again adds it once. Costs, tokens, approvers and outcomes cannot be reported: the platform records those itself. |
| `run.chat(messages, model = "auto")` | A chat completion through the model gateway, screened, priced, limited and budgeted under the agent's policy, recorded as the run's `model.call` with its cost. |
| `run.callTool(name, args)` | A tool call through the broker (MCP `tools/call`), decided by the platform's own policy over the agent's grants and gates, made by the platform's tool host, recorded as `tool.call` and its result. A call that waits for a person waits here too; once approved it is sent again with the same arguments, which the approval lets through once. A refusal rejects with `Refused` (with `control` and `entry`). |
| `run.gate(prompt, {approvers})` | Holds the run for a person, on the Approvals page like any run's gate. Resolves the answer, `{approved, note, by, at}` for a decision. |
| `run.check()` | Rejects with `Killed` when someone stopped the run. |
| `run.finish(state, result?, error?)` | Ends the run yourself: `done`, `failed` or `killed` (only after a stop). |

`af.tools()` lists the tools the agent was granted, each with its risk; `af.describe()` what the platform says about
these doors.

A run whose agent sends nothing for the platform's lease (`ATTACHED_RUN_LEASE_S`, five minutes unless changed) is
closed as abandoned. Waiting on a gate or a held tool call counts as sending. Once the run has received content an
untrusted tool returned, the platform refuses every later call of a tool that acts or sends data outside in that run,
and in the agent's other runs for the taint window. Each tool's `_meta` in the tool list says which those are
(`agentfactory/sends_outside`): a tool server's tool at write or above or marked by its approver, `web.fetch`, and
every tool that acts outside. Read tools that send nothing outside are still called.

## Frameworks: tool calling and streaming through the gateway

A client that drives its loop through Chat Completions can use the gateway directly: point its OpenAI-compatible base
URL at `/api/a2a/gateway/v1`, give it the agent's key, and send `X-Agentfactory-Run` with the run's id so each call
lands in the run. Run against this service: the `openai` Python client, and a LangGraph ReAct agent with `ChatOpenAI`
(without streaming). Other frameworks (the OpenAI Agents SDK, CrewAI, AutoGen) have not been run; a request field the
gateway does not list is refused with 400. `tools` (type function), `tool_choice`, `parallel_tool_calls`, assistant
`tool_calls` and `tool` messages are passed through; each tool call the model proposes and each tool result is screened
and recorded in the run, and a tool result marks the run untrusted as a broker result does. `stream: true` is answered
as OpenAI's chunks, but the stream arrives whole, after screening, not token by token. `sdk/WIRE.md` (Model calls) has
the details.

- `reasoning_effort` is accepted and passed on as sent; a value the model's endpoint refuses comes back as its 400.
- Claude models are named `anthropic/claude-…` (for example `anthropic/claude-opus-5-5`); everything else is unchanged.
- Each tool result is screened once: sent again (same `tool_call_id`, same content), its verdict is reused.
- A blocked tool result refuses every call that carries it: replace or remove that message's content before calling again.

This snippet has not been run (the TypeScript `openai` client has not been run against the gateway):

```ts
import OpenAI from "openai";

await af.run({ ticket: "T-42" }, async (run) => {
  const client = new OpenAI({ baseURL: "https://agents.example.com/api/a2a/gateway/v1", apiKey: process.env.AGENTFACTORY_KEY ?? "",
                              defaultHeaders: { "X-Agentfactory-Run": run.id } });
  // client.chat.completions.create({ model: "auto", messages, tools, stream: true }) and the usual tool loop
});
```

A tool the agent declares to the model and runs itself is outside the broker: the platform screens and records its
arguments and results, but cannot refuse or gate it. Tools granted through the broker stay under grants, gates and the
outbound rule; call sensitive tools there (`run.callTool`).

## Agents inside one agent

An agent that holds several agents of its own (a SAST pipeline's triage, fix and report agents) names the one making
each call; the platform records the name on every entry the call writes and lists the names under the workload
(Workloads, "Agents inside"). Names are 1 to 63 of `a-z`, `0-9` and `-`, starting with a letter or digit; any other
value is refused with 400. They share the run: stopping the run stops all of them.

```ts
await af.run({ repo: "orders" }, async (run) => {
  const reply = await run.chat([{ role: "user", content: "Which findings are real?" }], "auto", {}, "triage");
  await run.callTool("finding.record", { severity: "high", title: "…", summary: reply.text }, { subagent: "triage" });
  await run.chat([{ role: "user", content: "Write the fix." }], "auto", {}, "fixer");
});
```

With the OpenAI client, send the header next to the run's, one client per agent inside:

```ts
const triage = new OpenAI({ baseURL: "https://agents.example.com/api/a2a/gateway/v1", apiKey: process.env.AGENTFACTORY_KEY ?? "",
                            defaultHeaders: { "X-Agentfactory-Run": run.id, "X-Agentfactory-Subagent": "triage" } });
```

## Reporting findings

A finding goes on the platform's record through the built-in tool `finding.record`, called through the broker.

**The grant.** The agent's policy names `finding.record` in its grants, as it names any tool: when the agent is
attached, or, once it is approved, through a reviewed policy change. A second person approves either. It is a `write`
tool that writes inside the platform, so it is not a sink and takes any data class; a gate at `write` or below holds
each call for a person.

**The call**, which `callTool` makes naming the run:

```ts
const reply = await run.chat([{ role: "user", content: "Is the search term escaped before the query?" }]);
const finding = await run.callTool("finding.record", {
  severity: "high", // critical, high, medium, low or info
  title: "SQL injection in the orders search", // one line
  summary: "The search term reaches the query unescaped.",
  detail: { file: "app/orders.py", line_start: 42, cwe: "CWE-89" }, // optional: the structured part
  recommendation: "Bind the term as a query parameter.", // optional
  confidence: 0.9, // optional, 0 to 1
  evidence: [{ entry: reply.entry ?? "", label: "the model's reading", kind: "model" }], // optional
});
// { finding: "fnd-…", severity: "high", title: "…", status: "open", evidence: ["<run>#<n>", …] }
```

The finding is filed with the run's id, the agent's id and the workload the deployment names the agent for
(`WORKLOAD_AGENTS`), so it is listed under that workload on Results and Findings, where a person triages it. Its
first evidence item is always the run's own record of this call. `evidence` adds earlier entries of the same run, each
`<run id>#<n>`: a model call's (`reply.entry`), or a step's (after `run.step` sends one entry and the answer's `accepted`
is 1, its `total` is the entry's number). An entry of another run is refused.

**A refused call** rejects with `Refused`:

```ts
try {
  await run.callTool("finding.record", { severity: "low", title: "…", summary: "…" });
} catch (e) {
  if (e instanceof Refused) console.log(e.control, e.message); // capability, refused: capability: 'my-agent' was not granted 'finding.record' (it holds: nothing)
}
```

A call that names a run of another agent is refused before anything is recorded (`AgentFactoryError`, status 404).

## The example

`examples/tiny-agent.ts` is one step, one model call and one gated tool call. The platform's check script runs it
against a copy of the service (`dev/smoke/attached.py`).
