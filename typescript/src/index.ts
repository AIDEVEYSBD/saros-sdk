/**
 * The Saros SDK for TypeScript: an agent written outside the platform runs under its record, cost accounting,
 * policy and gates.
 *
 *   import { AgentFactory } from "@agentfactory/sdk";
 *
 *   const af = new AgentFactory({ endpoint: "https://agents.example.com", apiKey: process.env.AGENTFACTORY_KEY ?? "", agent: "my-agent" });
 *   await af.run({ case: "C-42" }, async (run) => {
 *     await run.step("Read the case");
 *     const reply = await run.chat([{ role: "user", content: "Summarise the case in one sentence." }]);
 *     await run.callTool("finding.record", { severity: "low", title: "…", summary: reply.text });
 *     run.result({ summary: reply.text });
 *   });
 *
 * Every call goes to the platform, which keeps the record and decides:
 *
 *   af.run / af.openRun   open a run of the agent       POST /api/sdk/runs
 *   run.step              a step it took (a note)       POST /api/sdk/runs/{id}/entries
 *   run.chat              a model call                  POST /api/a2a/gateway/v1/chat/completions, naming the run
 *   run.callTool          a tool call                   POST /api/a2a/mcp/{agent} (MCP tools/call), naming the run
 *   run.gate              wait for a person's decision  POST /api/sdk/runs/{id}/gate, then the control poll
 *   run.finish            done, failed or killed        POST /api/sdk/runs/{id}/finish
 *
 * The SDK holds no policy of its own. A tool call the platform holds for a person waits here until it is answered,
 * then is sent again once with the same arguments, which an approval lets through. A stop asked for in the console
 * throws `Killed` at the next call that reads the control poll (a gate, a held tool call, or `run.check()`), and the
 * platform refuses the run's next model or tool call meanwhile.
 *
 * An agent that holds several agents of its own names the one making a call with `subagent` on `chat` and `callTool`
 * (the X-Agentfactory-Subagent header): the platform records it on every entry the call writes and lists each agent
 * under its workload. They share the run, so stopping the run stops them all.
 *
 * It needs nothing but the `fetch` of Node 23.6 or later, which runs this TypeScript as it is (package.json `engines`).
 */

export const MCP_VERSION = "2026-07-28";
export const RUN_HEADER = "X-Agentfactory-Run";
/** Names the agent inside this one that makes a model or tool call: 1 to 63 of a-z, 0-9 and -, starting with a letter or digit. */
export const SUBAGENT_HEADER = "X-Agentfactory-Subagent";

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };
export type Message = { role: "system" | "developer" | "user" | "assistant"; content: string };

/** The platform refused a request, or could not be reached. `status` is the HTTP status (0 when nothing answered). */
export class AgentFactoryError extends Error {
  status: number;
  body: JsonObject;
  constructor(message: string, status = 0, body: JsonObject = {}) {
    super(message);
    this.name = "AgentFactoryError";
    this.status = status;
    this.body = body;
  }
}

/** The platform refused a tool call: `control` names the rule, `entry` the run's record of it. */
export class Refused extends AgentFactoryError {
  control: string;
  entry: string;
  constructor(message: string, control = "", entry = "", body: JsonObject = {}) {
    super(message, 200, body);
    this.name = "Refused";
    this.control = control;
    this.entry = entry;
  }
}

/** Someone stopped the run in the console. Finish it as killed (`af.run` does). */
export class Killed extends AgentFactoryError {
  reason: string;
  by: string;
  constructor(reason: string, by: string) {
    super(`the run was stopped by ${by || "an operator"}: ${reason || "no reason given"}`);
    this.name = "Killed";
    this.reason = reason;
    this.by = by;
  }
}

/** A model's answer through the gateway: its text, the model that answered, tokens, and the cost the platform recorded. */
export interface Reply {
  text: string;
  model: string;
  usage: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
  costUsd: number | null;
  entry: string | null;
  /** Where the call's time went, in milliseconds: total_ms, model_ms (every try and the pauses between), model_tries, model_last_try_ms, screen_ms. Empty on a platform that does not send it. */
  timing: Record<string, number>;
  body: JsonObject;
}

export interface Answer {
  approved?: boolean;
  aborted?: boolean;
  note?: string;
  by: string;
  at: string;
  [field: string]: Json | undefined;
}

export interface Options {
  endpoint: string;
  apiKey: string;
  agent: string;
  /** Milliseconds a request may take before it is given up (the control poll adds its own wait). Default 120000. */
  timeoutMs?: number;
}

