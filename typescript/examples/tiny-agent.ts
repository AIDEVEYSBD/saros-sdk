/**
 * A tiny agent written outside the platform with the TypeScript SDK: one step, one model call, one gated tool call.
 *
 *   AGENTFACTORY_ENDPOINT=https://agents.example.com AGENTFACTORY_KEY=afatt_… AGENTFACTORY_AGENT=my-agent \
 *   node sdk/typescript/examples/tiny-agent.ts
 *
 * Node 23.6 or later runs a .ts file as it is (its types are stripped). The agent needs `finding.record` granted. With
 * its gate at write, the tool call waits for a person on the Approvals page; the agent waits with it, and records the
 * finding once it is approved. It prints the run's id last.
 */
import { AgentFactory } from "../src/index.ts";

const CASE = "An S3-style bucket named finance-exports allows public listing, and it holds monthly payroll files.";

const env = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

const af = new AgentFactory({ endpoint: env("AGENTFACTORY_ENDPOINT"), apiKey: env("AGENTFACTORY_KEY"), agent: env("AGENTFACTORY_AGENT") });

const { run, value } = await af.run({ case: CASE }, async (run) => {
  await run.step("Read the case", { detail: CASE, node: "triage" });
  const reply = await run.chat([
    { role: "system", content: "You are a security analyst. Answer in one sentence." },
    { role: "user", content: `What is the risk here? ${CASE}` },
  ]);
  await run.step("Assessed the risk", { detail: reply.text, node: "triage", data: { answer_chars: reply.text.length } });
  const finding = await run.callTool("finding.record", { severity: "high", title: "Payroll files in a publicly listable bucket", summary: reply.text });
  run.result({ assessment: reply.text, finding });
  return reply;
});

console.error(`model ${value.model}, cost ${value.costUsd}`);
console.log(run.id);
