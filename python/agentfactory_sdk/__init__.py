"""The Saros SDK for Python: an agent written outside the platform runs under its record, cost accounting, policy and gates.

    import os

    from agentfactory_sdk import AgentFactory

    af = AgentFactory(endpoint="https://agents.example.com", api_key=os.environ["AGENTFACTORY_KEY"], agent="my-agent")
    with af.run(input={"case": "C-42"}) as run:
        run.step("Read the case")
        reply = run.chat([{"role": "user", "content": "Summarise the case in one sentence."}])
        finding = run.call_tool("finding.record", {"severity": "low", "title": "…", "summary": reply.text})
        run.result({"summary": reply.text})

Every call goes to the platform, which keeps the record and decides:

  af.run / af.open_run   open a run of the agent       POST /api/sdk/runs
  run.step               a step it took (a note)       POST /api/sdk/runs/{id}/entries
  run.chat               a model call                  POST /api/a2a/gateway/v1/chat/completions, naming the run
  run.call_tool          a tool call                   POST /api/a2a/mcp/{agent} (MCP tools/call), naming the run
  run.gate               wait for a person's decision  POST /api/sdk/runs/{id}/gate, then the control poll
  run.finish             done, failed or killed        POST /api/sdk/runs/{id}/finish

The SDK holds no policy of its own. A tool call the platform holds for a person waits here until it is answered
(`call_tool(..., wait=True)`, the default), then is sent again once with the same arguments, which an approval lets
through. A stop asked for in the console raises `Killed` at the next call that reads the control poll (a gate, a held
tool call, or `run.check()`), and the platform refuses the run's next model or tool call meanwhile.

An agent that holds several agents of its own names the one making a call with `subagent=` on `chat` and
`call_tool` (the X-Agentfactory-Subagent header): the platform records it on every entry the call writes and lists
each agent under its workload. They share the run, so stopping the run stops them all.

It uses only the Python standard library.
"""
from __future__ import annotations

import json
import secrets
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Dict, List, Optional

__all__ = ["AgentFactory", "Run", "Reply", "AgentFactoryError", "Refused", "Killed"]
__version__ = "0.3.0"

MCP_VERSION = "2026-07-28"
RUN_HEADER = "X-Agentfactory-Run"
# Names the agent inside this one that makes a model or tool call: 1 to 63 of a-z, 0-9 and -, starting with a letter or digit.
SUBAGENT_HEADER = "X-Agentfactory-Subagent"


class AgentFactoryError(Exception):
    """The platform refused a request, or could not be reached. `status` is the HTTP status (0 when nothing answered); `body` what it said."""

    def __init__(self, message: str, status: int = 0, body: Optional[Dict[str, Any]] = None):
        super().__init__(message)
        self.status = status
        self.body = body or {}


class Refused(AgentFactoryError):
    """The platform refused a tool call or a gate's question: `control` names the rule, `entry` the run's record of it."""

    def __init__(self, message: str, control: str = "", entry: str = "", body: Optional[Dict[str, Any]] = None):
        super().__init__(message, 200, body)
        self.control = control
        self.entry = entry


class Killed(AgentFactoryError):
    """Someone stopped the run in the console. Finish it as killed (`with af.run(...)` does)."""

    def __init__(self, reason: str, by: str):
        super().__init__(f"the run was stopped by {by or 'an operator'}: {reason or 'no reason given'}")
        self.reason = reason
        self.by = by


class Reply:
    """A model's answer through the gateway: its text, the model that answered, tokens, and the cost the platform recorded."""

    def __init__(self, body: Dict[str, Any]):
        self.body = body
        choice = (body.get("choices") or [{}])[0]
        self.text: str = (choice.get("message") or {}).get("content") or ""
        self.model: str = body.get("model") or ""
        self.usage: Dict[str, Any] = body.get("usage") or {}
        self.cost_usd: Optional[float] = body.get("cost_usd")
        self.entry: Optional[str] = body.get("run_entry")
        # Where the call's time went, in milliseconds: total_ms, model_ms (every try and the pauses between), model_tries,
        # model_last_try_ms, screen_ms. Empty on a platform that does not send it.
        self.timing: Dict[str, Any] = body.get("timing") or {}