const obj = (v: unknown): JsonObject => (v && typeof v === "object" && !Array.isArray(v) ? (v as JsonObject) : {});

function sentence(said: JsonObject): string {
  const e = said.error;
  if (typeof e === "string") return e;
  if (e && typeof e === "object" && !Array.isArray(e)) return String((e as JsonObject).message ?? "");
  return "";
}

function randomId(): string {
  const bytes = new Uint8Array(8);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** A client for one attached agent: its platform address, its key, and its id. */
export class AgentFactory {
  readonly endpoint: string;
  readonly apiKey: string;
  readonly agent: string;
  readonly timeoutMs: number;

  constructor(options: Options) {
    if (!options.endpoint || !options.apiKey || !options.agent) throw new Error("endpoint, apiKey and agent are all needed");
    this.endpoint = options.endpoint.replace(/\/+$/, "");
    this.apiKey = options.apiKey;
    this.agent = options.agent;
    this.timeoutMs = options.timeoutMs ?? 120_000;
  }

  /** One request to the platform. Resolves the JSON body; rejects with `AgentFactoryError` carrying the platform's own sentence. */
  async request(method: string, path: string, body?: JsonObject, headers: Record<string, string> = {}, timeoutMs?: number): Promise<JsonObject> {
    const sent: Record<string, string> = { authorization: `Bearer ${this.apiKey}`, accept: "application/json", ...headers };
    if (body !== undefined) sent["content-type"] = "application/json";
    let res: Response;
    try {
      res = await fetch(this.endpoint + path, {
        method,
        headers: sent,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs ?? this.timeoutMs),
      });
    } catch (e) {
      throw new AgentFactoryError(`${method} ${path} could not reach the platform: ${(e as Error).message}`);
    }
    const text = await res.text();
    let parsed: unknown = undefined;
    try {
      parsed = text.trim() ? JSON.parse(text) : undefined;
    } catch {
      parsed = undefined;
    }
    const said: JsonObject = obj(parsed);
    if (!res.ok) throw new AgentFactoryError(sentence(said) || `${method} ${path} answered ${res.status}`, res.status, said);
    if (!text.trim()) return {}; // an answer with no body (204 No Content)
    // A success whose body is not a JSON object did not come from the platform's API (a sign-in page, a proxy's own page).
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new AgentFactoryError(`${method} ${path} answered ${res.status} with a body that is not a JSON object, so it is not the platform's answer: ${JSON.stringify(text.slice(0, 200))}`, res.status, {});
    }
    return said;
  }

  /**
   * Open a live run of this agent. Refused as any start is: a lockdown (423), the agent paused (409), a rate limit (429), a budget (402).
   * `user` names the person this run is for (the person signed in to your own screens who started the work): the platform shows the
   * run and counts its cost for that person. It is your statement of who they are; the run stays this agent's.
   */
  async openRun(input: JsonObject = {}, options: { traceId?: string; parentRun?: string; user?: { email: string; name?: string } } = {}): Promise<Run> {
    const run: JsonObject = { input };
    if (options.user) run.user = options.user;
    if (options.traceId) run.trace_id = options.traceId;
    if (options.parentRun) run.parent_run = options.parentRun;
    const opened = await this.request("POST", "/api/sdk/runs", { agent: this.agent, run });
    return new Run(this, String(opened.run_id), String(opened.run_url ?? ""));
  }

  /** Open a run, do `work`, and finish it: done (with `run.result(...)`), killed when stopped, failed when `work` throws (rethrown). */
  async run<T>(input: JsonObject, work: (run: Run) => Promise<T>): Promise<{ run: Run; value: T }> {
    const run = await this.openRun(input);
    try {
      const value = await work(run);
      if (!run.finished) await run.finish("done", run.resultValue);
      return { run, value };
    } catch (e) {
      if (!run.finished) {
        try {
          if (e instanceof Killed) await run.finish("killed");
          else await run.finish("failed", undefined, `${(e as Error).name}: ${(e as Error).message}`);
        } catch (ended) {
          // A stop that reached the run while it waited for a person closed it on the platform already; the first error stands.
          if (!(ended instanceof AgentFactoryError) || ended.status !== 409) throw ended;
        }
      }
      throw e;
    }
  }

  /** What the platform's SDK doors are, as it describes them (GET /api/sdk). */
  describe(): Promise<JsonObject> {
    return this.request("GET", "/api/sdk");
  }

  /**
   * This agent's own settings, read-only: the models it may call with their prices, its limits and what is left of them now, the budgets
   * that apply, what it has spent as the platform counts it, and how its calls are screened. `run` adds one of its own runs with what
   * that run has spent. A platform without it answers 501.
   */
  policy(run = ""): Promise<JsonObject> {
    return this.request("GET", "/api/a2a/gateway/v1/policy" + (run ? `?run=${encodeURIComponent(run)}` : ""));
  }

  /** The tools this agent was granted, each with its risk (MCP tools/list through the broker). */
  async tools(): Promise<JsonObject[]> {
    const result = await this.mcp("tools/list", {});
    return Array.isArray(result.tools) ? (result.tools as JsonObject[]) : [];
  }

  /** A chat completion through the gateway, journalled into `run` when one is named, labelled with `subagent` when one is named. */
  async chat(messages: Message[], model = "auto", run = "", options: JsonObject = {}, subagent = ""): Promise<Reply> {
    const body = await this.request("POST", "/api/a2a/gateway/v1/chat/completions", { model, messages, ...options } as JsonObject,
      { ...(run ? { [RUN_HEADER]: run } : {}), ...(subagent ? { [SUBAGENT_HEADER]: subagent } : {}) });
    const choice = obj(Array.isArray(body.choices) ? body.choices[0] : {});
    return {
      text: String(obj(choice.message).content ?? ""),
      model: String(body.model ?? ""),
      usage: obj(body.usage) as Reply["usage"],
      costUsd: typeof body.cost_usd === "number" ? body.cost_usd : null,
      entry: typeof body.run_entry === "string" ? body.run_entry : null,
      timing: obj(body.timing) as Record<string, number>,
      body,
    };
  }

  /** One MCP request (revision 2026-07-28) to this agent's broker. */
  async mcp(method: string, params: JsonObject, run = "", name = "", subagent = ""): Promise<JsonObject> {
    const headers: Record<string, string> = { "mcp-protocol-version": MCP_VERSION, "mcp-method": method, accept: "application/json, text/event-stream" };
    if (name) headers["mcp-name"] = name;
    if (run) headers[RUN_HEADER] = run;
    if (subagent) headers[SUBAGENT_HEADER] = subagent;
    const meta = { "io.modelcontextprotocol/protocolVersion": MCP_VERSION, "io.modelcontextprotocol/clientCapabilities": {} };
    const said = await this.request("POST", `/api/a2a/mcp/${encodeURIComponent(this.agent)}`,
      { jsonrpc: "2.0", id: Math.floor(Math.random() * 2 ** 31), method, params: { ...params, _meta: meta } }, headers);
    if (said.error) throw new AgentFactoryError(sentence(said), 200, said);
    return obj(said.result);
  }
}

