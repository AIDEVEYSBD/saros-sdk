"""A tiny agent written outside the platform with the Python SDK: one step, one model call, one gated tool call.

    AGENTFACTORY_ENDPOINT=https://agents.example.com AGENTFACTORY_KEY=afatt_… AGENTFACTORY_AGENT=my-agent \\
    python sdk/python/examples/tiny_agent.py

The agent needs `finding.record` granted. With its gate at write, the tool call waits for a person on the Approvals
page; the agent waits with it, and records the finding once it is approved. It prints the run's id last.
"""
from __future__ import annotations

import os
import sys
from pathlib import Path

# The SDK beside this example, ahead of anything installed.
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from agentfactory_sdk import AgentFactory  # noqa: E402

CASE = "Port 22 is open to the internet on the host build-07, and password log-in is enabled."


def main() -> int:
    af = AgentFactory(endpoint=os.environ["AGENTFACTORY_ENDPOINT"], api_key=os.environ["AGENTFACTORY_KEY"], agent=os.environ["AGENTFACTORY_AGENT"])
    with af.run(input={"case": CASE}) as run:
        run.step("Read the case", detail=CASE, node="triage")
        reply = run.chat([{"role": "system", "content": "You are a security analyst. Answer in one sentence."},
                          {"role": "user", "content": f"What is the risk here? {CASE}"}])
        run.step("Assessed the risk", detail=reply.text, node="triage", data={"answer_chars": len(reply.text)})
        finding = run.call_tool("finding.record", {"severity": "high", "title": "SSH open to the internet with password log-in",
                                                   "summary": reply.text})
        run.result({"assessment": reply.text, "finding": finding})
    print(f"model {reply.model}, cost {reply.cost_usd}", file=sys.stderr)
    print(run.id)
    return 0


if __name__ == "__main__":
    sys.exit(main())