class AgentFactory:
    """A client for one attached agent: its platform address, its key, and its id."""

    def __init__(self, endpoint: str, api_key: str, agent: str, timeout: float = 120.0):
        if not endpoint or not api_key or not agent:
            raise ValueError("endpoint, api_key and agent are all needed")
        self.endpoint = endpoint.rstrip("/")
        self.api_key = api_key
        self.agent = agent
        self.timeout = timeout

    # ── the wire ──

    def request(self, method: str, path: str, body: Optional[Dict[str, Any]] = None, headers: Optional[Dict[str, str]] = None,
                timeout: Optional[float] = None) -> Dict[str, Any]:
        """One request to the platform. Answers the JSON body; raises `AgentFactoryError` with the platform's own sentence otherwise."""
        data = None if body is None else json.dumps(body).encode("utf-8")
        sent = {"authorization": f"Bearer {self.api_key}", "accept": "application/json", **(headers or {})}
        if data is not None:
            sent["content-type"] = "application/json"
        req = urllib.request.Request(self.endpoint + path, data=data, method=method, headers=sent)
        try:
            with urllib.request.urlopen(req, timeout=timeout or self.timeout) as answered:
                raw = answered.read()
        except urllib.error.HTTPError as e:
            said = _json(e.read())
            raise AgentFactoryError(_sentence(said) or f"{method} {path} answered {e.code}", e.code, said) from None
        except urllib.error.URLError as e:
            raise AgentFactoryError(f"{method} {path} could not reach the platform: {e.reason}") from None
        if not raw.strip():
            return {}  # an answer with no body (204 No Content)
        try:
            said = json.loads(raw.decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            said = None
        if not isinstance(said, dict):
            # A success whose body is not a JSON object did not come from the platform's API (a sign-in page, a proxy's own page).
            raise AgentFactoryError(f"{method} {path} answered {answered.status} with a body that is not a JSON object, so it is not the platform's "
                                    f"answer: {raw[:200].decode('utf-8', 'replace')!r}", answered.status)
        return said

    # ── runs ──

    def open_run(self, input: Optional[Dict[str, Any]] = None, trace_id: str = "", parent_run: str = "",
                 user: Optional[Dict[str, str]] = None) -> "Run":
        """Open a live run of this agent. Refused as any start is: a lockdown (423), the agent paused (409), a rate limit (429), a budget (402).

        `user` names the person this run is for, `{"email": ..., "name": ...}` (name optional): the person signed in to
        your own screens who started the work. The platform shows the run and counts its cost for that person. It is
        your statement of who they are; the run stays this agent's.
        """
        run: Dict[str, Any] = {"input": input or {}}
        if user:
            run["user"] = user
        if trace_id:
            run["trace_id"] = trace_id
        if parent_run:
            run["parent_run"] = parent_run
        opened = self.request("POST", "/api/sdk/runs", {"agent": self.agent, "run": run})
        return Run(self, opened["run_id"], opened.get("run_url", ""))

    def run(self, input: Optional[Dict[str, Any]] = None, trace_id: str = "", parent_run: str = "",
            user: Optional[Dict[str, str]] = None) -> "Run":
        """A run to use with `with`: finished done (with `run.result(...)`) when the block ends, failed when it raises, killed when stopped."""
        return self.open_run(input, trace_id, parent_run, user)

    def describe(self) -> Dict[str, Any]:
        """What the platform's SDK doors are, as it describes them (GET /api/sdk)."""
        return self.request("GET", "/api/sdk")

    def models(self) -> List[Dict[str, Any]]:
        """The models this agent may call now."""
        return self.request("GET", "/api/a2a/gateway/v1/models").get("data", [])

    def policy(self, run: str = "") -> Dict[str, Any]:
        """This agent's own settings, read-only: the models it may call with their prices, its limits and what is left of them now, the
        budgets that apply, what it has spent as the platform counts it, and how its calls are screened. `run` adds one of its own runs
        with what that run has spent. A platform without it answers 501 (`AgentFactoryError.status`)."""
        return self.request("GET", "/api/a2a/gateway/v1/policy" + (f"?run={urllib.parse.quote(run, safe='')}" if run else ""))

    def tools(self) -> List[Dict[str, Any]]:
        """The tools this agent was granted, each with its risk (MCP tools/list through the broker)."""
        return self._mcp("tools/list", {}).get("tools", [])

    def chat(self, messages: List[Dict[str, str]], model: str = "auto", run: str = "", subagent: str = "", **options: Any) -> Reply:
        """A chat completion through the gateway, journalled into `run` when one is named, labelled with `subagent` when one is named."""
        body = {"model": model, "messages": messages, **options}
        headers = {**({RUN_HEADER: run} if run else {}), **({SUBAGENT_HEADER: subagent} if subagent else {})}
        return Reply(self.request("POST", "/api/a2a/gateway/v1/chat/completions", body, headers=headers or None))

    def _mcp(self, method: str, params: Dict[str, Any], run: str = "", name: str = "", subagent: str = "") -> Dict[str, Any]:
        params = {**params, "_meta": {"io.modelcontextprotocol/protocolVersion": MCP_VERSION, "io.modelcontextprotocol/clientCapabilities": {}}}
        headers = {"mcp-protocol-version": MCP_VERSION, "mcp-method": method, "accept": "application/json, text/event-stream"}
        if name:
            headers["mcp-name"] = name
        if run:
            headers[RUN_HEADER] = run
        if subagent:
            headers[SUBAGENT_HEADER] = subagent
        said = self.request("POST", f"/api/a2a/mcp/{self.agent}", {"jsonrpc": "2.0", "id": secrets.randbelow(2**31), "method": method, "params": params},
                            headers=headers)
        if "error" in said:
            raise AgentFactoryError(str(said["error"].get("message")), 200, said)
        return said.get("result") or {}


class Run:
    """One run of the agent, open on the platform."""

    def __init__(self, client: AgentFactory, run_id: str, url: str = ""):
        self.client = client
        self.id = run_id
        self.url = url
        self.steer: Optional[Dict[str, Any]] = None
        self._result: Dict[str, Any] = {}
        self._finished = False

    def __repr__(self) -> str:
        return f"Run({self.id!r})"

    # ── the record ──

    def step(self, title: str, detail: str = "", data: Optional[Dict[str, Any]] = None, node: str = "", kind: str = "note",
             entry_id: str = "") -> Dict[str, Any]:
        """Report a step the agent took (kind "note") or a failure inside it ("error"). Sending the same `entry_id` again adds it once."""
        entry = {"id": entry_id or secrets.token_hex(8), "kind": kind, "title": title, "detail": detail, "data": data or {}, "node": node}
        return self.client.request("POST", f"/api/sdk/runs/{self.id}/entries", {"entries": [entry]})

    def result(self, value: Dict[str, Any]) -> None:
        """The result the run finishes with when its `with` block ends."""
        self._result = dict(value)

    # ── model and tools ──

    def chat(self, messages: List[Dict[str, str]], model: str = "auto", subagent: str = "", **options: Any) -> Reply:
        """A model call through the gateway, recorded in this run with its tokens and cost (and `subagent`, the agent inside making it)."""
        return self.client.chat(messages, model=model, run=self.id, subagent=subagent, **options)

    def call_tool(self, name: str, arguments: Dict[str, Any], wait: bool = True, timeout: Optional[float] = None, subagent: str = "") -> Any:
        """Call a granted tool through the broker, labelled with `subagent` when one is named. Answers what it returned (an object, or its text).

        A call the platform holds for a person waits for the answer when `wait` is true (the default) and is then sent again,
        once, with the same arguments; a refusal of the call raises `Refused`, a stop raises `Killed`.
        """
        result = self.client._mcp("tools/call", {"name": name, "arguments": arguments}, run=self.id, name=name, subagent=subagent)
        said = result.get("structuredContent") or {}
        if result.get("isError") and said.get("outcome") == "held":
            if not wait:
                raise Refused(said.get("reason", "held for a person"), "held", said.get("entry", ""), result)
            answer = self.wait_for_answer(said["gate"], timeout)
            if answer.get("approved") is not True:
                raise Refused(f"{name} was refused by {answer.get('by') or 'a person'}: {answer.get('note') or 'no note'}", "refused by a person",
                              said.get("entry", ""), answer)
            result = self.client._mcp("tools/call", {"name": name, "arguments": arguments}, run=self.id, name=name, subagent=subagent)
            said = result.get("structuredContent") or {}
        if result.get("isError"):
            text = ((result.get("content") or [{}])[0]).get("text", "")
            raise Refused(text, said.get("control", said.get("outcome", "")), said.get("entry", ""), result)
        if "structuredContent" in result:
            return result["structuredContent"]
        return ((result.get("content") or [{}])[0]).get("text", "")

    # ── people ──

    def gate(self, prompt: str, approvers: Optional[List[str]] = None, shape: str = "decision", fields: Optional[List[Dict[str, Any]]] = None,
             timeout_s: float = 86400, on_timeout: str = "abort", node: str = "gate", timeout: Optional[float] = None) -> Dict[str, Any]:
        """Hold the run for a person and wait for the answer. Answers it ({"approved": ..., "note": ...} for a decision)."""
        body: Dict[str, Any] = {"prompt": prompt, "shape": shape, "timeout_s": timeout_s, "on_timeout": on_timeout, "node": node}
        if approvers:
            body["approvers"] = approvers
        if fields:
            body["fields"] = fields
        opened = self.client.request("POST", f"/api/sdk/runs/{self.id}/gate", body)
        return self.wait_for_answer(opened["gate"], timeout)

    def control(self, wait: float = 20) -> Dict[str, Any]:
        """One long poll: {kill, answer, steer}, each null when there is nothing. A steer is kept on `self.steer`."""
        said = self.client.request("GET", f"/api/sdk/runs/{self.id}/control?wait={wait:g}", timeout=wait + 30)
        if said.get("steer"):
            self.steer = said["steer"]
        return said

    def check(self) -> None:
        """Raise `Killed` when someone has stopped the run; keep any steer. Does not wait."""
        said = self.control(wait=0)
        if said.get("kill"):
            raise Killed(said["kill"].get("reason", ""), said["kill"].get("by", ""))

    def wait_for_answer(self, gate: str, timeout: Optional[float] = None) -> Dict[str, Any]:
        """Wait on the control poll until the gate is answered (answers the answer, with `by`) or the run is stopped (raises `Killed`)."""
        until = None if timeout is None else time.monotonic() + timeout
        while until is None or time.monotonic() < until:
            said = self.control(wait=20 if until is None else max(0.0, min(20.0, until - time.monotonic())))
            if said.get("kill"):
                raise Killed(said["kill"].get("reason", ""), said["kill"].get("by", ""))
            answer = said.get("answer")
            if answer and answer.get("gate") == gate:
                return {**answer.get("answer", {}), "by": answer.get("by", ""), "at": answer.get("at", "")}
        raise AgentFactoryError(f"gate {gate} was not answered within {timeout:g} s")

    # ── the end ──

    def finish(self, state: str = "done", result: Optional[Dict[str, Any]] = None, error: str = "") -> Dict[str, Any]:
        """End the run: done (with its result), failed (with why), or killed (only when someone stopped it)."""
        body: Dict[str, Any] = {"state": state}
        if result is not None:
            body["result"] = result
        if error:
            body["error"] = error[:8000]
        said = self.client.request("POST", f"/api/sdk/runs/{self.id}/finish", body)
        self._finished = True
        return said

    def __enter__(self) -> "Run":
        return self

    def __exit__(self, kind: Any, error: Any, trace: Any) -> bool:
        if self._finished:
            return False
        if error is None:
            self.finish("done", self._result)
            return False
        try:
            if isinstance(error, Killed):
                self.finish("killed")
            else:
                self.finish("failed", error=f"{type(error).__name__}: {error}")
        except AgentFactoryError as ended:
            # A stop that reached the run while it waited for a person closed it on the platform already; the first error stands.
            if ended.status != 409:
                raise
        return False


def _json(raw: bytes) -> Dict[str, Any]:
    """The JSON object in a body; {} when there is none (an error answer is then named by its status alone)."""
    try:
        said = json.loads(raw.decode("utf-8") or "{}")
    except (ValueError, UnicodeDecodeError):
        return {}
    return said if isinstance(said, dict) else {}


def _sentence(said: Dict[str, Any]) -> str:
    """The platform's own sentence from a refusal: `{"error": "..."}`, OpenAI's `{"error": {"message": ...}}`, or a JSON-RPC error."""
    e = said.get("error")
    if isinstance(e, str):
        return e
    if isinstance(e, dict):
        return str(e.get("message") or "")
    return ""