/** One run of the agent, open on the platform. */
export class Run {
  readonly client: AgentFactory;
  readonly id: string;
  readonly url: string;
  /** The last steer an operator sent, as the control poll told it. */
  steer: JsonObject | null = null;
  resultValue: JsonObject = {};
  finished = false;

  constructor(client: AgentFactory, id: string, url = "") {
    this.client = client;
    this.id = id;
    this.url = url;
  }

  /** Report a step the agent took (kind "note") or a failure inside it ("error"). Sending the same `entryId` again adds it once. */
  step(title: string, options: { detail?: string; data?: JsonObject; node?: string; kind?: "note" | "error"; entryId?: string } = {}): Promise<JsonObject> {
    const entry: JsonObject = { id: options.entryId ?? randomId(), kind: options.kind ?? "note", title, detail: options.detail ?? "", data: options.data ?? {},
      node: options.node ?? "" };
    return this.client.request("POST", `/api/sdk/runs/${encodeURIComponent(this.id)}/entries`, { entries: [entry] });
  }

  /** The result the run finishes with when `af.run`'s work ends. */
  result(value: JsonObject): void {
    this.resultValue = value;
  }

  /** A model call through the gateway, recorded in this run with its tokens and cost (and `subagent`, the agent inside making it). */
  chat(messages: Message[], model = "auto", options: JsonObject = {}, subagent = ""): Promise<Reply> {
    return this.client.chat(messages, model, this.id, options, subagent);
  }

