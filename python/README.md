# Saros SDK for Python

Run an agent you wrote outside Saros under the platform's record, cost accounting, policy and gates. The SDK
uses only the Python standard library (Python 3.9 or later).

```sh
pip install ./sdk/python          # the package is agentfactory-sdk; it imports as agentfactory_sdk
```

## Before the first run

1. A person with the configure permission attaches the agent under Configuration, Third-party agents, with the tools
   it is granted, its gates and its model policy. The answer shows the agent's key (`afatt_…`) once.
2. A second person approves the attachment. Until then every door refuses the key and says why.

## A run

```python
import os

from agentfactory_sdk import AgentFactory, Killed, Refused

af = AgentFactory(endpoint="https://agents.example.com", api_key=os.environ["AGENTFACTORY_KEY"], agent="my-agent")

with af.run(input={"case": "C-42"}) as run:
    run.step("Read the case", detail="three files", node="triage")
    reply = run.chat([{"role": "user", "content": "Summarise the case in one sentence."}])   # model "auto": the agent's policy picks
    finding = run.call_tool("finding.record", {"severity": "low", "title": "…", "summary": reply.text})
    run.result({"summary": reply.text})
```

| Call | What the platform does |
|---|---|
| `af.run(input=…)` | Opens a run of the agent (`POST /api/sdk/runs`), admitted as any start is: refused during a lockdown (423), while the agent is paused (409), past a rate limit (429) or a budget (402). The `with` block finishes it done with `run.result(...)`, failed when the block raises, killed when it was stopped. |
| `run.step(title, …)` | Adds a `note` to the run's record (`kind="error"` for a failure inside the agent), marked as reported by the agent. Sending the same `entry_id` again adds it once. Costs, tokens, approvers and outcomes cannot be reported: the platform records those itself. |
| `run.chat(messages, model="auto")` | A chat completion through the model gateway, screened, priced, limited and budgeted under the agent's policy, recorded as the run's `model.call` with its cost. `model` may be `auto`, a tier (`small`, `medium`, `large`) or a model the policy lets it name. |
| `run.call_tool(name, arguments)` | A tool call through the broker (MCP `tools/call`), decided by the platform's own policy over the agent's grants and gates, made by the platform's tool host, recorded as `tool.call` and its result. A call that waits for a person waits here too; once approved it is sent again with the same arguments, which the approval lets through once. A refusal raises `Refused` (with `control` and `entry`). |
| `run.gate(prompt, approvers=…)` | Holds the run for a person. It waits on the Approvals page like any run's gate, answered under the same rules: never by a person who may not answer it. Returns the answer, `{"approved": …, "note": …, "by": …}` for a decision. |
| `run.check()` | Raises `Killed` when someone stopped the run. A stop also reaches a waiting gate or tool call, and the platform refuses the run's next model or tool call. |
| `run.finish(state, …)` | Ends the run yourself: `done`, `failed` (with `error`) or `killed` (only after a stop). |