  /**
   * Call a granted tool through the broker. Resolves what it returned (an object, or its text). A call the platform
   * holds for a person waits for the answer (unless `wait` is false), then is sent again once with the same
   * arguments; a refusal rejects with `Refused`, a stop with `Killed`. `subagent` labels the call with the agent inside making it.
   */
  async callTool(name: string, args: JsonObject, options: { wait?: boolean; timeoutMs?: number; subagent?: string } = {}): Promise<Json> {
    let result = await this.client.mcp("tools/call", { name, arguments: args }, this.id, name, options.subagent ?? "");
    let said = obj(result.structuredContent);
    if (result.isError && said.outcome === "held") {
      if (options.wait === false) throw new Refused(String(said.reason ?? "held for a person"), "held", String(said.entry ?? ""), result);
      const answer = await this.waitForAnswer(String(said.gate), options.timeoutMs);
      if (answer.approved !== true) {
        throw new Refused(`${name} was refused by ${answer.by || "a person"}: ${answer.note || "no note"}`, "refused by a person", String(said.entry ?? ""));
      }
      result = await this.client.mcp("tools/call", { name, arguments: args }, this.id, name, options.subagent ?? "");
      said = obj(result.structuredContent);
    }
    const text = String(obj(Array.isArray(result.content) ? result.content[0] : {}).text ?? "");
    if (result.isError) throw new Refused(text, String(said.control ?? said.outcome ?? ""), String(said.entry ?? ""), result);
    return result.structuredContent !== undefined ? result.structuredContent : text;
  }

  /** Hold the run for a person and wait for the answer. Resolves it ({approved, note, by, at} for a decision). */
  async gate(prompt: string, options: { approvers?: string[]; shape?: "decision" | "form" | "verdicts"; fields?: JsonObject[]; timeoutS?: number;
    onTimeout?: "abort" | "escalate"; node?: string; waitMs?: number } = {}): Promise<Answer> {
    const body: JsonObject = { prompt, shape: options.shape ?? "decision", timeout_s: options.timeoutS ?? 86400, on_timeout: options.onTimeout ?? "abort",
      node: options.node ?? "gate" };
    if (options.approvers) body.approvers = options.approvers;
    if (options.fields) body.fields = options.fields;
    const opened = await this.client.request("POST", `/api/sdk/runs/${encodeURIComponent(this.id)}/gate`, body);
    return this.waitForAnswer(String(opened.gate), options.waitMs);
  }

  /** One long poll: {kill, answer, steer}, each null when there is nothing. A steer is kept on `this.steer`. */
  async control(waitS = 20): Promise<JsonObject> {
    const said = await this.client.request("GET", `/api/sdk/runs/${encodeURIComponent(this.id)}/control?wait=${waitS}`, undefined, {}, (waitS + 30) * 1000);
    if (said.steer) this.steer = obj(said.steer);
    return said;
  }

  /** Reject with `Killed` when someone has stopped the run; keep any steer. Does not wait. */
  async check(): Promise<void> {
    const said = await this.control(0);
    if (said.kill) throw new Killed(String(obj(said.kill).reason ?? ""), String(obj(said.kill).by ?? ""));
  }

  /** Wait on the control poll until the gate is answered, or the run is stopped (rejects with `Killed`). */
  async waitForAnswer(gate: string, timeoutMs?: number): Promise<Answer> {
    const until = timeoutMs === undefined ? Infinity : Date.now() + timeoutMs;
    while (Date.now() < until) {
      const left = until === Infinity ? 20 : Math.max(0, Math.min(20, Math.floor((until - Date.now()) / 1000)));
      const said = await this.control(left);
      if (said.kill) throw new Killed(String(obj(said.kill).reason ?? ""), String(obj(said.kill).by ?? ""));
      const answer = obj(said.answer);
      if (answer.gate === gate) return { ...(obj(answer.answer) as Record<string, Json>), by: String(answer.by ?? ""), at: String(answer.at ?? "") };
    }
    throw new AgentFactoryError(`gate ${gate} was not answered within ${timeoutMs} ms`);
  }

  /** End the run: done (with its result), failed (with why), or killed (only when someone stopped it). */
  async finish(state: "done" | "failed" | "killed" = "done", result?: JsonObject, error = ""): Promise<JsonObject> {
    const body: JsonObject = { state };
    if (result !== undefined) body.result = result;
    if (error) body.error = error.slice(0, 8000);
    const said = await this.client.request("POST", `/api/sdk/runs/${encodeURIComponent(this.id)}/finish`, body);
    this.finished = true;
    return said;
  }
}