`af.tools()` lists the tools the agent was granted, each with its risk; `af.models()` the models it may call; `af.policy()` its own settings, read-only (models with prices, limits and what is left, budgets, spend, screening; `af.policy(run=run.id)` adds one run's spend);
`af.describe()` what the platform says about these doors.

A run whose agent sends nothing for the platform's lease (`ATTACHED_RUN_LEASE_S`, five minutes unless changed) is
closed as abandoned. Waiting on a gate or a held tool call counts as sending.

Once the run has received content an untrusted tool returned, the platform refuses every later call of a tool that
acts or sends data outside in that run, and in the agent's other runs for the taint window: it cannot see what the
agent did with that content. `af.tools()` says which tools those are (`agentfactory/sends_outside`): a tool server's
tool at write or above or marked by its approver, `web.fetch`, and every tool that acts outside. Read tools that send
nothing outside are still called.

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

```python
from langchain_openai import ChatOpenAI

with af.run(input={"ticket": "T-42"}) as run:
    model = ChatOpenAI(model="auto", base_url="https://agents.example.com/api/a2a/gateway/v1", api_key=os.environ["AGENTFACTORY_KEY"],
                       use_responses_api=False, default_headers={"X-Agentfactory-Run": run.id})
    ...  # a LangGraph agent, the OpenAI client or any Chat Completions client, with its own tools
```

A tool the agent declares to the model and runs itself is outside the broker: the platform screens and records its
arguments and results, but cannot refuse or gate it. Tools granted through the broker stay under grants, gates and the
outbound rule; call sensitive tools there (`run.call_tool`).

## Agents inside one agent

An agent that holds several agents of its own (a SAST pipeline's triage, fix and report agents) names the one making
each call; the platform records the name on every entry the call writes and lists the names under the workload
(Workloads, "Agents inside"). Names are 1 to 63 of `a-z`, `0-9` and `-`, starting with a letter or digit; any other
value is refused with 400. They share the run: stopping the run stops all of them.

```python
with af.run(input={"repo": "orders"}) as run:
    reply = run.chat([{"role": "user", "content": "Which findings are real?"}], subagent="triage")
    run.call_tool("finding.record", {"severity": "high", "title": "…", "summary": reply.text}, subagent="triage")
    run.chat([{"role": "user", "content": "Write the fix."}], subagent="fixer")
```

With an OpenAI or LangChain client, send the header next to the run's, one client per agent inside:

```python
triage = ChatOpenAI(model="auto", base_url="https://agents.example.com/api/a2a/gateway/v1", api_key=os.environ["AGENTFACTORY_KEY"],
                    use_responses_api=False, default_headers={"X-Agentfactory-Run": run.id, "X-Agentfactory-Subagent": "triage"})
```

## Reporting findings

A finding goes on the platform's record through the built-in tool `finding.record`, called through the broker.

**The grant.** The agent's policy names `finding.record` in its grants, as it names any tool: when the agent is
attached, or, once it is approved, through a reviewed policy change. A second person approves either. It is a `write`
tool that writes inside the platform, so it is not a sink and takes any data class; a gate at `write` or below holds
each call for a person.

**The call**, which `call_tool` makes naming the run:

```python
reply = run.chat([{"role": "user", "content": "Is the search term escaped before the query?"}])
finding = run.call_tool("finding.record", {
    "severity": "high",                                    # critical, high, medium, low or info
    "title": "SQL injection in the orders search",          # one line
    "summary": "The search term reaches the query unescaped.",
    "detail": {"file": "app/orders.py", "line_start": 42, "cwe": "CWE-89"},   # optional: the structured part
    "recommendation": "Bind the term as a query parameter.",                  # optional
    "confidence": 0.9,                                                        # optional, 0 to 1
    "evidence": [{"entry": reply.entry, "label": "the model's reading", "kind": "model"}],  # optional
})
# {"finding": "fnd-…", "severity": "high", "title": "…", "status": "open", "evidence": ["<run>#<n>", …]}
```

The finding is filed with the run's id, the agent's id and the workload the deployment names the agent for
(`WORKLOAD_AGENTS`), so it is listed under that workload on Results and Findings, where a person triages it. Its
first evidence item is always the run's own record of this call. `evidence` adds earlier entries of the same run, each
`<run id>#<n>`: a model call's (`reply.entry`), or a step's (after `run.step` sends one entry and the answer's `accepted`
is 1, its `total` is the entry's number). An entry of another run is refused.

**A refused call** raises `Refused`:

```python
try:
    run.call_tool("finding.record", {"severity": "low", "title": "…", "summary": "…"})
except Refused as e:
    print(e.control)   # capability
    print(e)           # refused: capability: 'my-agent' was not granted 'finding.record' (it holds: nothing)
```

A call that names a run of another agent is refused before anything is recorded (`AgentFactoryError`, status 404).

## The example

`examples/tiny_agent.py` is one step, one model call and one gated tool call. The platform's check script runs it
against a copy of the service (`dev/smoke/attached.py`).
