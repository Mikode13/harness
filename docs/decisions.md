# Decisions & lessons — mikode-harness

Personal learning log for this project: what was decided, what alternatives
were considered, and what the transferable lesson is — independent of this
specific codebase. Written to survive outside this repo (Obsidian, an
interview, a future project).

Chronological. Entries roughly through Step 3 of the former `tasks.txt`
roadmap, now only in Git history (the `Agent`
seam, Codex/Claude engines, `RetryingAgent`) are reconstructed from a
compacted summary of an earlier session, not a full transcript — the
technical facts are solid, but double-check these few against your own
memory before quoting them verbatim. Everything from the orchestrator
onward is written from the live conversation.

---

## The Agent seam: minimal interface first

tags: #mikode-harness #api-design #agent-loops

**Decision:** one interface, `Agent { run(prompt, signal, callback): Promise<AgentResponse | undefined> }`, is the single seam every consumer (chat loop, retry wrapper, orchestrator) depends on — nothing upstream imports a concrete SDK type.

**Context:** the point of the project was to understand agent harnesses by building the seams myself, not to design a "complete" contract upfront. `AgentResponse` started deliberately underspecified rather than the richer `{text, actions, usage}` shape that seemed obviously "right" from the start.

**Alternatives considered:** design the full response shape (structured actions, usage, cost) before implementing a single engine. Rejected — with only one implementation to design against, the shape would have been guessed, not proven; the plan was to design it against two real engines instead of one imagined one.

**Consequences:** `loopImpl.ts` imports nothing from `@openai/codex-sdk` — verified as the actual success criterion, not just claimed. `AgentResponse` gained fields once a second engine and real consumers proved they were needed, not before.

**Lesson:** build a public seam as small as it can possibly be, and let real, second-implementation usage force it wider — not an upfront survey of what a "complete" interface should contain. A seam that's too specific too early gets designed against imagined needs, which are usually wrong.

---

## Codex: stream, don't buffer

tags: #mikode-harness #agent-sdks #streaming

**Decision:** `CodexAgent` consumes `thread.runStreamed()` (the raw `ThreadEvent` stream), not the buffered `thread.run()`/`Turn` API.

**Context:** the buffered API's `finalResponse` only keeps the last `agent_message` and hides turns that produced no message at all (pure tool-use turns) — the code was already reconstructing text from raw items to work around this, meaning the buffered layer wasn't saving any work, only hiding information.

**Alternatives considered:** keep the buffered API for Codex and build the abstraction on top of "one buffered engine + one stream-only engine" (Claude's `query()` has no buffered mode at all). Rejected — unifying both engines around "consume a stream, accumulate yourself" removes the mismatch, and got live progress streaming (built much later) close to free, since both engines already process one event at a time.

**Consequences:** both engines share the same internal shape (iterate events, translate each into a shared type, accumulate). The live-streaming work later needed almost no structural change to either engine — it reused a loop that already existed.

**Lesson:** when a vendor SDK offers a "convenience" buffered wrapper over a stream, check whether you're already working around what it hides before adopting it — if you are, the wrapper isn't saving you the work it claims to.

---

## Claude: explicit session continuity

tags: #mikode-harness #agent-sdks #state

partially superseded by: "MiKode owns the conversation on the model APIs, and provider sessions stay the default path" (below) — still true of the Agent SDK path, which remains the default, but no longer the foundation new work builds on.

**Decision:** `ClaudeAgent` captures `session_id` from the first message of a stream and passes it as `resume` on the next call.

**Context:** Codex's `Thread` object gives free conversation continuity just by reusing the same instance across calls. Claude's `query()` does not — a new call starts a fresh conversation unless told otherwise.

**Alternatives considered:** feed the whole conversation history back in manually every call (an `AsyncIterable<SDKUserMessage>` instead of a plain string prompt). Rejected for this harness's needs — session resume is simpler and keeps both engines symmetric from the outside: the engine remembers, the caller doesn't have to.

**Consequences:** both engines behave identically from any caller's perspective (multi-turn context is free), even though the underlying mechanism differs completely — a caller-invisible detail (`sessionId` as private state) instead of a structural difference leaking into the `Agent` contract.

**Lesson:** when two vendor SDKs solve the same problem differently, the fix belongs inside the adapter, not the shared interface — the interface's job is to hide exactly this kind of divergence.

---

## RetryingAgent as a decorator, with a real error taxonomy

tags: #mikode-harness #error-handling #retry-design

**Decision:** `RetryingAgent` implements `Agent` and wraps another `Agent`, retrying on `RecoverableError` up to `maxAttempts`, never retrying on `UnrecoverableError` or an aborted call.

**Context:** needed a way to distinguish "this specific failure is worth retrying" from "nothing further should be attempted" without hardcoding that judgment into every engine.

**Alternatives considered:** a single generic `Error` type with retry logic based on message-string sniffing. Rejected — string-matching error messages is exactly the kind of fragile text-matching problem that later resurfaced (and bit hard) with the reviewer's OK/KO handling; a typed distinction avoids it from the start.

**Consequences:** every engine throws one of exactly two typed errors, and every consumer can `instanceof`-check instead of parsing text. The decorator composes cleanly: `new RetryingAgent(new CodexAgent(...))` is itself a valid `Agent`.

**Lesson:** when a system needs to distinguish "retry this" from "give up," encode that as a type the throwing code chooses deliberately — not as a property inferred later by whoever catches it.

---

## Retry mitigates repeated side effects via context, not truncation

tags: #mikode-harness #retry-design #llm-agents

**Decision:** on a `RecoverableError`, `RetryingAgent` resends the original prompt followed by why the previous attempt failed, instead of silently resending the identical prompt.

**Context:** a naive retry re-runs the whole turn from scratch — for an agent with real tool access, that risks redoing a side effect (a command, a file write) that already succeeded before the failure occurred elsewhere in the same turn.

**Alternatives considered:** truncate/resume from the exact point of failure. Rejected as impractical — there's no clean "resume point" in an LLM agent's turn, and the SDK doesn't expose one.

**Consequences:** verified against the real Codex SDK that a `Thread`'s server-side session memory already recognizes what happened in a prior turn — a retried turn has both the injected failure reason and its own session history to avoid blindly repeating an action. Accepted as sufficient without proof it's airtight; a mitigation via context, not a structural guarantee. The retried prompt keeps the original request, because an attempt that failed before the provider registered the turn leaves no session that remembers it: Codex keeps a thread id only after `thread.started`, and Claude a session id only after the first streamed message.

**Lesson:** "retry the same input" is rarely actually safe for a stateful, side-effecting system — if you can't cleanly resume, the next best thing is telling the same actor what already happened and leaning on it to reason about that context.

---

## The orchestrator IS an Agent — no special-casing at the consumer

tags: #mikode-harness #api-design #multi-agent

**Decision:** `OrchestratorAgent` implements the same `Agent` interface as every leaf engine. `Loop` calls it exactly like it calls `RetryingAgent` or a bare `CodexAgent` — no branch anywhere for "this one coordinates other agents."

**Context:** this is the moment the earlier abstraction work was building toward — proving that composing three agents into a workflow doesn't require a different API shape than running one agent directly.

**Alternatives considered:** a distinct `Workflow`/`Orchestrator` type with its own run signature. Rejected — chat and workflow were decided, explicitly and early, to be two consumers of exactly the same contract, before an orchestrator existed to test that idea against.

**Consequences:** swapping `index.ts` from a bare agent to a fully orchestrated one is a one-line change in composition, nothing else moves.

**Lesson:** when a "coordinator" of several things needs to plug into the same places a single thing already plugs into, make it satisfy the same interface as the thing it coordinates — recursion in the type system, not a parallel type, is what makes composition free later.

---

## Build the fixed flow before the router

tags: #mikode-harness #scope-discipline #multi-agent

partially superseded by: "A router chooses the route, and says so in the response" (below) — the fixed flow came first, as decided, but the router decides with Jev's typed answers, not with the reviewer's JSON technique, which stays for a decider on a model API.

**Decision:** build plan → execute → review as a fixed, hardcoded sequence first; defer any dynamic "decide who handles this request" routing to a later phase.

**Context:** it was tempting to design routing (not every request needs the same handling — a greeting shouldn't invoke a full architecture review) at the same time as the first workflow, since the motivating idea was clear from the start.

**Alternatives considered:** design routing and the fixed flow together. Rejected — routing needs its own hard problem solved first (getting a structured decision out of an agent), and that turned out to be the exact same problem the reviewer's OK/KO verdict needed. Solving it once, for the simpler case, and reusing it later is cheaper than solving both problems at once with no working reference yet.

**Consequences:** the same "schema + parse + retry-on-malformed-output" technique built for the reviewer's decision is explicitly earmarked for the router when it's eventually built.

**Lesson:** when two features share an unsolved hard sub-problem, build the simpler feature first to prove out the sub-problem, then reuse it — don't solve the hard sub-problem for the first time inside the more complex feature.

---

## Only the review verdict crosses agent boundaries explicitly

tags: #mikode-harness #multi-agent #context-management

partially superseded by: "MiKode owns the conversation on the model APIs, and provider sessions stay the default path" (below) — `LLMAgent` remembers its own turns too, but in a `Conversation` MiKode keeps, not in a provider session. The orchestrator still moves only the round's data between roles.

**Decision:** the orchestrator doesn't maintain or replay a shared context/history object between planner, executor, and reviewer. It injects exactly one thing across a boundary: the reviewer's feedback, fed to the planner's next call.

**Context:** the instinct was to have the orchestrator store "all context lines" and pass them around — until realizing `CodexAgent`/`ClaudeAgent` are already stateful per-instance (same session/Thread across calls), so each agent already remembers its own prior turns for free.

**Alternatives considered:** a generic shared "conversation log" threaded through every call. Rejected once the statefulness of each engine was actually verified in the code — the orchestrator only needs to move information between two _different_ agents' sessions, since nothing else crosses automatically.

**Consequences:** the orchestrator's own logic is much smaller than a full context-management layer would have been — plumbing for exactly one cross-agent handoff, not a general memory system.

**Lesson:** before building a coordination layer to manage state between components, check whether each component already carries the state you think you need to manage — coordination code should move only the information that doesn't already flow for free.

---

## AgentResponse stays minimal; role-specific meaning lives at the role

tags: #mikode-harness #api-design #structured-output

partially superseded by: "A router chooses the route, and says so in the response" (below) — `AgentResponse` gained `route`, the route the router ran, since a consumer shows which agent handled a run. Roles still parse their own answers.

**Decision:** `AgentResponse` never grew fields for "is this OK or KO" or "which agent to route to." Each orchestration role (reviewer, later router) defines its own schema and parses `response.response: string` itself.

**Context:** the natural-seeming next step, once a reviewer needed to signal approve/reject, was to add a `status`/`reason` field to the shared response type.

**Alternatives considered:** extend `AgentResponse` with fields for each new orchestration need as it appeared. Rejected on Interface Segregation grounds — a field only one caller needs, sitting unused on every other call, invites invalid states and grows without bound as more roles appear.

**Consequences:** `AgentResponse` has the same four fields it had at Step 3, despite the orchestrator, reviewer schema, and progress-event system all being built on top of it since.

**Lesson:** a shared, low-level contract used by every caller should only grow for needs every caller has — a need specific to one calling context belongs in that context's own type, layered on top, not merged into the shared one.

---

## Progress narration and the final response are different channels

tags: #mikode-harness #ui-design #streaming

partially superseded by: "Issue #89: progress is concise, attributed, and still useful live" (below) — progress and the final response remain separate, but the orchestrator now wraps the callback for each role and overwrites role attribution instead of forwarding the callback unchanged.

**Decision:** agents report ongoing activity via an injected `callback: (event: ProgressEvent) => void`, never via `console.log` inside the agent itself. `AgentResponse.response` stays just the model's own words.

**Context:** originally everything an engine's SDK reported (tool calls and the model's actual text) was concatenated into one string — meaning if that string were ever handed to another agent, the next agent would receive operational noise mixed in with the substantive answer.

**Alternatives considered:** (a) let each agent print directly to the terminal — rejected, couples an SDK wrapper to a specific UI and makes it untestable without capturing stdout; (b) return progress as a field on `AgentResponse`, printed after the call resolves — rejected, because the orchestrator's own returned response has no non-arbitrary answer to "what's my progress" when it wraps three sub-agents, and it loses live display entirely.

**Consequences:** `Loop` (or a future web handler) supplies the callback and decides how to render; agents never know their output's destination. The orchestrator forwards its received callback straight down to each sub-agent — no aggregation logic needed anywhere.

**Lesson:** when a component needs to both "do its job" and "report on what it's doing," don't merge the two into one return value — the report is a side channel and the job's result is the actual return value; conflating them breaks the moment components compose.

---

## String-literal discriminants, not a TypeScript enum, for a shared event type

tags: #mikode-harness #typescript #api-design

**Decision:** `ProgressEvent`'s discriminant field is a plain string literal (`type: 'command'`, `'search'`, ...), not a numeric `enum`.

**Context:** an early draft used `enum AgentEvents { command, search, ... }` without explicit numeric values.

**Alternatives considered:** keep the enum. Rejected on two grounds specific to this design's own stated goal (a future web consumer): unexplicit numeric enums silently renumber every member after an insertion with no compiler error, and a numeric value (`{"type": 0}`) carries zero information to a JSON consumer without also shipping the enum's definition.

**Consequences:** every `ProgressEvent` is self-describing when logged, serialized, or sent over a future websocket.

**Lesson:** check a data-modeling choice against the concrete reason you're building the thing — a numeric enum is a fine general TypeScript pattern, but specifically wrong the moment "legible outside the process that produced it" is a stated requirement.

---

## Retry granularity: wrap each agent, not the whole orchestrator

tags: #mikode-harness #retry-design #multi-agent

**Decision:** `RetryingAgent` wraps each of planner, executor, and reviewer individually, not the orchestrator as a whole.

**Context:** the original wiring wrapped the entire `OrchestratorAgent` in one outer `RetryingAgent`. A transient failure in any single sub-agent call then retried the _entire_ plan→execute→review cycle from scratch.

**Alternatives considered:** keep the single outer wrapper for simplicity. Rejected once a real production crash traced back to exactly this — three full agent cycles redone before giving up and killing the whole session.

**Consequences:** a flaky individual call now gets absorbed locally, without discarding the other two agents' already-successful work in the same attempt.

**Lesson:** when wrapping a retry/resilience mechanism around a multi-step process, put it around each step, not around the whole process — retrying "everything" because one small part failed is usually far more expensive than the failure it's protecting against.

---

## Convert Recoverable → Unrecoverable strictly on exhaustion, never on abort or an already-unrecoverable error

tags: #mikode-harness #error-handling #bugfix

**Decision:** in `RetryingAgent`, the abort/`UnrecoverableError` check runs first and unconditionally; only a `RecoverableError` on the _last_ attempt converts to `UnrecoverableError`.

**Context:** a refactor accidentally reordered this — checking `attempt === maxAttempts` before checking the error's type. On the last attempt, an abort or a genuine `UnrecoverableError` got relabeled as "max attempts exhausted," discarding the real reason and, for the abort case, silently skipping the exit-confirmation UX.

**Alternatives considered:** none seriously — caught as a straightforward regression during review, not a design tradeoff.

**Consequences:** caught before merging, by re-deriving from the code exactly which two concrete inputs it would silently mishandle.

**Lesson:** when a loop has two independent conditions gating different behavior, check both explicitly and in the right order — collapsing them into one nested `if` is where this exact class of bug hides, and it's easy to introduce silently during an unrelated refactor.

---

## Structured, schema-validated agent decisions — not free-text matching

tags: #mikode-harness #structured-output #llm-agents

**Decision:** the reviewer responds with JSON validated by a Zod schema (`{decision: 'approved'|'rejected', feedback}`), not the word "OK" in free text.

**Context:** the first version compared `response !== 'OK'` to decide whether to keep looping. It worked in short manual tests, but in a real production session the reviewer never returned that exact string — the loop ran literally forever, reloading context and re-verifying repeatedly, until it had to be killed by hand.

**Alternatives considered:** tolerate variation with `.trim().toUpperCase()`. Rejected — still guessing at a free-text format rather than fixing the underlying problem; only makes the failure less likely, not impossible.

**Consequences:** the reviewer's prompt now asks for explicit JSON; a parse failure retries only that one call (with the previous failure reason injected), not the whole plan→execute→review cycle.

**Lesson:** never use exact-match on free-text LLM output as a control-flow condition — no matter how clear the prompt, the model won't comply 100% of the time. Treat it as a data-validation problem (schema + parse), and design explicitly for what happens when validation fails.

---

## Unify every orchestrator failure into "consume an attempt, retry with a reason"

tags: #mikode-harness #error-handling #retry-design

**Decision:** every failure mode inside `OrchestratorAgent.run()` — missing plan, missing executor response, a malformed reviewer decision, an explicit rejection — follows the same shape: record why, retry (scoped as narrowly as possible), and convert to `UnrecoverableError` only once attempts are exhausted.

**Context:** before this, only "reviewer rejected" used that shape. The other three threw a `RecoverableError` immediately, uncaught by anything, killing the whole orchestration on the very first occurrence — including a malformed-JSON reviewer response, a formatting hiccup, not evidence the plan or execution were wrong.

**Alternatives considered:** let a `RetryingAgent` wrapping the reviewer catch the malformed-JSON case. Rejected — structurally impossible: the JSON parsing happens in the orchestrator, one layer above the reviewer's own `Agent.run()` call, which already returned successfully from that call's own perspective.

**Consequences:** a malformed reviewer response now retries _only_ the reviewer call (its own small bounded loop, told exactly why the previous response didn't parse), not the whole plan/execute cycle.

**Lesson:** when the same underlying idea is implemented correctly in one place and as an immediate hard failure everywhere else in the same function, that inconsistency is worth hunting down explicitly — it usually means one failure mode was added later, by copy-adjacent-pattern, without going back to fix the older ones.

---

## The reviewer judges like a senior engineer, not a literal plan-compliance checker — and "how much to investigate" is explicitly deferred

tags: #mikode-harness #prompt-design #scope-discipline

**Decision:** the reviewer's prompt changed from "check whether the executor followed this plan" to "independently inspect the repository... evaluate the original request first; plan compliance is secondary" — explicit permission to use its own tool access to judge structural fit, not just literal compliance.

**Context:** the underlying agent already had real tool access and, empirically, sometimes used it to catch real structural regressions (an unrelated safety limit silently removed during an unrelated change) — but the narrow prompt framing risked constraining a capable agent to a shallower check than it was able to do.

**Alternatives considered:** also make the reviewer _scale_ how much it investigates based on what the request actually touches (skip repo exploration entirely for a trivial, no-code-change request). Explicitly deferred, self-caught mid-conversation — that's a routing/classification problem, already decided against building before a fixed flow existed to prove out first.

**Consequences:** every review, even a trivial one, now does full independent inspection — accepted cost for now, not yet solved.

**Lesson:** "what kind of judgment should this apply" and "how much effort should this spend" are two different axes — one can be fixed with a prompt change today; the other needs infrastructure that doesn't exist yet. Conflating them either blocks a cheap real improvement on an expensive unbuilt one, or smuggles scope creep into what should've been a small change.

---

## Headless agents need explicit sandbox/approval configuration — the SDK default assumes a human is present

tags: #mikode-harness #agent-sdks #production-incidents

**Decision:** both `CodexAgent` and `ClaudeAgent` need explicit auto-approval/sandbox configuration for unattended operation, added as an opt-in `autoApprove` flag mapped to each SDK's own option.

**Context:** found the hard way, twice, independently — once with Codex (an executor agent got stuck in a loop asking for filesystem permission nobody was present to grant, eventually exhausting `RetryingAgent`'s attempts and killing the whole chat session) and once with Claude (isolated by swapping only the reviewer's engine and re-running the identical scenario, which stopped reproducing — strong evidence of the same class of problem in the other SDK).

**Alternatives considered:** none really — both vendor SDKs default to requiring interactive approval for real tool use, correct for a human-in-the-loop CLI session and simply wrong for a harness running unattended.

**Consequences:** guarded behind an explicit flag, not a silent default — real, unrestricted command execution granted to a backend process is a genuine security tradeoff worth a deliberate, visible switch.

**Lesson:** any coding-agent SDK's defaults are tuned for "a human is watching and can click approve" — running the same SDK headlessly needs an explicit, deliberate opt-in to bypass that, and the failure mode when you forget it isn't a clean error, it's the agent silently stalling in a permission request loop that never resolves.

---

## Silent failure is worse than a visible one

tags: #mikode-harness #error-handling #observability

**Decision:** `Loop`'s top-level catch no longer swallows any error that isn't an abort or an `UnrecoverableError` — anything else now prints via `console.error` before the chat loop continues.

**Context:** the original catch block had exactly two branches and did nothing for anything else — a `RecoverableError` that escaped every retry mechanism above it would vanish with zero visible trace.

**Alternatives considered:** rely entirely on fixing every place that could produce such an error so this branch would never be hit. Rejected as the sole fix — it only covers the failure modes already known about; a defensive fallback protects against the ones that aren't.

**Consequences:** a bug that produces an unexpected error type is now visible immediately, at the cost of one extra `console.error` line.

**Lesson:** a catch block's default branch should never be "do nothing" — even when every case you can think of is handled explicitly above it, the fallback is what protects you from the case you didn't think of; make it loud, not silent.

---

## Harness as a reusable core package, CLI as a separate consumer

tags: #mikode-harness #architecture #package-design

superseded by: "ConversationLoop is a consumption pattern, not the harness seam" (below) — the CLI entry point has since moved again, from `bin/cli.ts` to `scripts/cli.ts` to its own `cli/` workspace project; the package's export list has also grown well past `Loop`/`Agent`/interfaces/orchestrator classes. Reasoning and lesson below remain valid.

**Decision:** separate the harness into a core npm package (`@mikode13/harness`, exports only `Loop`, `Agent`, interfaces, and orchestrator classes) and a separate executable consumer (`bin/cli.ts`, which imports from `src/` and instantiates the orchestrator for interactive terminal use).

**Context:** the harness started as a single executable with hardcoded models and orchestrator setup in `index.ts`. The goal was to enable multiple consumers (CLI, chatbot UI, future integration in other projects) to use the harness core independently, each bringing their own configuration, orchestration strategy, and I/O layer.

**Alternatives considered:** keep everything in one package and handle consumer-specific setup through build flags or runtime config. Rejected — the risk of CLI-specific dependencies leaking into the core package, and the core carrying unused configuration concerns for consumers that don't need them.

**Consequences:** the harness package is now import-clean (no `index.ts` side effects or executable code), and consumers can depend on `@mikode13/harness` as a library without inheriting terminal or CLI concerns. The CLI still works locally, consuming from `src/` during development, and compiles to `dist/bin/cli.js` for installation.

**Lesson:** a shared library should have zero opinions about how it's invoked or configured — the package itself should export only abstractions; every concrete choice (which model, which orchestrator, how to read input, where to print output) belongs to a consumer layer that imports the package, not inside it.

---

## LoopTerminal: abstractions for I/O instead of hardcoded readline

tags: #mikode-harness #abstraction #testability

superseded by: "Split LoopTerminal into two single-responsibility ports" (further below) — `LoopTerminal` itself no longer exists. Reasoning and lesson (decouple the loop from a hardcoded I/O mechanism) remain valid.

**Decision:** `Loop` no longer imports `readline` directly. Instead, it depends on a `LoopTerminal` interface with methods like `question()`, `onInterrupt()`, `log()`, `write()`, `clearLine()`, etc. A factory function `createReadlineTerminal()` produces the default Node.js `readline` implementation; other transports can provide different implementations.

**Context:** `Loop` was deeply coupled to Node's `readline` module and `process.stdout/stdin`, making it impossible to test without capturing stdout or inject a different transport (websocket, REST, etc.) in a future consumer like the chatbot UI.

**Alternatives considered:** keep readline as-is but mock it in tests. Rejected — testing doesn't reveal the real blocker: the hardcoded i/o layer prevented the harness core from being useful in non-terminal contexts without forking and rewriting that code.

**Consequences:** `Loop` is now transport-agnostic. It accepts a `LoopTerminal` in its constructor (defaulting to readline), so tests can inject a fake, and future consumers (web UI, REST API) can provide their own implementation without modifying the harness.

**Lesson:** when a core component (agent loop) hard-couples to a specific I/O mechanism (terminal readline), it becomes unusable as a reusable library — the abstraction layer should be inside the core, not a wrapper around it.

---

## Generic orchestrator prompts, not hardcoded skill names

tags: #mikode-harness #prompt-design #reusability

**Decision:** the planner, executor, and reviewer prompts no longer mention specific skill names like `mikode-skills:mikode-code-philosophy`. Instead, prompts describe the engineering principles and judgment directly (e.g., "preserve contracts and boundaries" instead of "apply the mikode-code-philosophy skill").

**Context:** the prompts referenced MiKode-specific skills, coupling the harness to MiKode's skill ecosystem. If the harness is published or used in a different context (e.g., internal tools at a company with its own skill catalog, or a project without skills at all), the hardcoded references would be misleading or wrong.

**Alternatives considered:** make skills configurable via dependency injection into the prompts. Rejected for now — the agents already have access to the skills (via tools), and a well-written prompt doesn't need to name them explicitly to guide a capable agent toward using them. Deferring injection to a future phase keeps this simpler.

**Consequences:** the prompts are now generic and reusable; they rely on the model's native judgment and the available tools, not on MiKode-specific conventions. If a consumer wants to surface specific methodologies, they can wrap the orchestrator with additional context or a different model.

**Lesson:** when a core component references external conventions by name, it's declaring a hard dependency on those conventions existing and being recognized everywhere the component is used — omit the name, state the principle, and let tools and context carry the specifics instead.

---

## Split LoopTerminal into two single-responsibility ports, not one growing interface

tags: #mikode-harness #architecture #interface-segregation

partially superseded by: "ConversationLoop is a consumption pattern, not the harness seam" (below) — `IPromptEmitter` did not stay in the harness core as described here; it moved into `cli/` along with `ConversationLoop` itself. `ILogger` and the `ConversationLoop`/`scripts/cli.ts` renames described here remain accurate (`scripts/cli.ts` itself later moved again, to `cli/cli.ts`), except that `ILogger` later lost `log` — see "The harness logs the failures it absorbs and throws the rest" (below).

**Decision:** `LoopTerminal` (one interface bundling `question`, `onInterrupt`, `log`, `write`, `clearLine`) is gone. `ConversationLoop` (renamed from `Loop`) now depends on two focused ports instead: `IPromptEmitter` (`emit`, `close`) and `ILogger` (`log`, `error`). Terminal presentation that isn't a core concern at all — the spinner, cursor control — moved out of any shared interface entirely and lives only in the CLI composition root (`scripts/cli.ts`, moved from `bin/cli.ts`), alongside the rest of `src/` reorganized into one folder per bounded module (`agent`, `conversationLoop`, `engines/{claude,codex}`, `orchestration`, `retry`, `shared`), each split into `domain`/`infrastructure`.

**Context:** `LoopTerminal` was introduced to decouple the loop from a hardcoded `readline` import. As more was hung off it, it turned out to bundle two genuinely different responsibilities — turn-taking I/O and logging — plus terminal cursor control that no consumer actually needed as part of a _shared_ contract; it was CLI presentation detail, not something a future web consumer would ever implement.

**Alternatives considered:** keep one `LoopTerminal` and just keep adding methods as new needs appeared. Rejected — every concrete implementation and every test fake was already only using part of it, the classic sign an interface has stopped tracking one responsibility.

**Consequences:** `ConversationLoop`'s dependencies are two minimal, independently fakeable ports instead of one broad one; the spinner/cursor logic in `scripts/cli.ts` doesn't need an abstraction at all, since it has exactly one implementation and one caller. Also fixed in this same pass: `ConversationLoop.cancel()` now distinguishes "abort the in-flight turn" from "exit the idle loop" (verified by dedicated tests), and the package's public entry point exports `RecoverableError` and `AgentResponse` alongside what was already exported — both are required by `Agent`'s own documented contract, so a consumer implementing a custom engine could not previously comply with it.

**Lesson:** an interface that started minimal can still accumulate more than one responsibility as consumers add methods to it one at a time — the useful check isn't "does everything still compile," it's "does every implementation and every consumer actually use all of it," and splitting along the boundary consumers already respect is cheaper the earlier it happens.

---

## ConversationLoop is a consumption pattern, not the harness seam — planned split into a separate CLI workspace project

tags: #mikode-harness #architecture #scope-discipline

status: implemented

partially superseded by: "The harness logs the failures it absorbs and throws the rest" (below) — `ClaudeAgent` now takes an `ILogger`, because it now has failures to report, and `ILogger` no longer has `log`.

**Decision:** `ConversationLoop` and its `IPromptEmitter` port moved out of the harness package entirely, into `cli/`, a standalone workspace project (a pnpm workspace member — first use of workspaces in this repo — with its own `package.json`/`tsconfig`). `ILogger` stayed in the harness core, at `src/shared/domain/logger.ts` (not nested under the now-departed `conversationLoop` module). `CodexAgent` alone gained `ILogger` as a constructor dependency, removing the one stray `console.warn` in `codexAgent.ts`'s handling of an unrecognized SDK item type. That case is a genuine warning, not an error or routine log line, so `ILogger` gained a third method, `warn`, rather than force-fitting the call into `error` — a real, demonstrated severity distinction, unlike adding a method speculatively. `ClaudeAgent` was deliberately left unchanged: it has no current logging need, and adding an unused dependency "for symmetry" would be exactly the speculative flexibility this log's own principles argue against elsewhere; it can gain `ILogger` the moment it actually needs to log something. `IConversationLoop` (the interface, not the class) was dropped rather than moved — with `ConversationLoop` no longer part of a publicly embeddable package, nothing actually depended on the abstract type (unlike `IPromptEmitter`, which real tests fake against).

**Context:** came up while asking whether `IPromptEmitter` belongs to the harness or to the CLI, using a hypothetical REST/WebSocket consumer to pressure-test it. A REST consumer would never implement `IPromptEmitter` — it would call `Agent.run()` directly per request and would never want `ConversationLoop`'s blocking "wait for the next turn" loop at all. That's the signal that the loop itself, not just its I/O port, encodes one specific interactive consumption pattern of the real minimal seam (`Agent`, see the first entry in this log) rather than being part of the seam itself. `ILogger` is different: `CodexAgent`'s existing `console.warn` fallback is core infrastructure already coupled to a logging destination, independent of which consumer's I/O model is in use.

**Alternatives considered:** keep `ConversationLoop`/`IPromptEmitter` in `src/`, since a real second interactive consumer (a WebSocket server) is a stated goal from an earlier entry in this log. Rejected as the deciding factor — "a plausible future second consumer" is the right test for whether to _introduce_ a new abstraction, but the wrong test for whether an _already-written_ piece of code is misplaced today; that's answered by asking what capability the code represents (talking to/orchestrating agents) versus what consumption pattern it encodes (a blocking, turn-based loop), regardless of who might reuse it later. No ADR was raised for the workspace split — it affects only this repo; the engineering repo's own rule reserves ADRs for decisions affecting more than one MiKode project, revisit only if the same split needs replicating elsewhere.

**Consequences:** the harness package's public surface shrinks to `Agent` and its implementations, `ILogger`, and the shared error types — genuinely consumer-agnostic; `cli/` now owns `ConversationLoop`, `IPromptEmitter`, the `Logger`/`PromptEmitter` adapters, and their tests. `cli/cli.ts` reaches the harness via a relative import (`../src/index.ts`), the same path it always used, not via `@mikode13/harness` as an installed dependency — the pragmatic choice, since importing the published package name would resolve through `dist/` and require building the harness before every CLI run, breaking today's zero-build dev loop; this also means `cli/package.json` has no formal dependency on the harness, since nothing in it is actually resolved through package resolution. Switching to a real package import (with the build-step cost) remains available later if simulating an external consumer exactly matters more than that workflow. Root `package.json` scripts (`typecheck`, `test`, `lint`, `format:check`) now cover `cli/` too, closing a gap this move surfaced: `scripts/cli.ts` had never actually been part of any tsconfig's `include`, so it was never typechecked at all before this. `eslint`'s shared config still has no `no-console` rule, so a future stray `console.*` in `src/` wouldn't be caught automatically — not fixed here, noted as a follow-up. Fixed as a directly adjacent, trivial issue found while verifying packaging: `dist/` had accumulated stale output from earlier layouts (`dist/src/models/`, `loopImpl.js`, `terminal.js` — files with no current source), because `tsc` never deletes output it no longer generates; `build` now runs `rm -rf dist` first.

**Lesson:** "does a second implementation already exist" guards against premature abstraction, but it doesn't tell you whether code already in the core is actually core — that's a question about which capability the code represents, not about who else might reuse it.

---

## `build`'s dist cleanup is not cross-platform — left as known debt, candidate for a cross-project ADR

tags: #mikode-harness #tooling #technical-debt

**Decision:** `package.json`'s `build` script now runs `rm -rf dist && tsc -p tsconfig.build.json`. `rm -rf` is a Unix shell command; it fails on native Windows `cmd.exe` (works under Git Bash, WSL, or PowerShell with an alias, but that's not what `npm`/`pnpm` invoke by default there). Left as-is rather than fixed immediately.

**Context:** found while fixing `dist/` accumulating stale output from earlier layouts (see the entry above). The fix itself (clean before build) is right; the specific shell command isn't portable. CI only runs on `ubuntu-latest`, so nothing catches this today, and no one has asked for native Windows support on this repo.

**Alternatives considered:** fix it immediately, either with Node's own `fs.rmSync` via a `node -e` one-liner (no new dependency, less readable) or the `rimraf` package (standard, readable, one more dependency). Deferred — this isn't specific to this repo: any MiKode project with a `build` script that cleans an output directory hits the exact same choice, which makes it a candidate for a cross-project ADR (a standard way to handle cross-platform-unsafe shell commands in `package.json` scripts) rather than a one-off local fix that the next repo reinvents differently.

**Consequences:** the harness build is not verified cross-platform right now; anyone building from native Windows hits a broken `build` script. Acceptable for now given no stated Windows requirement and Ubuntu-only CI, but worth revisiting the moment either changes.

**Resolved.** The cross-project decision this entry anticipated was taken: [ADR 0016](https://github.com/Mikode13/engineering/blob/main/adr/0016-centralize-cross-platform-script-utilities.md) and the [cross-platform script utilities standard](https://github.com/Mikode13/engineering/blob/main/standards/cross-platform-script-utilities.md) established `@mikode13/cross-platform`, and `build` now runs `mikode-scripts clean dist`. The debt described above no longer exists; the entry is kept because the reasoning that deferred a local fix in favour of a cross-project one is what produced the package.

---

## Provider failures are classified at the adapter boundary, and cancellation is not

tags: #mikode-harness #error-handling #contracts

**Decision:** every call into a provider SDK — starting a turn _and_ iterating its event stream — goes through `classifyProviderFailure` (`src/shared/domain/providerFailure.ts`). Anything unclassified becomes a `RecoverableError`; an `AbortError` and an already-classified error pass through untouched.

**Context:** the `Agent` docblock has always promised that implementers only ever reject with `RecoverableError` or `UnrecoverableError`, because every consumer branches on exactly that. Neither engine honoured it. `CodexAgent.run()` awaited `thread.runStreamed()` bare, and both engines iterated their stream bare, so a dropped connection or a rejected request escaped as a raw `Error`. `RetryingAgent` then retried it blindly — an unclassified error is not `UnrecoverableError`, so it looked retryable — and on exhaustion replaced it with a generic error that named no cause at all. A promise in a docblock that nothing enforces is not a contract.

Recoverable is the default for the unclassified case because the failures that reach it are transport-shaped: a dropped connection, a rejected request, a malformed frame. Retrying is the response that helps, and `RetryingAgent` converts a persistent one into an `UnrecoverableError` on exhaustion anyway. Defaulting to unrecoverable would make every transient network blip fatal.

Cancellation is deliberately _not_ classified. An `AbortError` is not a failure of the run, and `RetryingAgent` already checked for it before either error type — wrapping it would have turned a deliberate stop into a retried error. The `Agent` docblock now says so, rather than leaving the exception implicit in the code.

**Consequences:** the classification is enforced by tests that fake a request-start rejection and a mid-stream iterator rejection for both engines, and by tests that assert cancellation and already-classified errors survive the boundary unchanged. Retry exhaustion now carries the last cause, so a run that failed three times says why. A new engine has one more obligation, documented in `AGENTS.md`: route its SDK boundaries through the same helper.

**Lesson:** a contract stated only in a docblock is a wish. This one had been written down, precisely and persuasively, while both implementations violated it.

---

## Usage accounting belongs to a `run()`, not to the orchestrator instance

tags: #mikode-harness #correctness #state

**Decision:** `OrchestratorAgent` builds a `RunTotals` accumulator inside `run()` and threads it through the planner, executor, and reviewer calls, instead of accumulating into instance fields.

**Context:** `duration`, `inputTokens`, and `outputTokens` were constructor-initialised instance state, incremented by every turn and returned on approval. Calling the same orchestrator twice returned the first run's usage added to the second's — a second call reporting three times the duration and tokens it actually used. The CLI keeps one orchestrator for a whole session, so this was every session after the first, not an edge case. Two concurrent runs would each have reported the other's usage as their own.

**Alternatives considered:** keeping the instance counters and resetting them at the top of `run()`. Rejected: it fixes the sequential case and leaves the concurrent one broken, because two overlapping runs still share one set of fields. Per-invocation state is the only version that is correct for both, and it needs no reasoning about call ordering.

**Consequences:** the orchestrator holds no mutable run state at all, which is what makes it safe to share. Session totals are deliberately not provided — no consumer has asked for them, and the right place to sum runs is the consumer that decides what a session is.

**Lesson:** "does this instance get reused?" is worth asking of any counter that lives next to a method rather than inside it. The CLI's single long-lived orchestrator turned an invisible design choice into wrong numbers on every session.

---

## The provider boundary is the SDK call, not the loop that consumes it

tags: #mikode-harness #correctness #boundaries #retry

**Decision:** `classifiedProviderStream` wraps only the SDK iterator operations; item mapping, logging, and the consumer callback run outside that provider boundary. Failures from those local or host operations are classified separately as `UnrecoverableError`. `RetryingAgent` retries a `RecoverableError` and nothing else — an unclassified failure becomes an `UnrecoverableError` without a second call.

**Context:** classifying failures at the adapter boundary (the entry above) was done with a `try/catch` around the whole `for await` loop. That is wider than the boundary it names: `describeItem`, `logger.warn`, and the consumer's callback execute inside it too, so a bug in the host was labelled a recoverable _provider_ failure. Combined with a retry loop that advanced on any non-fatal error, a callback that threw made `RetryingAgent` re-run the provider — replaying a turn whose commands and file writes had already happened. Reproduced with a throwing callback: `runStreamed` called twice before ending as exhaustion.

**Alternatives considered:** letting consumer failures propagate unchanged after narrowing the provider boundary. Rejected because a bare `CodexAgent` or `ClaudeAgent`, without `RetryingAgent`, would then violate the public `Agent` error contract. Also considered leaving `RetryingAgent` permissive and relying on adapters to classify correctly — rejected, since it is public and can wrap a consumer-provided `Agent`, so "the adapter is compliant" is an assumption it cannot make.

**Consequences:** side-effecting work is never replayed on a host failure, and the same typed contract holds whether an engine is used directly or behind `RetryingAgent`. A non-compliant custom adapter also ends a run instead of being retried three times. `classifiedProviderStream` closes the SDK iterator in a `finally`; a cleanup failure cannot replace the primary classified error. `CodexAgent`'s constructor also classifies `startThread`, as unrecoverable: a thread the SDK refused to open is rejected configuration, and constructing it again cannot fix it.

**Lesson:** a `try` block is a boundary declaration. Every statement inside it is claimed to be the thing being classified, and the loop body is usually not.

---

## The progress formatter is presentation, so it left the published core

tags: #mikode-harness #boundaries #api-surface

**Decision:** `handleEvents` moved from `src/agent/domain/agent.ts` to the instance-based
`ProgressEventFormatter` in `cli/progressEventFormatter.ts`, and is no longer exported from the
package.

**Context:** it renders `ProgressEvent` into terminal-shaped strings — labels, `✔`/`X`, newline-joined lists — and its only consumer was `cli/cli.ts`. Keeping it in `agent/domain` put presentation logic in the public core of a package whose stated seam is the provider-agnostic event itself, which is the boundary the CLI split existed to draw.

**Alternatives considered:** keeping it exported as a convenience for consumers. Rejected: it encodes one renderer's choices, and a web consumer that imported it would inherit terminal formatting it has to undo. The name also promised event _handling_ while the function only formats.

**Consequences:** the published surface is `ProgressEvent` alone; consumers render it, and `cli/progressEventFormatter.ts` is a reference implementation rather than a dependency. Its tests moved to the `cli` project with it, so coverage did not change hands.

**Lesson:** "only the CLI imports it" is usually the module telling you where it belongs.

---

## The harness logs the failures it absorbs and throws the rest

tags: #mikode-harness #observability #error-handling #api-surface

partially superseded by: "`ILogger` keeps only `warn`" (below) — `ILogger` later lost `error` as well.

**Decision:** a harness component logs a failure only when it handles it and carries on — provider output it does not recognize, an attempt that a later retry recovers, a round the orchestrator discards. A failure that ends the `run()` is thrown and not logged. `ILogger` shrinks to `warn` and `error`. Every component that logs receives a `logger`; the factories default it to `Logger` in `src/shared/infrastructure/logger.ts`, which writes to stderr.

**Context:** once `ConversationLoop` left the package, nothing inside the harness observed failures any more: `run()` throws to whichever consumer called it. That separated two concerns that had looked like one. Reporting a failure to the consumer already worked, through the typed errors. What had no owner was the failure the consumer never sees: `RetryingAgent` swallowed every attempt a later one recovered, and `ClaudeAgent` dropped SDK output it did not understand without a trace. A provider that failed every first attempt looked healthy from outside.

**Alternatives considered:** a `ProgressEvent` variant for unknown provider output. Rejected: progress events are narration for the end user, while an unknown SDK item is a diagnostic for the harness maintainer, and every consumer that switches exhaustively over `ProgressEvent` would have to handle a variant that means nothing to its users — a public API cost that would outlive `1.0.0`. Also logging the errors that are thrown was rejected: the harness cannot know whether the consumer expects, retries, or logs them itself, so it would only report them twice. Sending failures to a hosted error tracker was deferred: a library runs inside the consumer's process, and shipping data elsewhere needs infrastructure, consent, and an opt-out that do not exist yet. An injected `ILogger` adapter can provide it later without a redesign.

**Consequences:** `ClaudeAgent` now takes a logger, which the "ConversationLoop is a consumption pattern" entry had deferred until it had something to log. The package is no longer free of I/O: without an injected logger it writes warnings to stderr, which keeps stdout for the consumer — the CI reviewer driven through `harness single-turn` reads its answer from stdout. `log` left `ILogger` because nothing in the harness called it; the CLI had been borrowing it for its own terminal output. Applied in both engines, `RetryingAgent`, and every round or reviewer call the orchestrator retries. Each wraps the call in `treatErrors` with `classifyHostFailure`: the logger only logs, and the caller decides how its failure is classified, so a logger that throws cannot escape the `Agent` unclassified.

**Lesson:** log what you absorb, throw what you don't. A failure that is both logged and thrown is reported twice; one that is absorbed without a log disappears.

---

## Claude SDK output is classified exhaustively, so an SDK upgrade cannot add a silent case

tags: #mikode-harness #provider-adapters #type-safety

**Decision:** `ClaudeAgent` switches over every `SDKMessage` type, every `system` subtype, and every assistant content-block type, each `switch` ending in a `default` that assigns the value to `never`. Every case is narrated, handled as a tool result, deliberately ignored, or logged. The logged cases are failures the SDK absorbed without failing the turn (`api_retry`, `model_refusal_fallback`, `model_refusal_no_fallback`, `permission_denied`, `mirror_error`) and, at runtime, anything reaching a `default`.

**Context:** `CodexAgent` already warned about an unrecognized `ThreadItem` type. `ClaudeAgent` handled three of the SDK's 39 message types and dropped the rest silently, SDK-reported failures included. Codex's check sits on the SDK's structural types, not on tool names, and so does Claude's: the tool set is open-ended (MCP servers, custom tools), and a tool without narration, such as `Read` or `Grep`, is a presentation choice rather than something unknown.

**Alternatives considered:** a `Set` of ignored types with a runtime-only warning — shorter, but a new SDK type would first surface in production logs. Warning about unnarrated tool names — rejected as noise.

**Consequences:** an `@anthropic-ai/claude-agent-sdk` upgrade that adds a message type, subtype, or block fails typechecking until someone decides what the new case means. The runtime warning still covers a bundled `claude` binary that is newer than the SDK's types. The ignore lists are long; that is the price of the compile-time signal.

**Lesson:** a `never` check turns "remember to read the changelog" into a build failure at the moment a dependency changes shape.

---

## Engines build their own SDK, and every constructor takes one options object

tags: #mikode-harness #api-surface #consistency

**Decision:** `CodexAgent` creates its `Codex` instance internally instead of receiving one, as `ClaudeAgent` already did with `query()`. `ClaudeAgent`, `CodexAgent`, `RetryingAgent`, and `OrchestratorAgent` each take a single options object, with their defaults (`autoApprove`, `reasoningEffort`, `maxAttempts`, `logger`) declared in the destructuring.

**Context:** issue #15 needs a factory that turns a provider name into an `Agent`. The engines disagreed on how they were built — positional arguments on one side, an options object with an injected SDK on the other — and the injected `Codex` made harness-cli depend on `@openai/codex-sdk` itself, leaking provider construction into consumers. One `Codex` per agent behaves the same as a shared one: the instance holds only configuration and the resolved binary path, and every `startThread()` returns an independent thread.

**Consequences:** a breaking change to every public constructor, made while the package is still `0.x`. Consumers no longer import a provider SDK to build an engine. Tests replace `Codex` through `vi.mock` instead of passing a fake instance. The engine classes later became internal, and the `logger` default moved to the factory — see "A factory is the public way to build agents" (below).

---

## A factory is the public way to build agents; engines, retry, and the orchestrator class are internal

tags: #mikode-harness #api-surface #boundaries

**Decision:** consumers build agents only through `createAgent(provider, options)` and `createOrchestrator(options)` in `src/factory/`. `ClaudeAgent`, `CodexAgent`, `RetryingAgent`, and `OrchestratorAgent` are no longer exported. `createAgent` wraps every engine in `RetryingAgent`: retry is how the harness makes an agent work, not something a consumer composes. Each engine's constructor validates the model and reasoning effort it receives against its own `as const` lists and throws `InvalidAgentConfigError` for anything its provider does not support; the factory only picks the engine and fills in defaults. The options take a union across providers (`AgentModel`, `ReasoningEffort`).

**Context:** issue #15. Every consumer that selects an agent by name — harness-cli's `single-turn --agent`, the router planned in #17 — would otherwise repeat the same name-to-engine mapping and the same retry wrapping. The two SDKs expose neither their models nor a shared effort scale: `'ultra'` exists only for Codex, and support can differ per model — `gpt-5.6-luna` is the one Codex model without `'ultra'`. So an unsupported model or effort has to be rejected at runtime whatever the static types say.

**Alternatives considered:** validating in the factory — rejected, because what a provider supports is knowledge its engine owns, and a second list in the factory would drift from it. Options discriminated by provider, which catch a mismatch at compile time — not adopted: runtime validation is needed anyway for untyped input such as a CLI flag, and a single union keeps the options simple. Keeping the engine classes exported — rejected: after `1.0.0`, their constructors and the retry composition could no longer change.

**Consequences:** a breaking change to the public API, made before `1.0.0`. Defaults — the model per provider and the stderr `Logger` — live in the factory, so `RetryingAgent` and `OrchestratorAgent` now require a logger and no longer import infrastructure from the domain layer. A new model is added to its engine's list; a new engine is registered in the factory. Consumers narrow provider names from untyped input with `isAgentProvider`; an unknown one that still reaches a factory throws `InvalidAgentConfigError`. `OrchestratorAgent` became internal along with the rest, since `createOrchestrator` covers its only current use; exporting it again is possible if a consumer needs a composition the presets do not offer.

---

## The harness owns the orchestrator's composition, with a manual provider flag

tags: #mikode-harness #orchestration #scope

**Decision:** `createOrchestrator` decides which provider, model, and reasoning effort play each role. By default Codex plans (`gpt-5.6-sol`, `high`) and executes (`gpt-5.6-luna`, `xhigh`), and Claude reviews (`opus`, `high`). `provider: 'claude'` or `provider: 'codex'` runs every role on one provider, keeping a stronger model for planning and reviewing and pairing a cheaper model with a higher effort for executing.

**Context:** issue #15 had left this composition to the consumer. More than one consumer needs the same one — the CLI, and the router planned in #17 — and the practical reason to change it is running out of quota on one provider. Which model suits which role is knowledge about providers, which the harness already owns.

**Alternatives considered:** leaving the composition to the consumer, as #15 proposed — rejected for the duplication above, knowingly reversing that issue's ownership table. Switching providers automatically when one reports a rate limit — deferred: a flag covers the need, and automatic fallback is a resilience feature with its own failure policy to design.

**Consequences:** the "which agent plays planner, executor, and reviewer" row of #15's ownership table no longer holds. The provider is fixed per orchestrator, not chosen per request.

---

## `ProgressEvent` can gain new types in a minor release

tags: #mikode-harness #api-surface #versioning

**Decision:** after `1.0.0`, a new `ProgressEvent` type ships as a minor release. Removing a type or changing an existing type's fields stays a breaking change. `ProgressEvent`'s own documentation tells consumers to render the types they know and ignore the rest, and `cli/progressEventFormatter.ts`, the reference renderer, does that with a `default` branch.

**Context:** issue #16. `ProgressEvent` is a closed union, and harness-cli's formatter switches over it exhaustively, so any new type fails that consumer's compilation. Dynamic routing (#17) will want to narrate its decision, and #16 already plans #17 as a minor release.

**Alternatives considered:** a closed union where every new type is a major release — rejected: narration would wait for major versions, and the first routing event would force `2.0.0`. A generic variant such as `{ type: 'custom'; name: string; data: unknown }` — rejected: it never breaks anyone, but every future event would lose its type, and each consumer would parse `data` by hand.

**Consequences:** a consumer that keeps a `never` check over `ProgressEvent` gets a compile error on a minor upgrade; that is the documented cost of opting into exhaustiveness. A new type must never carry information a consumer needs to be correct: the result of a run travels in `AgentResponse`, and progress stays optional narration. harness-cli has to add a fallback branch to its formatter.

---

## `ILogger` keeps only `warn`

tags: #mikode-harness #api-surface #observability

**Decision:** `ILogger.error` is removed before `1.0.0`, leaving `warn` as the port's only method. The CLI prints its own failures through `IOutput.printError`, and `ConversationLoop` no longer takes a logger.

**Context:** issue #16, and the reasoning that already removed `log` (see "The harness logs the failures it absorbs and throws the rest"): nothing in `src/` calls `error`, because a failure that ends a run is thrown, not logged. Only the CLI called it, for its own terminal output. After `1.0.0`, removing a method that consumers may call through the exported type is a breaking change, so the decision could not wait.

**Consequences:** a consumer's logger implements a single method. `cli/adapters/logger.ts` is gone, and the CLI uses the factories' default stderr `Logger`. harness-cli has to stop calling `error` through the harness's `ILogger` type.

---

## Stable publication starts at `1.0.0`

tags: #mikode-harness #release #versioning

**Decision:** `@mikode13/harness` is published through the automated path of the [automated npm publication standard](https://github.com/Mikode13/engineering/blob/main/standards/automated-npm-publication.md). `.github/workflows/release.yml` calls `Mikode13/.github`'s reusable release workflow, pinned to `b9403230`, the same revision `@mikode13/tsconfig`'s release caller pins. The source version stays at `0.0.0-development`, and the manually published `0.1.0` is reconciled with a `v0.1.0` tag on `d6771de`.

**Context:** issue #16. npm held `0.1.0` without a `gitHead`, and the repository had no tags. Packing a clean build of `d6771de`, committed four minutes before that publication, reproduces the published tarball byte for byte; the next commit came a day later.

**Consequences:** each pull request's title sets the next version: `fix` is a patch, `feat` a minor, and a breaking marker a major. The stability pull request carries one, so semantic-release advances from `v0.1.0` to `1.0.0`. Everything `src/index.ts` exports is now a public contract. Additions can wait for a consumer: a model narrower such as `isAgentModel` was deferred, because adding it later is a minor release, while removing `ILogger.error` could not wait.

---

## Read the provider APIs through runnable examples before designing the model types

tags: #mikode-harness #api-design #learning

**Decision:** before writing any `src/llm/` type, write reference scripts against the two low-level APIs the adapters will use, one for the OpenAI Responses API and one for the Anthropic Messages API. Each runs a stateless two-turn exchange, one tool round trip, a cancellation and an error chain. A third file sets their request and response shapes side by side, as type aliases re-exported from the SDKs, so the compiler breaks when an SDK changes them. The scripts are a working tool for designing the types and writing the adapters, not part of the harness: they live in a git-ignored `examples/` folder.

**Context:** issue #23 replaces the agent SDKs (Codex's `Thread`, Claude's session) with MiKode-owned calls to the model APIs. The `Agent` seam had been designed against two real engines, and the new `LLMClient` needed the same footing. Without the real shapes, the first questions had no answer: what goes into a call, what an answer is made of, and what "stopped" means.

**Consequences:** several design facts came from the examples, not from guesses:

- **History.** OpenAI's is a flat list of items; Anthropic's alternates messages made of content blocks.
- **Tool arguments.** OpenAI's are a JSON string; Anthropic's arrive already parsed.
- **Usage.** Cached tokens are inside OpenAI's `input_tokens` and outside Anthropic's.
- **Private reasoning.** Both providers return reasoning that can be replayed but not read.
- **Cancellation.** Both SDKs raise `APIUserAbortError` on cancellation, whose `name` is `"Error"`, not `"AbortError"`. `isAbortError` does not recognise it, so an adapter that let it through would turn a cancelled run into a retried one. Each adapter must rethrow the signal's own reason when it is aborted.

`openai` and `@anthropic-ai/sdk` are development dependencies until an adapter imports them, so consumers do not install SDKs the published code never loads.

**Lesson:** design an abstraction over two concrete things by looking at both, side by side, in code that compiles against them. A type alias re-exported from an SDK keeps that reference honest; a hand-copied shape goes stale silently.

---

## The model boundary is stateless; the agent owns the conversation

tags: #mikode-harness #agent-loops #api-design

**Decision:** `LLMClient` has one method, `send(context, signal)`, and keeps nothing between calls. It receives every message it needs each time and returns `{ message, usage, stopReason }`. The model and the system prompt are fixed when a client is built, not passed per call. `LLMAgent` owns a `Conversation` and is the only piece that knows both it and the client. Implementations are named after what distinguishes them — `FakeLLMClient`, and later `OpenAILLMClient` and `ClaudeLLMClient` — rather than `LLMClientImpl`, because there will be several.

**Context:** issue #23. Codex's `Thread` and Claude's `sessionId` were the only memory of a conversation, so it could not be persisted (#29), handed to another provider, or shaped by MiKode. The first draft let the agent push onto a raw `history` array that it then passed to the client. That looked like the agent doing the client's job, and the first instinct was to move the history into the client. What settled it was asking whether the client needs the state to do its job. It does not: both provider APIs accept the full context on every call.

**Alternatives considered:**

- **The client owns the context and appends to it, like a chat session.** Rejected: that recreates the provider session inside MiKode. It also breaks as soon as tools arrive, because between two calls only the agent can decide which tool runs and what its result is.
- **A callback on the client that streams events.** Rejected: mapping the answer to `ProgressEvent` is the agent's job.
- **A read/write permission flag on the model, for agents such as the reviewer that must not touch code.** Rejected: what an agent may do is the set of tools it is given (#25), not a property of the model.

**Consequences:** the loop that turns a stateless model into an agent lives in `LLMAgent`, where the tool loop (slice 4) and compaction will go. `Conversation` is a class, not an interface: it is a domain object with one implementation and no infrastructure to swap, and tests use the real one. `LLMAgent` has no provider adapter and is not registered in the factory yet.

**Lesson:** the component that consumes some state is not necessarily its owner, just as an HTTP client reads a request body without owning it. Keep the component that calls the network a function of its inputs, and give the state to whoever makes decisions between calls.

---

## Context, conversation and workflow artifacts are three different things

tags: #mikode-harness #agent-loops #multi-agent

**Decision:** three concepts, three owners:

- **The context** is what one call sends, built fresh for that call.
- **The conversation** is everything one agent remembers across its runs. `Conversation` owns it and derives the context with `getContext()`.
- **Workflow artifacts** — the plan, the executor's result, the verdict — cross from one role to the next as prompts. The orchestrator owns them.

`Message` belongs to `src/llm/`. `Conversation` and `LLMClient` both depend on it, and neither knows the other.

**Context:** the question was whether the planner's history should reach the executor, and the executor's the reviewer. It should not. A role that received another agent's conversation would inherit its reasoning, its abandoned attempts and its system prompt. Encrypted reasoning items are also useless to a different provider. The orchestrator already passes each role's result as the next role's prompt; that is the right channel. A separate confusion came from a type named `ConversationMessage`: it made the client look as if it knew about the conversation, when it only knew the message type.

**Alternatives considered:** one conversation shared by every role — rejected for the reasons above. An `info` role in the history for harness notes — rejected: the provider APIs know only user and assistant turns, and a harness note that the model must see is a user message.

**Consequences:** today the context equals the conversation, which is why the two looked like one thing. They diverge with compaction. When `MaxContextError` is handled, the conversation will keep every message plus compaction marks (`{ upTo, summary }`), and `getContext()` will return the latest summary as a user message followed by the messages after it. A compaction cut must not separate a tool call from its result, or both APIs reject the context. Neither the agent nor the client changes when that lands.

**Lesson:** a type two objects share is not a dependency between them — name a type for what it is, not for who uses it. And keep "what this call sends" apart from "what this agent remembers" even while they are equal: the moment they diverge is the moment the design is tested.

---

## A message is a role and a list of parts, and the whole context is sent on every call

tags: #mikode-harness #api-design #data-modelling

**Decision:** `Message` is `{ role: 'user' | 'assistant', content: MessagePart[] }`, and `MessagePart` is a discriminated union, `text` or `reasoning` today. The response's message is typed `Message & { role: 'assistant' }`, so the compiler checks the role instead of a comment. Every call sends the whole context, and `Conversation` stores it as a plain array.

**Context:** a user prompt is always one text part today, which made the array look like overhead. It is not. An assistant turn routinely holds several parts: reasoning, then text, then two parallel tool calls. Tool results arrive as parts of a user message in Anthropic's API, one per parallel call. Resending everything looked expensive and hard to maintain. Two things answer that. Both providers cache the unchanged prefix of the context, billed as `readCacheTokens`. And compaction bounds the size once it no longer fits.

**Alternatives considered:**

- **A single string as the user's content.** Rejected: the type would change when tools arrive.
- **A linked list or a queue for the conversation, since it only grows at the end.** Rejected. `push` on an array is already O(1) amortised. Every call serialises the whole context to JSON anyway, which is O(n) whatever the structure. A linked list is slower to walk and cannot be serialised for persistence. The cost of a call is tokens and network time, not the data structure.
- **Letting the provider keep the history (`previous_response_id`).** Rejected: that is the provider session #23 moves away from.

**Consequences:** slice 4 adds tool-call and tool-result parts to the union without changing `Message`. The conversation is append-only, so nothing in it is ever edited.

**Lesson:** model the data for the second case you already know is coming, when the cost is one pair of brackets. Before optimising a data structure, find where the time actually goes.

---

## Record an exchange only after the call completed, and keep copies at the boundary

tags: #mikode-harness #agent-loops #failure-handling

partially superseded by: "A run cut by the output limit stays in the conversation" (below) — a run whose answer stops at the output limit is recorded, though it fails.

**Decision:** `LLMAgent` sends the stored context plus the new prompt without touching the conversation. Only after a completed answer does it call `Conversation.addExchange(prompt, answer)`, which stores both together. `Conversation` deep-copies every message it takes in and every context it hands out. The agent sends the prompt as a copy, so the prompt it records is the one it built.

**Context:** the first version appended the prompt before calling the model. When `send` fails with a `RecoverableError`, `RetryingAgent` runs the same prompt again, so the conversation would hold it twice. The same happened after a refusal, a truncation or a cancellation. A review of PR #38 then found that `getContext()` copied only the array: a client that edited the messages it was sent would silently rewrite the stored history. A test with such a client also found that the prompt reached the client as the same object the agent recorded afterwards.

**Consequences:** a failed call leaves no trace in the conversation, which is what makes `RetryingAgent` safe around `LLMAgent`. For the same reason `createLLMAgent` retries with the original prompt alone (`noteFailures: false`): the note `RetryingAgent` adds for provider sessions would be recorded as the user's message and resent on every later turn, about a failure the model never saw. Copies cost microseconds per call, against a model call measured in seconds. `FakeLLMClient` also records copies, so a test cannot be fooled by later mutation.

**Lesson:** commit state after the operation succeeds, not before: a retry decorator turns every half-recorded failure into a duplicate. A shallow copy protects nothing when the elements are mutable objects.

---

## Stop reasons belong to the model; what they mean for the run belongs to the agent

tags: #mikode-harness #failure-handling #api-design

**Decision:** `StopReason` is `'completed' | 'truncated' | 'refused'`. `truncated` means the output limit only. The client reports why the model stopped, and the agent decides what that means: today both `truncated` and `refused` end the run with an `UnrecoverableError` whose cause names the reason. A context that no longer fits is not a stop reason but a domain error, `MaxContextError`, which extends `UnrecoverableError` so the classifiers keep it as it is. The agent will catch it to compact. Callback failures are classified with `classifyHostFailure`, because the model has already answered and a replay could repeat side effects.

**Context:** the first list had five outcomes: completed, truncated, refused, unrecoverable error and aborted. An error and a cancellation are not ways a model stops. They already have their channels, a rejected promise and an `AbortError`, so they left the type. A context overflow looked like a truncation at first. It is a different problem with a different fix: truncation needs more output room, overflow needs a shorter context.

**Consequences:** the adapters inherit these rules. Quota exhaustion (OpenAI's `insufficient_quota`) will be an `UnrecoverableError`, because retrying cannot add credit; a 429 rate limit stays recoverable. `MaxContextError` is defined but not thrown yet. Each adapter must also rethrow the signal's reason on cancellation, as the examples showed.

**Lesson:** let the layer that observes something report it, and the layer that has the context decide what it means. A result type that mixes outcomes with failures makes every caller handle both twice.

---

## Turn boundaries belong to the consumer, and the model does not stream yet

tags: #mikode-harness #progress-events #agent-loops

**Decision:** `LLMAgent` emits no `turnStarted` or `turnEnded`. It narrates each part of the answer as `reasoning` or `agentMessage`, and answers with the text parts alone. `LLMClient.send` returns the whole answer at once; there is no streaming method.

**Context:** the agent first emitted turn events around its call. Codex and Claude never did: `ConversationLoop` emits them around `run()`, and the CLI starts and stops its spinner on them. An agent emitting its own would stop the spinner halfway through an orchestrator run, once per role. Without streaming, a run makes one call and narrates everything when the answer arrives, which felt like the synchronous design #23 was meant to leave. It is only synchronous because there are no tools yet.

**Consequences:** with tools, a run becomes a loop of calls with tool execution in between, and the callback narrates each step as it happens. The CLI shows a spinner and then the message, which is all it needs today. A `stream()` method can be added when a consumer needs text as it is generated.

**Lesson:** before adding an event, check who already emits it. A progress channel shared by nested agents needs one owner for each boundary.

---

## `Tokens` counts usage by billing category; pricing is out of scope

tags: #mikode-harness #api-surface #observability

**Decision:** `AgentResponse` carries `tokens: Tokens` instead of `inputTokens` and `outputTokens`. `Tokens` has four fields that never overlap: `inputTokens`, `readCacheTokens`, `writtenCacheTokens` and `outputTokens`. `inputTokens` counts prompt tokens neither read from nor written to the cache. `Tokens` lives in `src/shared/` because the agent and the model boundary speak it alike, and it is exported. They are counts, not a cost: the harness does not promise that a run can be priced from them.

**Context:** the old pair was never defined precisely, and cached input is billed separately from fresh input. The fields are defined by billing category rather than by where the tokens come from. The same `AGENTS.md` or skill text is written to the cache on one call and read from it on the next. Providers also disagree on their own counter: Claude's `input_tokens` excludes the cache counters, while Codex's already contains `cached_input_tokens` and `cache_write_input_tokens`. Copying each as-is would have counted Codex's cached tokens twice.

**Alternatives considered:** a pricing guarantee, which the first version of this entry promised. A review of PR #38 showed why it could not hold:

- **Mixed cache lifetimes.** Anthropic bills 5-minute and 1-hour cache writes at different rates, and both can appear in one response.
- **Mixed models.** The default orchestrator mixes `gpt-5.6-sol`, `gpt-5.6-luna` and `opus`, and summing their counts loses which model spent what.

Keeping the promise would mean per-model usage records, split cache lifetimes, and price tables kept current against every provider. That is worth doing only once there is somewhere to store and use the data. It was dropped rather than half-built.

**Consequences:** a breaking change to `AgentResponse`, so it ships with a breaking marker. `CodexAgent` subtracts both cache counters from `input_tokens`, `OrchestratorAgent` sums all four per run, and the CLI prints all four. Every future adapter converts to the same meaning, including the OpenAI Responses API, which also reports cached tokens inside `input_tokens`.

**Lesson:** when two providers use the same field name, check that they mean the same thing before mapping them. And document what a contract guarantees, not what it might enable: an unkept promise in a public type is a bug report waiting to happen.

---

## The OpenAI client replays text only, and classifies OpenAI's failures itself

tags: #mikode-harness #provider-integration #error-handling

**Decision:** `OpenAILLMClient` sends each message as its text parts joined into one string and leaves reasoning parts out of the request. It asks for reasoning summaries and turns them into `reasoning` parts, but does not request `encrypted_content`. Before the shared classifier sees a failure, it maps OpenAI's own: `context_length_exceeded` becomes `MaxContextError`, and an exhausted quota or spend limit (`insufficient_quota`, `credit_balance_exhausted`, `project_spend_limit_exceeded`) or a 400, 401, 403, 404 or 422 becomes `UnrecoverableError`. A rate limit, a 5xx or a network failure stays recoverable. A response that comes back `failed` is classified by its own code the same way: `server_error` and `rate_limit_exceeded` are recoverable, anything else is not.

**Context:** with `store: false`, OpenAI can replay reasoning only from the encrypted item it returned, and a `Message` has nowhere to keep it. A summary sent back as text would be a different input, not the model's reasoning. `classifyProviderFailure` treats any unclassified failure as recoverable, so without the adapter's mapping a wrong API key or an exhausted quota would be retried to exhaustion. The SDK's abort error is named `Error`, so the client rethrows the signal's reason instead.

**Alternatives considered:** keeping `encrypted_content` in the message — deferred to the provider-state slice of #23, since done in "Both clients offer tools in strict mode, and each replays only its own reasoning", which must decide where state one provider can read and another cannot lives. Making `Message` a class that renders itself for a provider — rejected: the domain would learn every provider's format, and `structuredClone`, which the conversation relies on, drops a class's prototype.

A response without usage is reported as missing, not as zero: zeros would present a call that may have been billed as free. See "Every token a run spends travels with its end" for what the agent does with it.

**Consequences:** a reasoning model starts each turn without its earlier reasoning, which costs some quality on multi-turn work until provider state exists. Unknown output items are logged and left out, which is correct while no tools are sent. `openai` moves to `dependencies`.

---

## The Claude client follows the OpenAI client's rules, and the model contract held

tags: #mikode-harness #provider-integration #error-handling #agent-loops

partially superseded by: "Providers are named after the company, and both paths share their names" (below) — the provider is now `'anthropic'`, and the client takes the Agent SDK's aliases.

partially superseded by: "A Claude answer is streamed, so it can be 64,000 tokens long" (below) — `max_tokens` is 64,000.

**Decision:** `ClaudeLLMClient` is the second `LLMClient`, on the Anthropic Messages API, and `createLLMAgent` takes a provider, `'claude'` or `'openai'`, like `createAgent`. It follows the rules the OpenAI client set:

- **Text only is replayed.** Summarized thinking becomes a `reasoning` part and never goes back; redacted thinking is dropped silently. The system prompt goes in the API's `system` field.
- **Its own model list.** It accepts the Messages API's model IDs (`claude-opus-5-5`, `claude-fable-5-1`, `claude-sonnet-5`), not the Agent SDK's aliases such as `opus`, which the API answers with a 404. The list lives in the client, so `src/llm` does not depend on the engine it is meant to replace.
- **Stop reasons.** `end_turn` is `completed`, `max_tokens` is `truncated` and `refusal` is `refused`. `model_context_window_exceeded` becomes `MaxContextError`, because the agent must compact. `tool_use`, `pause_turn` and `stop_sequence` need tools, server tools or stop sequences that the client never sends, so they are an `UnrecoverableError` carrying the call's tokens. `tool_use` became `completed` once the client offered tools; see "Both clients offer tools in strict mode, and each replays only its own reasoning".
- **Usage.** Anthropic counts cache reads and writes apart from `input_tokens`, the reverse of OpenAI, so the fields map one to one. A missing cache count is zero, and zero output is still a reported count.
- **Failures.** A 400 whose message says the prompt is too long becomes `MaxContextError`, because Anthropic gives it no code of its own. A `billing_error`, `authentication_error` or `permission_error`, or a 400, 401, 403, 404, 413 or 422, is an `UnrecoverableError`. A rate limit, an overload (529), a 5xx or a network failure stays recoverable.
- **Prompt caching is requested.** Anthropic caches only when asked, unlike OpenAI, so every call sets a top-level `cache_control`, which marks the last block. The next call reads everything before it from the cache: in a real two-call test the second call read 10,425 tokens from the cache and paid for 2 uncached. Without it, a conversation resent in full would bill every earlier turn again at the full input rate.
- **Failures raised before sending are unrecoverable.** The SDK resolves credentials lazily, so a missing `ANTHROPIC_API_KEY` does not fail `new Anthropic()`, as a missing OpenAI key does, but the first call, with a plain `Error`. That error, and any `AnthropicError` that is not an `APIError`, becomes an `UnrecoverableError` instead of being retried.
- **A fixed `max_tokens` of 16,000.** The API requires it and adaptive thinking spends from it. Above roughly 21,000 the SDK refuses a request that is not streamed.

**Context:** a second provider was the test of whether `LLMClient`, `Message`, `StopReason` and `Tokens` were shaped after OpenAI. None of them changed: every Anthropic difference — the separate system prompt, the stop reasons, the cache accounting — fitted inside the adapter. Not replaying thinking is safe for the same reason as on OpenAI: Anthropic documents earlier thinking blocks as needed only to continue a turn that called a tool, and no tools are sent yet. A later call against the real API showed that even such a turn is accepted without them; see "The agent runs a tool call; the model only asks for it". A two-turn call against the real API kept the conversation across turns, and a harder prompt returned its thinking as a `reasoning` part. With two clients, a conversation started on one provider now continues on the other in either direction, carrying its text and leaving each provider's reasoning behind; an offline test covers both directions, and a Claude-to-OpenAI run against the real APIs answered from the handed-over messages alone.

**Alternatives considered:** reusing `claudeModels` from the Agent SDK engine and translating aliases to IDs — rejected: it couples the new path to the engine it replaces, and an alias names a different model whenever Anthropic moves it. `max_tokens` as a constructor option — deferred until a caller needs to vary it. Treating a rate limit as unrecoverable — rejected: a 429 is transient, and on Anthropic an empty balance arrives as `billing_error`, not as a rate limit.

**Consequences:** a cache write costs more than plain input, so a conversation of a single call pays a little extra for a cache it never reads; a prefix below the model's minimum is not cached and costs nothing extra. `createLLMAgent('claude')` builds without credentials, and the first run reports them missing. `@anthropic-ai/sdk` moves from `devDependencies` to `dependencies`, because the published package now imports it. Replaying thinking blocks with their `signature` within a tool-using turn is part of the provider-state slice of #23, since done in "Both clients offer tools in strict mode, and each replays only its own reasoning". `createLLMAgent` changes signature, which is internal and not exported.

---

## Every token a run spends travels with its end

tags: #mikode-harness #api-surface #observability #error-handling

**Decision:** `Agent.run` resolves to an `AgentResponse` or rejects; it no longer resolves to `undefined`. A run that produced no text answers `{ response: '', tokens }`. `RecoverableError` and `UnrecoverableError` gain an optional `tokens`: what the run spent before it failed. Each engine attaches the usage it knows to its failures, `RetryingAgent` adds its failed attempts to the response or error that ends the run, and `OrchestratorAgent` adds every earlier role to any error that leaves the run. `AgentResponse.tokens` becomes optional: missing means some call in the run completed without reporting usage, which is not the same as zero. On a failure, `tokens` alone cannot tell a call the provider answered without usage from one that never got an answer, so the errors also carry `usageUnreported`. The engine sets it when it received an answer without usage, such as a failed OpenAI response without usage or a Codex turn that failed after producing items. Any total that includes it becomes unknown, while a dropped connection still adds nothing and the tokens around it keep counting. `duration` is the wall clock of whichever layer returns it: every engine measures from the start of `run()`, and `RetryingAgent` and `OrchestratorAgent` measure their own run instead of passing on the last attempt or summing roles.

**Context:** measuring what the direct API path would cost exposed that tokens only travelled when a run ended in an `AgentResponse`. A `truncated` or `refused` LLM answer, the failed attempts before a successful retry, a Codex turn that only edited files, and every role of an orchestrator run that failed after three rounds were billed and reported nowhere. `undefined` could not carry anything, and it meant two different things: no text, and no usage.

**Alternatives considered:**

- **Throwing when usage is missing.** A Codex executor turn that already edited files would be retried only because its accounting was missing, so the work is kept and the tokens are marked unknown instead.
- **A usage `ProgressEvent`.** Consumers may ignore event types they do not know, and an accurate total is information a consumer needs to be correct.
- **Treating every failure without tokens as unknown.** It would be honest without a new field, but a single dropped connection or rate limit before a successful retry would erase an otherwise complete count. Only the engine knows whether the provider answered, so it marks that case instead.
- **A partial total with an `incomplete` flag.** It keeps the known counts, but adds a field to a public type for what is, in practice, a provider bug. A total that is either complete or missing is simpler, and the warning logged where the usage went missing says which call it was.
- **Keeping `undefined` and adding tokens to errors only.** Cheaper, but a run without text would still lose its usage. The break costs nothing extra: the integration branch already reaches `main` with a breaking change.

**Consequences:** a breaking change to the `Agent` contract and to `AgentResponse`. Consumers test `response` for emptiness instead of the result for `undefined`, and read `error.tokens` to account for a failed run. `ClaudeAgent` no longer takes `duration` from the SDK's `duration_ms`, so the three engines measure the same thing, including process start-up. A cancelled run still loses its tokens, because an `AbortError` must propagate unchanged.

**Lesson:** a result type that can be absent can carry nothing. When every outcome of a call costs money, every outcome has to be able to report it.

---

## The provider SDKs keep their transport retries under `RetryingAgent`

tags: #mikode-harness #provider-integration #error-handling

**Decision:** `OpenAILLMClient` and `ClaudeLLMClient` build their SDK clients with the default retry policy, and `createLLMAgent` still wraps the agent in `RetryingAgent`. Each layer does a different job:

- **The SDK** retries transport failures: dropped connections, 429s and 5xx responses. It backs off exponentially and honours `Retry-After`.
- **`RetryingAgent`** retries what the SDK cannot see: an OpenAI response that arrives as HTTP 200 with `status: 'failed'` and a transient code, and any other failure the client classified as recoverable.

**Context:** an AI review of #36 pointed out that the two layers stack. A persistent transient failure can make up to nine requests: three agent attempts, each with the SDK's own retries. The retries the SDK absorbs are not logged, contrary to "log what you absorb". The SDK logs them at `info`, the same level it uses for every successful response, so they could only be picked out by matching the message text.

**Alternatives considered:** turning the SDK's retries off (`maxRetries: 0`), so `RetryingAgent` owns every retry and logs it. Rejected for now: `RetryingAgent` retries immediately, without backoff or `Retry-After`, so a rate limit would use up its three attempts at once and end the run as `UnrecoverableError`.

**Consequences:** a stateless call has no side effects and a failed HTTP request is not billed, so nine requests cost time but no tokens. The Anthropic SDK retries the same way, two retries with backoff and `Retry-After` by default, so `ClaudeLLMClient` stacks exactly as the OpenAI client does. The SDK's retries stay invisible to the logger. The follow-up is to give `RetryingAgent` a backoff that honours a provider's retry hint, and then turn the SDK's retries off so one layer owns and logs them all.

---

## `#src/*` is a Node subpath import, not a `tsconfig` path alias

tags: #mikode-harness #typescript #build #module-resolution

**Decision:** imports inside the package can use `#src/*` instead of deep relative paths. It is declared in the `imports` field of `package.json`, written without an extension, and resolved by condition: `mikode-harness-source` points it at `src/*.ts`, and the default points it at `dist/*.js`. Every `tsconfig` sets that condition in `customConditions`, `pnpm run dev` passes it to Node, and Vitest mirrors it with a resolve alias.

**Context:** `@` aliases such as `@/` are `tsconfig` `paths` or bundler aliases. `tsc` does not rewrite them when it emits, so a library built with `tsc` would publish `dist/` files importing paths Node cannot resolve. Node reserves `#` for package-internal specifiers precisely so they cannot collide with package names, including scoped ones like `@mikode13/harness`. A packed tarball was imported from outside the repository to verify both the runtime and the published declaration files.

**Consequences:** running source with plain `node` silently falls back to `dist/` and can load a stale build, so any new entry point that executes `src/` directly must pass the condition. The condition name is private on purpose: a shared name such as `development` is enabled by Vite and other tools in consumer projects, which would resolve to `.ts` files the tarball does not contain. Imports that cross a module boundary were migrated in the same pull request, which changes no behaviour; imports within one module stay relative.

The published declaration files contain `#src/...` too, so TypeScript consumers need `moduleResolution` `node16`, `nodenext` or `bundler`: the legacy `node10` resolution cannot read the `imports` field, and under `skipLibCheck` the affected types silently become `any`. The review of #37 caught it with a probe the original prototype had not run. It was accepted rather than avoided: the only known consumer, `harness-cli`, uses `nodenext` through `@mikode13/tsconfig/node` like every MiKode project, and the package is opinionated about its toolchain. The README states the requirement.

**Lesson:** an import alias in a published library is part of what ships. Choose the mechanism the runtime resolves, not the one the compiler understands, and prove it from the tarball rather than from the repository.

---

## The agent runs a tool call; the model only asks for it

tags: #mikode-harness #agent-loops #tool-use #error-handling

partially superseded by: "A run cut by the output limit stays in the conversation" (below) — such a run is recorded, though it fails.

partially superseded by: "An agent is offered to another agent as a tool, and works inside its run" (below) — the calls of `agentAsTool` tools next to each other in one answer run at once; every other call still runs alone, in order.

**Decision:** `LLMAgent` runs its own tool loop. The model receives the definitions of the agent's tools and may answer with calls; the agent runs them and calls the model again with their results, until an answer calls no tool. The rules:

- **A call is a part; results travel in a `tool` message.** An answer's `toolCall` parts sit in the assistant message beside its text and reasoning. The step's results go back together as `toolResult` parts in one message with the role `tool`, never flattened into text. Each part carries a string id that pairs a result with its call.
- **The domain `Tool` knows no validation library.** A `Tool` is a name, a description, a JSON Schema as plain data, and `execute(input: unknown, signal)`. The input is unknown because the model can send anything; validating it belongs to the tool. A client receives only the `ToolDefinition`, never `execute`, so it cannot run a tool.
- **Tools belong to the agent, not to a run.** They are given to the constructor. A name used twice is an `InvalidAgentConfigError`, because the model calls tools by name and a second one could never run.
- **The model decides when the run ends.** The loop ends on an answer with no `toolCall` part. The `StopReason` still only says whether the answer is whole: Anthropic stops with `tool_use`, but OpenAI reports `completed` beside its calls, so only the content says the same thing on both.
- **Calls run one at a time, in order.**
- **A tool's failure goes back to the model.** A missing tool, a tool that throws and, through it, invalid input become a `toolResult` with `isError`, and the run continues. A cancellation escapes as it is, even when the tool turned it into another error: the signal decides, not the error. A cancelled run neither starts nor announces another call, even when the one before ignored the signal.
- **`maxSteps` counts calls to the model**, 25 by default, and must be a positive integer. A run still calling tools after the last one fails with `UnrecoverableError` carrying its tokens, without running that step's calls, whose results no call would receive.
- **A run is recorded whole, only once it succeeds.** The conversation takes the prompt, every answer and every tool result together, so a failed run leaves no tool call without its result.
- **A failure after a tool ran is not retried.** Once a call has reached an existing tool, a `RecoverableError` becomes `UnrecoverableError`, because `RetryingAgent` would run the prompt again and repeat the tool's effects. A call to a missing tool does not count: nothing ran that a retry could repeat.
- **Tokens are summed over the run's calls** with `addTokens`. One call without usage leaves the total unknown, and a failure carries what the earlier calls spent.
- **`ProgressEvent` gains `{ type: 'tool', id, name, status }`**, emitted as each call starts (`in_progress`) and as it ends (`completed` or `error`). A call is announced only when its turn comes, so a consumer never shows a call as running while another one runs, or a call the run never starts, such as those of the last step. The status is a closed union, unlike `mcpTool`'s string, so a consumer can switch on it exhaustively; a new status is therefore a breaking change. The `id` is the call's, so a consumer can pair the two events even when one step calls the same tool twice.

**Context:** under the Agent SDK engines the SDK runs the tools inside its own runtime, and the harness sees only their events. #23 moves the loop into MiKode, so the harness decides what runs, in what order, and what a failure means. The shapes were checked against both APIs with a real tool round trip before designing the types. Claude answers with thinking, text and every `tool_use` block in one assistant message and takes every `tool_result` in one user message. OpenAI returns flat output items: a `function_call` carries its arguments as a JSON string and pairs with its result by `call_id`. Both models asked for several calls in one answer. The same run corrected an assumption recorded with the Claude client: Anthropic accepted a tool turn whose earlier thinking was left out, so replaying thinking improves continuity but does not block tools.

**Alternatives considered:**

- **Results in a `user` message**, Anthropic's shape. Rejected: the conversation would no longer tell a person's prompt from a tool's output, which compaction and session persistence (#29) need to know. The Claude client can still send them as a user message.
- **A Zod schema in the domain `Tool`.** Rejected: it ties the domain to a validation library and describes the input twice. A later infrastructure helper can build a `Tool` from a Zod schema, deriving the JSON Schema and validating inside `execute`.
- **Tools per run.** Rejected: it would change the `Agent` contract, and Anthropic caches the tools before the system prompt and the messages, so tools that change between calls would invalidate the whole cached prefix.
- **Running a step's calls in parallel.** Deferred: it is faster for independent reads, but it interleaves effects and narration, and approving calls one by one (#43) needs them in order.
- **Ending the run on a missing tool or a tool failure.** Rejected: the model can correct itself from an error result, and ending the run would waste every step before it.

**Consequences:** `LLMClient.send` takes `{ context, tools }`, which is internal. Neither client offers tools yet (until "Both clients offer tools in strict mode, and each replays only its own reasoning"): both reject a request that carries any, instead of letting an agent believe the model saw them, and leave `tool` messages out of the context until they map them for their provider. `ProgressEvent` gains a type, a minor change; the CLI prints it. A run that already ran a tool is not retried even after a transient failure, but the SDKs' own transport retries still absorb those inside a call.

---

## Both clients offer tools in strict mode, and each replays only its own reasoning

tags: #mikode-harness #provider-integration #tool-use #agent-loops

**Decision:** both `LLMClient`s map the tool loop to their provider in both directions, and send back the reasoning their provider needs beside its calls. The rules:

- **Calls and results.** Claude's `tool_use` becomes a `toolCall` and a `tool` message becomes one user turn of `tool_result` blocks with `is_error`. OpenAI's `function_call` becomes a `toolCall` whose id is the `call_id`, and each result a `function_call_output` paired by it. Claude's `tool_use` stop reason is `completed`: the answer is whole, and whether to run the calls is the agent's decision.
- **Strict mode on both providers.** Every tool is offered with `strict: true`, so the model's input always parses and matches the schema. Anthropic made strict tool use generally available, so the same rule holds on both clients.
- **Arguments that do not parse reach the tool as the raw string.** Strict mode makes it rare, and a response cut mid-call already ends as `truncated`. Failing the mapping would make the run unrecoverable; the tool's rejection lets the model correct itself instead. The string goes back to OpenAI as the model wrote it. Claude, which rejects a `tool_use` whose input is not an object, receives such a call after a handoff with an empty input, beside the error result that already says it failed.
- **OpenAI's failed results are marked in their text.** `function_call_output` has no error flag and OpenAI leaves the format to the caller, so a failed result goes as its output after the prefix `The tool call failed:`, and a successful one goes as it is. Only the request carries the marker: the conversation keeps the output as the tool gave it, with `isError`, and Claude receives that flag as `is_error`.
- **Provider data is a part of its own.** A `providerData` part holds a block only its client can read back, whole: Claude's thinking with its `signature`, a `redacted_thinking` block, or OpenAI's reasoning item with its `encrypted_content`, which the client now requests through `include`. Its `source` is a plain string each client sets to its own label, and a client sends back only parts carrying its label. A `reasoning` part stays the readable summary, for narration; it is no longer what gets replayed. The agent never narrates provider data.

**Context:** OpenAI documents that reasoning items returned with tool calls must be passed back with their outputs, so shipping tools without replay would have released a loop that loses its reasoning between the steps of one run. Anthropic accepted a tool turn without its thinking, but replaying it keeps the model's continuity. A run against both real APIs confirmed the design: each provider accepted its own signed or encrypted reasoning sent back before its parallel calls, a failing tool came back as an error result both models read, a second run continued the same conversation, and each conversation, tool calls included, continued on the other provider without its reasoning. OpenAI accepted the `function_call` items without their own `id`, sent only with `call_id`.

**Alternatives considered:**

- **Sending OpenAI's results unmarked**, as first decided. Rejected in review: a failure and a success with the same output, such as `42`, reached the model identical.
- **Envelopes for OpenAI results**, such as `{"error": ...}`. Wrapping only errors is no less ambiguous than a prefix, because a tool can return that JSON as a success. Wrapping every result escapes file contents into one JSON string, which costs tokens and reads worse once repository tools return code (#25). The prefix leaves one residual ambiguity, a successful output that begins with the same words, which is far less likely.
- **Non-strict tools.** They accept any JSON Schema, but the model can then send input that does not match or does not parse. Strict mode costs a subset of JSON Schema instead; see the constraint in `architecture.md`.
- **Replaying reasoning after the release.** Rejected: the release would ship a tool loop that OpenAI documents as needing it, and the integration branch keeps the pull requests small anyway.
- **A `provider` union such as `'claude' | 'openai'`.** Rejected: the domain would grow with every provider, and no other domain type names one. The domain gives `source` no meaning.
- **An opaque field on the reasoning part.** Rejected: redacted thinking has no text, and a provider's block would be split from nothing but its summary. A part of its own keeps the whole block, in the order the provider returned it, which both APIs require before the calls.
- **Keeping the provider state in the client.** Rejected: the client is stateless, and recreating it would lose the state, which #23 forbids.

**Consequences:** the conversation stores thinking twice, as its summary and inside its block. A schema outside strict mode fails every request with a 400. Claude also allows at most 20 strict tools per request. The provider-state question #23 left open is answered: continuation state lives beside the canonical parts, as parts of its own, and is dropped when a conversation changes provider. Compaction can drop `providerData` first, since only one provider can read it.

---

## `.gitignore` is the boundary of what an agent reads, and ripgrep never receives a path from the model

tags: #mikode-harness #tool-use #security #provider-integration

**Decision:** the read-only repository tools of the first slice of #25 (`listFiles`, `searchText`, `readFile`) see only what `.gitignore` does not ignore, inside one fixed root. The rules, agreed before the implementation:

- **An ignored file does not exist for the agent.** It is not listed, searched or read, and neither is a path outside the root, even through a symlink. The three operations share that boundary behind one port, `Workspace`.
- **ripgrep first, shipped with the package; git as the fallback.** `@vscode/ripgrep` is a runtime dependency, so every install carries a pinned `rg` for its platform. git covers a platform without a published binary or an install without optional dependencies. With neither available the tool fails with an error; it never falls back to plain `grep`, which knows nothing of `.gitignore`.
- **ripgrep never receives a path or a glob the model wrote.** It always runs from the root with no path argument, and the scope the model asked for is applied to its output as it arrives, before anything is stored. Narrowing a search therefore makes it lighter, which keeps honest the advice to narrow it.
- **The fallback sees no more than ripgrep.** git keeps tracking a file committed before `.gitignore` named it, and `git grep` searches it; ripgrep hides it. The git implementation removes those files too, so a `.env` committed by mistake and ignored later stays hidden on both. Both write every path with `/`, ripgrep through `--path-separator /` on Windows. ripgrep also reads its own `.ignore` and `.rgignore`, which outrank `.gitignore`: a `!.env` line in either would show the secret, so it runs with `--no-ignore-dot` and only git's ignore sources count. A folder the user cannot read is skipped by both, git with a warning and ripgrep with exit code 2, and the rest of the answer stands; a program stopped by a signal from outside fails the operation, because what it printed is not the whole answer.
- **Patterns are regular expressions**, with case-insensitivity as its own option. The git fallback uses `-P`, because POSIX extended syntax has no `\d`.
- **Results are bounded and say so.** A result carries what fits, the total and whether it was cut. Counting the total means letting the search finish, so an operation stops after 30 seconds and fails with an error asking for a narrower query, instead of reporting a false total. The time limit is not a cancellation: the model reads it as an error result, and only the run's own signal cancels the run. git's Perl engine can backtrack without end on a pathological pattern, which is what the limit is for. The parser also pins the git settings that change its output, `grep.column` and `grep.fullName`, as ripgrep's `--no-config` does for ripgrep.

**Context:** a tool result is sent to the provider, so a `readFile` of `.env` would hand the API keys to OpenAI or Anthropic inside a tool result. The repository already ignores `.env` and `node_modules`, which makes `.gitignore` a boundary that needs no configuration. Both programs were then run against a scratch repository holding an ignored `.env` and an ignored `node_modules`:

| Search for the secret             | ripgrep             | git     |
| --------------------------------- | ------------------- | ------- |
| No scope                          | only tracked source | same    |
| Scoped to the path `.env`         | returns the secret  | nothing |
| Scoped to the path `node_modules` | searches inside it  | nothing |
| Scoped with the glob `.env`       | returns the secret  | n/a     |

ripgrep stops applying ignore rules to a path or glob given explicitly, and that scope is exactly what the model writes. `git grep --untracked` and `git ls-files --exclude-standard` keep applying them. ripgrep also skips hidden files and, outside a git repository, ignores `.gitignore` unless told otherwise, so it runs with `--hidden --no-require-git` to see what git sees. On the machine this was tested on, ripgrep was not installed for a spawned process: the `rg` in the terminal is a shell function. That is why it ships with the package.

The three programs were then timed, best of several runs on a 10-core Mac, with ripgrep 15 from `@vscode/ripgrep`:

| Search                                          | `grep -r`          | `git grep` | ripgrep |
| ----------------------------------------------- | ------------------ | ---------- | ------- |
| A literal, 25,915 files and 786 MB              | 2.53 s             | 0.94 s     | 0.72 s  |
| A regular expression, same tree                 | 2.95 s             | 1.00 s     | 0.75 s  |
| Listing the same tree (`find` for `grep`)       | 0.22 s             | —          | 0.07 s  |
| A literal in this repository, as an agent would | 3,250 ms, 45 lines | 23 ms      | 10 ms   |

Against plain `grep` ripgrep wins by far, and the 22 extra lines are `node_modules` and `.git`. Against `git grep` the gap is about a quarter, which an agent waiting seconds for a model does not notice. The dependency is therefore not bought for speed today: it buys a pinned version that behaves the same on every machine, search outside a git repository, `--json` output instead of colon-separated text, and a preferred implementation CI can test. The speed gap grows with the repository. When spawned without a path, ripgrep searches its standard input if that is a pipe, so it must be spawned with standard input ignored.

**Alternatives considered:**

- **A deny list of secret file names**, alone or beside `.gitignore`. Rejected for now: it is never complete, and alone it leaves `node_modules` and build output visible. It remains the answer if a secret ever lives in a tracked file.
- **git first, or git alone, with no new dependency.** It enforces the boundary by itself, needs nothing installed and measured close to ripgrep. Rejected for the pinned behaviour and the work outside git listed above, and for the margin ripgrep gains on large repositories; the cost is that the harness, not the program, enforces the boundary.
- **ripgrep only when the host has it.** No dependency, but the preferred path would not run on the machine the harness is developed on, nor in CI.
- **Passing the model's scope to ripgrep after validating it.** Rejected: every validation is a second implementation of `.gitignore`, and one mistake leaks a secret. Filtering results costs nothing, because ripgrep searches a whole repository in milliseconds.
- **Literal patterns only.** They behave the same on both programs, but cannot express a word boundary or an alternative, which is most of what a code search needs.

**Consequences:** #25 lists optional binaries as runtime dependencies among its non-goals; this is a deliberate exception. Every install grows by 4.5 to 5.7 MB, depending on the platform, including for consumers that only use the Agent SDK engines; the binary arrives as an optional dependency per platform, with no install script, which pnpm would block. A secret that is not ignored is visible to the agent, so `.gitignore` is now a security control as well as a convenience. Scoping a ripgrep search saves no work, only output. The two implementations must be tested against the same boundary cases: an ignored file, an ignored directory, a glob naming an ignored file, a path above the root and a symlink out of it.

**Lesson:** a tool's safe default can stop applying the moment an argument is explicit. When the argument comes from a model, test the explicit case against the real program before trusting the default.

---

## Providers are named after the company, and both paths share their names

tags: #mikode-harness #provider-integration #public-api

partially superseded by: "Claude's aliases name the 5.5 models on both paths, and Haiku executes on Anthropic" (below) — `sonnet` and `haiku` now pin `claude-sonnet-5-5` and `claude-haiku-5-5`, Haiku takes an effort, and the Agent SDK is sent the pinned ID instead of resolving the alias itself.

**Decision:** `AgentProvider` is `'anthropic' | 'openai'`, for `createAgent`, `createOrchestrator` and `createLLMAgent` alike. A provider is the company that authenticates and bills the call; whether it is reached through its Agent SDK (Claude Code, Codex) or its model API is the factory's choice. The model API clients also take the Agent SDK's names, so one role of the orchestrator's table can run on either path:

- `ClaudeLLMClient` takes `opus`, `fable` and `sonnet`, and sends the ID each one pins: `claude-opus-5-5`, `claude-fable-5-1` and `claude-sonnet-5`. Haiku was left out at first, because it has no adaptive thinking; #81 added it (`claude-haiku-4-5`), without thinking or an effort, for the summary of what was undone.
- Both clients take a `reasoningEffort`, `high` by default as on the engines: `output_config.effort` on Anthropic and `reasoning.effort` on OpenAI. Each validates its own list, from `low` to `max`. Codex's `ultra` has no API equivalent, so the API clients reject it.

**Context:** slice 7 of #23 puts the planner and reviewer on the model APIs, where the provider had been `'openai'` while the SDK path called the same company `'codex'`. Calling both `'codex'` would tell a caller it reaches Codex through a ChatGPT login, when the API path needs `OPENAI_API_KEY` and bills per token. Without an effort, a role on the API path ran at the provider's default and lost the effort its role sets on the SDK path.

**Alternatives considered:** `'codex'` on both paths — rejected for the credential confusion above. `'codex'` on the SDK path and `'openai'` on the API path — rejected: two names for one company, translated in every role table. Full model IDs on the API path, as "The Claude client follows the OpenAI client's rules" decided — superseded: the role table would need a model column per path.

**Consequences:** a breaking change to the public API. `createAgent('claude')` becomes `createAgent('anthropic')`, `'codex'` becomes `'openai'`, and `createOrchestrator`'s `provider` takes the same names. The alias table is kept by hand and pins one model per alias: when Anthropic moves `opus` to a newer model, the Agent SDK follows at once and the API path stays on the pinned ID until the table changes. The lists still live in `src/llm`, so the new path does not import the engine it replaces. Class names stay as they are (`ClaudeAgent`, `CodexAgent`, `ClaudeLLMClient`, `OpenAILLMClient`), because each names what it wraps.

---

## The model-backed orchestrator plans and reviews on the model APIs and executes on the Agent SDK

tags: #mikode-harness #agent-loops #orchestration

superseded by: "Each role gets its own tools, and every role of the model-backed orchestrator runs on the model APIs" (below). The executor is an `LLMAgent` now that the harness's own tools change files.

**Decision:** `createLLMOrchestrator` runs the same workflow and role table as `createOrchestrator`, with the planner and reviewer from `createLLMAgent` and the read-only repository tools. The executor still comes from `createAgent`, and `autoApprove` reaches only the executor. Each role's instructions move out of the prompts `OrchestratorAgent` writes, which now carry only the round's data: the request, the plan, the executor's answer, the feedback. A model-backed role holds its instructions as its system prompt, followed by a short note on finding its way around the repository: paths are relative to the root, start with `AGENTS.md` and the architecture document it links to, then read only the files the task needs. An Agent SDK role has no system prompt, so `InstructedAgent` puts its instructions at the head of every prompt, which is what it received before. Both orchestrator factories take `systemPrompts`, per role, which replaces the harness's text word for word, repository note included; a role left out keeps the harness's own. The instructions are an opinion of the harness, not part of its contract, so a consumer can replace them without forking it; the reviewer's JSON decision is the one part the workflow depends on, and the option says so.

**Context:** an agent of ours can read the repository (#25) but cannot change it, and approving a change is #43. A conversation owned by MiKode resends every earlier prompt on each call, so instructions inside the prompt were paid for once per round and stood in the conversation as if the user had written them. The system prompt is sent once per call, so it holds only what the role needs on every call; a repository's `AGENTS.md` and architecture document already say where things live, which costs less than searching the whole tree.

**Alternatives considered:** all three roles on `LLMAgent` — rejected: the executor could not write. Keeping the instructions in the prompt and adding only the repository sentence as the system prompt — rejected for the cost and the misattribution above. A flag on `OrchestratorAgent` saying which roles hold their own instructions — rejected: where an agent keeps its instructions is decided when the agent is built, so the factory composes it and the orchestrator stays unaware.

**Consequences:** the planner and reviewer need API keys and bill per token, while the executor keeps the subscription. `createLLMOrchestrator` is asynchronous, because finding the program that reads the repository is, and it reads the current working directory, as the Agent SDK engines do. The model-backed reviewer reads files but cannot run `git diff`, so it judges the code as it stands, not the change. Both factories stay internal; exporting them belongs to the last slice of #23.

---

## MiKode owns the conversation on the model APIs, and provider sessions stay the default path

tags: #mikode-harness #agent-loops #state #public-api

**Decision:** the harness has two paths to a provider, and both are public. The Agent SDK path, `createAgent` and `createOrchestrator`, keeps the conversation in the provider's session (Codex's `Thread`, Claude's `session_id`) and stays the default. The model API path, `createLLMAgent` and `createLLMOrchestrator`, keeps it in a `Conversation` that MiKode owns, sends the whole context on every call, and runs MiKode's own tool loop. Work that needs to read or change a conversation builds on the second path. The tool contract is exported with it: `Tool`, `defineTool`, the `Workspace` port, `createWorkspace` and `createWorkspaceTools`. This closes #23.

**Context:** provider sessions were the right choice when "Claude: explicit session continuity" was taken. The harness had two engines and one consumer, and all it did with a conversation was continue it. A session gave that for free, kept both engines identical from outside, and kept the orchestrator small. Its cost was that the conversation lived with the provider, opaque, and only that provider could continue it. The next requirements all need what that cost ruled out:

- persisting and restoring a conversation (#29);
- handing it to another agent or provider (#17, #22);
- running tools MiKode defines, and later gates (#25, #43);
- loading skills into it (#44);
- compacting it before it outgrows the model (#48).

**Alternatives considered:**

- **Replacing the Agent SDK path now.** Rejected: an agent of ours cannot change files until it has write tools and permissions (#43), so the executor still needs an Agent SDK. The two paths are also billed differently. The Agent SDKs run on the provider's own login, while the model APIs need `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` and bill per token.
- **Keeping the model API factories internal until the executor moves too.** Rejected: the planner and reviewer already run on that path. A consumer can only use them, or replace their instructions, through the public API.

**Consequences:**

- **Two paths to maintain.** Both are maintained, with one provider naming and one role table. Whether the model API path becomes the default is not decided: that waits for an agent of ours that can write, and for what a run costs per token.
- **Agent SDK dependencies.** They stay required dependencies. Making them optional waits for a consumer that does not want them.
- **Zod in the public contract.** `defineTool` takes a Zod 4 schema, so Zod's major version is now part of the public contract. `zod` moves from a dependency to a peer dependency, so the consumer's schemas and the harness share one copy instead of two that may differ.
- **Tool approval.** `createLLMAgent` runs whatever tools it is given, with no approval step until #43.
- **Billing.** The Claude Agent SDK authenticates with `ANTHROPIC_API_KEY` whenever the key is set. So a process that sets the key for the model API path also bills its Claude executor through the key, not the subscription.

**Lesson:** a decision that fit its requirements is not undone by new ones; it gets a successor. Keeping the old path as the default, and recording what would move the default, let the replacement ship before it could do everything the original did.

---

## `run` takes its options as one object, passed on whole

tags: #mikode-harness #public-api #agent-loops

partially superseded by: "Issue #89: progress is concise, attributed, and still useful live" (below) — `RetryingAgent` and `InstructedAgent` still pass the original object whole; `OrchestratorAgent` now makes a shallow copy per role that retains every own enumerable field and replaces only `onProgress`.

**Decision:** `Agent.run(prompt, signal, callback)` becomes `run(prompt, { signal, onProgress })`.

- The prompt stays positional, because every run needs one.
- `onProgress`, the former callback, is optional.
- `RunOptions` is exported.
- Each decorator (`RetryingAgent`, `InstructedAgent`, `OrchestratorAgent`) passes the object on whole, never a copy it rebuilt, and a test pins that for each one.

**Context:** #43 needs an approval callback, and #52 needs a snapshot of the working tree. Both belong to one run, not to an agent: in a server each request is approved by its own user, and the CLI keeps one orchestrator for a whole session. A fourth optional parameter would have been compatible, but a fifth would follow, and positional parameters only grow.

**Alternatives considered:**

- **A per-run context through `AsyncLocalStorage`.** Rejected: it reaches the tools without touching any signature, but it is a dependency nobody can see.
- **An optional fourth parameter.** Rejected: it was compatible, but it only postponed this change.

**Consequences:**

- A breaking change for every consumer of `Agent`. It ships in one major release with the rest of #43, and harness-cli is rewritten once.
- A field added to `RunOptions` reaches every agent without changing any decorator. That holds only as long as no decorator rebuilds the object, which is why each one has a test for it.

---

## Each tool judges the risk of each call, and only a destructive one waits for a human

tags: #mikode-harness #permissions #agent-loops #public-api

**Decision:** before `LLMAgent` runs a tool call, the tool classifies that call:

- `safe` changes nothing;
- `mutating` makes a change git can undo;
- `destructive` loses something.

`risk` is required on `Tool` and on `defineTool`, as a fixed level or as a function of the validated input. Only a `destructive` call is held back: it runs when the run's `approve` allows it, or always when the agent was built with `autoApprove`. With no approver, it is denied. A denial reaches the model as an error result, with the user's reason when one was given. Progress reports it with a new `status: 'denied'`, and the run carries on. A throwing approver ends the run as a host failure.

**Context:** #43, before #52 gives agents tools that write. Its first layer was already in place: an agent runs only the tools it was given. The second layer is each tool's own checks on its arguments, such as the `.gitignore` boundary. This entry is the third layer: asking a human.

**Alternatives considered:**

- **A list of dangerous tool names.** Rejected: the danger is in the call, not in the tool. The same write that creates a file can overwrite one, and only the tool can tell from the input.
- **Asking about `mutating` calls too.** Rejected: an executor edits constantly, so asking on every edit would make it unusable, and git can undo those edits.
- **Remembering "allow for the session" in the harness.** Rejected: that is state that outlives a run, which AGENTS.md rules out. The consumer's own approver remembers instead, and it also decides what counts as the same call: the same tool, or the same tool and path.
- **A per-role policy in the orchestrator.** Rejected: #52 gives each role its own tools, so what a role may do is already decided when it is built.
- **Asking for approval through a `ProgressEvent`.** Rejected: consumers are told to ignore event types they do not know. A consumer that ignored the request would never answer. The run would then wait forever, or need a timeout that decides for the user, and the deny default for "no one can answer" would never apply. Approval needs a callback that returns an answer. Only an `approve` the consumer passed can allow a call, and its absence is itself the signal to deny.

**Consequences:**

- A tool that changes something git does not track must count as `destructive`, or nothing protects that change.
- Adding `denied` to an existing event's `status` is breaking for an exhaustive switch, so it ships in #43's major release with the run options.
- Input that fails validation counts as `safe`, because `execute` rejects it before doing anything.
- A tool whose `risk` throws is a failing tool: its call does not run, and the model receives the error.
- The Agent SDK engines ignore `approve`, because their own permission systems decide.
- `rememberApprovals(ask, { key })` is the consumer's memory, offered by the harness so each consumer does not write it again. It allows a call again without asking once `ask` answered `remember`, and never remembers a denial. Its memory lives in the approver it returns, so the consumer chooses its lifetime. The CLI keeps one for the session and asks in the terminal: yes, always, or no with a reason.

## One access policy decides every path a tool reads or writes

tags: #mikode-harness #tools #filesystem #security

partially superseded by: "The default secrets list closes more credential files, a committed `.npmrc` included" (below) — the list of names below is no longer complete.

**Decision:** before a tool touches a path, `RootsAccessPolicy` decides, and refuses unless every step allows it:

1. **Location.** The path's real location, every symlink resolved, is inside a declared root. A symlink is followed and judged by where it leads, so `CLAUDE.md → AGENTS.md` works and a link out of the roots does not. A link that leads nowhere is refused, because writing to it would create its target wherever that is.
2. **Access.** The root allows the access: each root is `read` or `write`, and the most specific root decides.
3. **Protection.** It is not protected: git's metadata (`.git` as a folder or a worktree's pointer file, under any spelling), and the host's protected paths, such as the recovery store.
4. **Secrets.** It is not a secret, by the default list and by the paths the host's `protect` adds.
5. **`.gitignore`.** It does not exclude the path, even one that does not exist yet, nor any symlink the path goes through. git sees a link as an entry of its own, so an ignored link stays closed even when it leads somewhere that is not ignored.

A file the host's `allow` names exactly, for reading or also writing, skips steps 4 and 5. A `.env` is usually both a secret and ignored, and an opening that `.gitignore` still blocked would open nothing. Nothing opens step 3.

**Context:** #52 adds write tools, and the v2 plan asks for one policy on every route instead of a check per tool.

**Details:**

- **Error messages** name only the path the model sent, never a host path. In the research for #52, a host path in an error sent Claude looking for it.
- **Containment** compares real paths component by component. `fs.promises.realpath` returns the case the disk stores, so a case-insensitive disk needs no lower-casing.
- **Names are compared without case.** Secret names and `.git` are compared in lower case, because `.ENV` and `.env` are one file on macOS.
- **The secrets list goes by names and places:**
  - `.env` and `.env.*`, except `.example`, `.sample` and `.template`;
  - private key names (`id_rsa`…);
  - key and state endings (`.pem`, `.key`, `.p12`, `.pfx`, `.jks`, `.keystore`, `.tfstate`);
  - credential folders and files under the home directory (`~/.ssh`, `~/.aws`, `~/.config/gh`, `~/.npmrc`…).
- **`.gitignore` is checked with `git check-ignore --no-index`,** which knows every rule source and answers for paths that do not exist yet.
  - Outside a repository, git uses a private, empty git directory and still reads the folder's `.gitignore` files.
  - git runs without the host's `GIT_*` variables, which could point it at another repository.
  - git refuses a path beyond a symlink, so each link on the way is checked alone, at its real place, and then the place the path leads.
- **A root inside git's metadata is refused when the policy is created.** Protection looks for `.git` below a root, so such a root would open what nothing may open.

**Alternatives considered:**

- **Refusing every symlink.** Rejected by the user: common setups link `CLAUDE.md` to `AGENTS.md`.
- **Glob patterns for the secrets list.** Rejected: whether `**` crosses folders whose name starts with a dot is a matcher option. A list of names, endings and home folders is predictable.
- **Lower-casing every path.** Rejected: on a case-sensitive disk, `/work/Repo` and `/work/repo` are different roots.

**Consequences:**

- **Not a secret detector.** The list catches the usual suspects; a key pasted into an ordinary source file is not found. The host can add paths, and open exact false positives.
- **Requires git.** The `.gitignore` check needs git, even outside a repository.
- **One check is not a lock.** The policy answers for one moment, so whoever writes must check again right before writing. A host that races its own agent on the filesystem is outside what it guarantees.
- **Hard links are not detected.** `realpath` cannot reveal another name of the same file, so a hard link to a file outside the roots passes as an ordinary file.
- **Not yet used.** The read tools keep their current boundary until the tools move to this policy, later in #52.

## A writing run records what it will change, outside the repository, before changing it

tags: #mikode-harness #recovery #tools #filesystem

**Decision:** a run that writes to a workspace keeps a recovery record in a store outside the repository, under the platform's state directory (`$XDG_STATE_HOME`, `~/Library/Application Support` on macOS, `~/.local/state` elsewhere), in a private directory per workspace.

- Before a file changes, the run stores the content the change replaces, named by its SHA-256, and appends a `prepared` line to its journal.
- Only once both are synced to disk is the change made. Afterwards the journal marks it `applied`, or `abandoned` when it never happened.
- A crash in the middle therefore always leaves a record of what the run may have done.
- One run writes to a workspace at a time, through a lock that names the run and its process. A lock whose process died is taken over.

**Context:** #52 lets model-backed agents change files, and the user must be able to undo the latest run without losing work that existed before the agent touched it, including uncommitted and untracked work. See the v2 plan in that issue.

**Alternatives considered:**

- **A git snapshot when the run starts** (`git stash create`, or a tree written through a temporary index). Rejected:
  - `stash create` cannot recover untracked files.
  - `git add` runs the clean filters a user configured, such as LFS, so taking a snapshot can execute programs.
  - A snapshot copies the whole repository to protect the few files a run touches.
- **The store inside `.git/`.** Rejected: it only exists in a git repository, and it would mix the harness's state with git's own.
- **Memory only.** Rejected: an undo must still work after the process that ran the agent has exited or crashed.

**Consequences:**

- Only what a run touches is copied, and identical content is stored once.
- The store holds source code, so its directories and files are readable by their owner only, and it must never reach a model, a log or the package.
- The lock keeps a second run of this harness from writing at the same time. It does not stop an editor or another program, and two processes taking over a dead run's lock in the same instant could both believe they hold it.
- Retention, quota and undo itself arrive with the recovery service in a later slice of #52.

## A file change is prepared, then applied only if the file still holds what was prepared

tags: #mikode-harness #tools #filesystem #recovery

**Decision:** every change a write tool asks for is one of three: create, replace or delete. Each edit format, such as a patch or a text replacement, first works out the whole new content of the file.

- **`FileEditor.prepare`** checks the change: the access policy allows the path, a create finds nothing there, and a replace or delete finds the file. If the caller worked from a version of the file, given by its hash, the file must still hold it. The result is a frozen `PreparedEdit` holding its own copy of the new content and that content's hash. A buffer's bytes cannot be frozen, so `apply` copies the prepared content, refuses it if it no longer matches the hash, and writes the copy: what is approved is exactly what is written, whoever changes a buffer while the approval waits.
- **`FileEditor.apply`** checks the policy and the file again, then:
  1. stores the content being replaced and the new content;
  2. records the change as prepared;
  3. writes the change;
  4. records it as applied.

**How each change is written:**

- **Create:** the content goes to a temporary file beside the target, which is then linked into place. `link` fails if something took the path meanwhile, whereas `rename` would silently replace it.
- **Replace:** the temporary file gets the old file's mode and is renamed over it in one step.
- **Delete:** the file is unlinked.
- **After any of them,** the folder is synced. New parent folders are recorded in the journal, so an undo can remove them while they are empty.

**When a write throws,** the editor reads the file again:

- If it still holds what it held, the change is abandoned and the folders it created are removed.
- If it holds the new state, the change counts as applied.
- Anything else cannot be explained, so the run's `WriteSession` refuses every further write. The journal must stay a complete record of what the run did.

**When the record cannot confirm a change,** because recording it as applied failed or because the file's state cannot be explained, `apply` throws `EditUnconfirmedError`. It never reports a success or a refusal. The change stays in the journal as prepared, with both states, so an undo can still compare the file with them, and the session refuses every further write.

**Context:** #52, whose v2 plan asks for one lifecycle (prepare, approve, apply) and for writes that never land on a version of a file that nobody looked at.

**Alternatives considered:**

- **Applying edits in place,** for example by splicing a patch into the file. Rejected: a crash halfway leaves half an edit, and the content to restore is not known until after the write.
- **Reading the umask with `process.umask()`.** Rejected: with no argument it briefly changes the umask for every thread. The mode a new file gets is measured once by creating a probe file in the temporary folder.

**Consequences:**

- **Write sessions start lazily.** A run that only reads never holds the workspace, because the journal starts on its first write.
- **Default limits:** 5 MB per file and 500 changes per run.
- **Errors never show host paths.** Every message names the file as the model wrote it, and filesystem errors are reduced to their code, such as `EACCES`, because Node's own messages carry host paths.
- **The guarantee assumes no concurrent writer.** The file is checked again just before the write, but another program can still change it between that check and the rename.
- **Replacing a file breaks its hard links,** because a renamed new file is a new inode.

## Every tool call is prepared before it is approved, and a run's context travels under a private symbol

tags: #mikode-harness #tools #agent-loops #permissions

partially superseded by: "Issue #89: progress is concise, attributed, and still useful live" (below) — the private symbol still carries one context through the run, but `OrchestratorAgent` now makes a shallow copy per role; the enumerable symbol survives that spread instead of object identity carrying it through every agent.

**Decision:** `LLMAgent` runs every tool call through one lifecycle:

1. **Prepare.** The tool checks the call and fixes what it will do. A harness-built tool, a `PreparingTool`, works out the real effect, such as the exact bytes a write will leave, and judges its risk from that. A consumer's `Tool` is brought in by `prepareCall`: its `risk` is judged, and its `execute` later runs on the input as sent. So consumers keep their contract and there is only one engine.
2. **Approve.** As in #43, only for a `destructive` risk.
3. **Run.** Only the prepared call runs, so what was approved is what happens. A call that cannot be prepared reaches the model as an error result.

The tools of one top-level run share a `RunContext`. Whatever a tool starts for the run, such as the recovery record of what it writes, registers how to end it. The agent that created the context ends it with the run: completed, failed or cancelled.

- A standalone `LLMAgent` creates its own context for each run.
- An agent reached by an outer one runs in the context it is given and leaves ending it to that outer agent. An orchestrator will create one context for all its roles and rounds.
- The context travels in `RunOptions` under a private `Symbol`, so decorators carry it as they carry every option, and consumers never see it.
- A context that cannot be ended is reported through the logger, and the run keeps its result: the changes it recorded are already on disk.

**Context:** #52's v2 plan asks for one lifecycle for every tool and for one recovery context per top-level run, passed internally and never stored on an instance. The CLI keeps one orchestrator for a whole session, and #29 will run several at once.

**Alternatives considered:**

- **A public field in `RunOptions`.** Rejected by the plan: consumers would see and could set plumbing they must not manage.
- **`AsyncLocalStorage`.** Rejected: an implicit channel that every async boundary must preserve, harder to test and to follow than an explicit argument.
- **Building the agents again for each run.** Rejected: each role's conversation lives in its agent, and the CLI's session relies on it surviving from one run to the next.
- **A context on the agent instance.** Rejected: two runs at once on one agent would share it.

**Consequences:**

- **The symbol property survives because no agent rebuilds `options`.** A decorator that rebuilt them would drop the context silently. The existing tests that check identity forwarding guard this.
- **`PreparingTool` is internal.** Consumers keep `Tool`, with `risk` and `execute`.
- **Tools see the context only in `prepare`.** Run-scoped state, such as the `WriteSession` per context in `WorkspaceWrites`, is held in a `WeakMap` keyed by the context, so it goes away with the run.

## An agent narrows `.gitignore` freely; widening it waits for the user

tags: #mikode-harness #tools #permissions #filesystem

**Decision:** `FileEditor.prepare` marks a change to a `.gitignore` that can make it hide less, and `editRisk` turns that change into a `destructive` one, which the approver must allow. A widening change is one that:

- removes a rule;
- adds a negation such as `!.env`;
- reorders rules, because the last match decides;
- deletes a file that had rules.

Adding plain rules, comments or blank lines narrows the boundary and is an ordinary, recoverable edit. The check reads the text, so a change it cannot prove narrowing counts as widening.

**Context:** `.gitignore` is the boundary of what every tool reads and writes. The v2 plan for #52 lets the agent edit it under normal authorization, with three conditions:

- new exclusions narrow access immediately;
- a widening takes effect only with explicit authorization;
- a widening the agent wrote is never activated silently on a later run.

**Alternatives considered:**

- **Freezing the rules a session started with, and evaluating every path against them too.** Rejected for now. A frozen copy needs a mirror of every ignore file and a second `git check-ignore` per path. Without an approval to anchor it, a widening that survives the session would still take effect on the next one.
- **Forbidding writes to `.gitignore`.** Rejected by the user: adding an ignore rule is ordinary work.

**Consequences:**

- **A widening is authorized when it is written,** by the person who allowed it, so it never takes effect silently.
- **With `autoApprove`, a widening is allowed.** It is a confirmation, not a block, and `autoApprove` exists for hosts that answer for themselves.
- **Only `.gitignore` files are watched.** `.git/info/exclude` is protected git metadata, and the read tools never honour ripgrep's own `.ignore` files.

## Runs form a tree, so the user can go back to any of them and forward again

tags: #mikode-harness #recovery #undo

**Decision:** the recovery store keeps the runs that write to a workspace as a tree, like commits:

- each run records the run the workspace was at when it started (`parentRunId`);
- the store records the run the workspace is at now (`head.json`);
- going back deletes nothing, so a run that was undone can be redone, and writing after going back starts a new branch.

A run whose process died while `running` is `interrupted`. The next run to take the workspace settles each change it left `prepared` from what the file holds now: its after-state means the change was made, its before-state that it was not, and anything else leaves it `prepared`. Until then, `listRuns` and `readRun` already report it as `interrupted`.

**Context:** the v2 plan for #52 offered an undo of the latest run only. The user wants to go back to any earlier point, for example after run 2 when runs 3 to 5 went wrong, then tell the model to carry on from there, and to be able to change their mind. The user also decided that per-file conflicts make a move partial instead of refusing it, that retention keeps 25 runs, and that the conversation is cut back with a summary of what was undone. The [amendment to the v2 plan](https://github.com/Mikode13/harness/issues/52#issuecomment-6048362400) on #52 records these decisions.

**Alternatives considered:**

- **Undo of the latest run only**, as v2 planned. Replaced by the user's idea of a history: with it, going back past several bad runs takes several undos, and nothing can be redone.
- **Going back without redo.** The user chose redo too. It needs no more data, since the journal already holds every change's before-state and after-state. It only needs a head that is not always the newest run.
- **Treating a dead run as `failed`**, with no new status. The user chose a status of its own, so `listRuns` tells a run that failed from one whose process vanished.

**Consequences:**

- Moving between runs (sub-PR 2b) undoes runs back to the common ancestor, then redoes runs forward to the target, checking each file's state on the way.
- The head is written after the new run's record, so it never names a run that does not exist.
- The v2 byte quota is replaced by retention by number of runs (sub-PR 2c).

## Diffs come from our own Myers implementation, kept free of the harness

tags: #mikode-harness #recovery #dependencies

**Decision:** `showChanges` renders a run's effects as a git-style diff per file, with hunks from `unifiedDiff` in `src/diff/`, our own implementation of Myers' algorithm. The module imports nothing, so it can move to a package of its own unchanged.

- The shared start and end of the two texts are cut off first, since most edits leave most of a file alone.
- Beyond 1,000 differing lines, the search stops and the differing middle is shown as removed, then added. Memory grows with the square of that distance.
- Lines are compared whole, a `\r` included, and a missing final newline is marked as git marks it.
- Content with a NUL byte near its start, as git tests it, or that is not valid UTF-8 is shown as binary. Decoding invalid UTF-8 would replace its bytes, so two different files could otherwise show no difference.

**Context:** the user chose a unified diff as the format of `showChanges`, both for the consumer and for the planner and reviewer tools. The package had no diff dependency.

**Alternatives considered:** the `diff` package (jsdiff), the standard and well-tested choice. The user chose our own implementation for now, as a candidate to publish later as a package of our own. It also avoids a new production dependency in the published package.

**Consequences:**

- The tests check, over 500 random texts, that each patch rebuilds the new text and that its number of changed lines is the minimum.
- Git's own heuristics can place a change differently in ambiguous cases, such as a repeated line. The diff is still minimal and correct, but not always identical to `git diff`.

## A move through the history is taken one run at a time, and leaves alone any file the user changed

tags: #mikode-harness #recovery #undo

**Decision:** `goTo(target)` undoes runs one by one back to the closest common ancestor, then redoes runs one by one forward to `target`. `undo()` goes to the parent of the run the workspace is at, `redo()` to its child towards where the workspace was most recently, or the newest branch. `historyStart` is the state before any run. For each file a run changed, from before its first change to after its last:

- a file that already holds the state the step leads to is left alone, so taking a step again is safe;
- a file that holds the state the step leaves is written;
- any other file, one under a folder that became a link, or a file someone wrote to between two of the run's changes (when undoing) is left as it is and reported as a conflict.

A move with conflicts is recorded as not `complete`. Each move is appended to `revisions.jsonl` with where it came from, where it went, its conflicts and the reason the host gave. While it runs, `head.json` names the move and the run each step reached, so the next move or run finishes a move whose process stopped.

**Context:** the user chose the stepwise route, in which each run knows how to go forward and back relative to its parent, like a doubly linked list, so undo and redo are the same operation in two directions. They also chose to restore the other files and report a partial move, rather than refusing a move with any conflict. The host asks for the reason when the user goes back; it reaches the model in a later sub-PR.

**Alternatives considered:**

- **The net change of each file across every run crossed**, applied once. Fewer writes, but a different path from undo and redo, and a crash in the middle leaves no run the workspace is at.
- **Refusing the whole move when any file conflicts**, as v2 planned. Replaced by the user's choice.
- **`redo` to the newest child always.** Simpler, but after going back from one branch and visiting another, it would not return where the user just was.

**Consequences:**

- A file in conflict when a run is undone is also in conflict for each earlier run that changed it, since it never reaches the state they expect. The user's edit always wins.
- Moves and runs share the workspace lock, and a move first settles interrupted runs, so it never crosses a change nobody settled.
- The busy-workspace error a write tool returns now says that a move may hold the workspace too.
- A restored file is built in a hidden temporary beside it, created readable by its owner only and given the file's mode once whole. The temporary has a random name, recorded in the pending move before it is created, so finishing a move after a crash removes that temporary and never a file of the user's with a similar name.
- The folders above a file are checked before anything else, so a file reached through a folder that became a link is never read, removed or counted as already moved.

## Retention keeps 25 runs and never loses the start of the history

tags: #mikode-harness #recovery #undo

partially superseded by: "The harness names no session manager: a consumer stores what it saves" (below) — the retention is not expected to move: it stays in the harness, which has no Session Manager, and whether a consumer may set it is not decided. #29 became the issue for delegated agents working in the background.

**Decision:** before a run starts, the store brings its history down so that, with the new run, it holds at most 25 runs per workspace (`keepRuns`). Each step removes one run:

- **an abandoned branch first**, a leaf at a time, oldest first, removed whole since nothing depends on it;
- **then the oldest run on the current line**, other than the run the workspace is at, **chained into the next run**. The current line runs from the start to the run the workspace is at, then on through what `redo` would take.

Chaining works like removing a node of a doubly linked list. The next run now hangs from the removed run's parent and carries both runs' changes. Each file's chain is reduced to its net, from before its first change to after its last. A break, where someone wrote to the file between two changes, is kept as a second change. The new record is the commit point. A crash before it leaves the history as it was, and one after it is cleaned up before the next prune. Contents no kept run refers to are then freed.

A move to a run that is gone reports `HistoryExpiredError`, naming the run that now holds its changes when it was chained.

**Context:** the user chose this when asked what going back to the start should mean once the start of the current path had been pruned. The two options offered were the start of what is kept, or an error. The user answered that the start must never be removed and that removal must chain the changes, like a linked list. 25 runs is the user's "reasonable number on the short side"; a run is roughly one prompt. It replaces v2's byte quota.

**Alternatives considered:**

- **The start of what is kept**, the state before the oldest run kept. Rejected by the user: the original state would be lost after a long session.
- **An expired-history error for the start.** Rejected by the user for the same reason.
- **Keeping the chained runs' journals whole**, under the run that absorbed them. That is simpler and crash-safe by renaming folders, but it never frees the intermediate contents, and freeing disk is what retention is for.

**Consequences:**

- `historyStart` always restores the state before the agent's first run. Only the intermediate states are lost.
- Going back past a break in a chained file leaves that file as it is: the state between the two runs, which would have restored the user's edit, is gone.
- Chaining reads and rewrites at most two journals, and collecting contents reads every kept journal. Both stay small with 25 runs.
- `keepRuns` must be at least 3. The run the workspace is at is never removed, and the last run of its line has no next run to be chained into, so two runs can remain besides the new one.
- Retention is expected to move to the session manager (#29).

## The conversation follows the workspace through its history

tags: #mikode-harness #recovery #undo #llm

partially superseded by: "A run cut by the output limit stays in the conversation" (below) — such a run is recorded, so its note is not given again.

partially superseded by: "A model-API agent's conversation is saved as a versioned snapshot, and restored through its factory" (below) — a turn whose run the history does not know, such as a dead run that changed nothing, counts as a turn that wrote nothing.

**Decision:** an `LLMAgent` given the workspace's history (`history`) follows the user's moves through it before each run.

- **A conversation is a tree of turns.** A turn that wrote is tied to the history run it wrote in. The tie lives in an object the run's context shares, so a turn recorded before the run first wrote still learns it. A turn that wrote nothing belongs to the run of the turn it followed.
- **Which turn to continue from:** among the turns whose run is on the line from the start to the head, the one nearest the head, and of those the newest. A run chained into a later one counts as that one, and a run retention removed is off every line.
- **Nothing is deleted.** The context is the path to that turn, and the turns left behind stay in the tree, so a redo brings them back.
- **The note:** turns whose run left the line were undone. The next run's prompt starts with a note naming them:
  - what they asked, or a summary from a `summarizer` (a cheap model);
  - the files those runs had changed;
  - the files a move left as they were;
  - the user's reasons since the conversation last looked.
- **A failed run records nothing**, so the next run gives the note again.

**Context:** #68, under the history the user chose for #52. The user decided that the conversation is cut back and keeps what was cut, that only turns which wrote are tied to a run (a read-only turn goes with the one before it), and that the summary comes from the cheap model of the agent's own provider. The orchestrator uses the planner's provider. The note is deterministic by default.

**Alternatives considered:**

- **A notice in place of the turns**, keeping the conversation whole. That was v2's plan for undo of the latest run. The model would still reason over work the user threw away.
- **Deleting the undone turns.** Simpler, but a redo could not bring them back.
- **A note message of its own**, between turns. Some providers want turns to alternate. Folding the note into the next prompt keeps the context valid, and ties the note to the turn that read it.

**Consequences:**

- A turn left on another branch whose run is still on the line, such as a question asked while the workspace was back, is hidden after a redo but not counted as undone, so no note is given.
- In the orchestrator, the planner and reviewer turns follow the executor's run only once the three roles share one run context. Today each role starts its own; #71 makes it one.
- The factory turns this on with the workspace in #71, where it also gives the summarizer, Haiku or `gpt-5.6-luna` at high effort.
- A conversation that was compacted cannot be cut back past the compaction; #48 decides what a move behind it does.

## The history is a public object beside `Agent`, and a run names what it recorded

tags: #mikode-harness #recovery #undo #api

**Decision:** a consumer reaches the history of a workspace through `createHistory({ root })`, not through `Agent`:

- **`History`** has `list()`, `changes(runId)`, `goTo(runId | historyStart)`, `undo()` and `redo()`. Each move takes an optional `reason`.
- **A move can be conditional.** With `from`, the store checks where the workspace is under the lock. If it is elsewhere, the move fails with `WorkspaceMovedError` and changes nothing. A host that showed the user what a move will do passes where the workspace was, so a run that ends while the user answers cannot turn the confirmed move into another.
- **`list()`** gives each run with its parent, status, times and the files it changed. It gives no label: a host that wants one names the run itself.
- **A move** returns where it came from and went, whether it was `complete`, and the files it left. Paths are relative to the root, as in `changes`.
- **`AgentResponse.runId`** names the run a writing run recorded. A run that wrote nothing, and the Agent SDK engines, leave it out.
- **A run that changed nothing leaves the history.** That is a run whose every prepared change was abandoned, or that prepared none. When it finishes, the store points the workspace back at its parent, then removes the run. The response then has no `runId`, and the run's turns count as turns that wrote nothing.
- The errors a consumer branches on are exported: `WorkspaceBusyError`, `WorkspaceMovedError`, `NothingToMoveError`, `UnknownRunError` and `HistoryExpiredError`. An id that is not one, or that this workspace never had, is an `UnknownRunError`.

**Context:** #69. The user decided several points:

- methods do not repeat the noun: `list`, not `listRuns`, and `goTo`;
- `Agent` keeps only `run()`, and `runId` is an optional field of `AgentResponse`;
- the Agent SDK engines offer no history, because their changes are not inferred afterwards;
- `changes` is shown whole to the consumer;
- `list()` carries each run's files, for the host to show or not, and no label;
- a run that started recording but changed nothing is discarded, rather than kept as an empty step. The PR review found the case: a write that failed after the journal started.

The user delegated the remaining names to me.

**Alternatives considered:**

- **Methods on `Agent`**, such as `agent.undo()`. Rejected by the user: every engine would have to answer them, and the Agent SDK engines have no history to give.
- **A label per run**: the prompt cut short, or a name the consumer passes in `RunOptions`. The user chose none for now. The files and the diff identify a run, and either label can be added later without breaking anything.
- **Keeping a run that changed nothing**, with no `runId` in the response. Smaller, but `/history` would show empty runs, and an undo would step through them doing nothing. Rejected by the user.
- **Checking in the CLI alone**, by reading the head again after the user answers. It needs no new API, but a run can still end between that read and the move. The user chose the conditional move. The review of #70 found the case: `/undo` described undoing one run, and undid the run that ended during the confirmation.
- **Exporting `RecoveryStore` itself.** It also exposes the journal, the content hashes and the store's own records, which would all become public API.

**Consequences:**

- A history opened beside a writing agent is a second view of the same files on disk. The workspace lock keeps them apart, so a move during a run fails with `WorkspaceBusyError`.
- `list()` reads every kept run's journal, at most 25.
- A change counts while it may have reached its file: it is prepared and its abandonment was not recorded.
- Whether a run changed nothing is read from its journal, not from a removal that succeeded. The response leaves out its `runId` even when the removal fails. `list()` hides a dead run that changed nothing, and moves the head to its parent. The next run or move then finishes the removal under the lock. This covers a failed removal, a crash, and a run that died having changed nothing.
- A run counts as live only while its process holds the lock and, in that process, the run has not ended. A lock left behind because releasing it failed names a run this process has ended. That lock is stale, like a dead process's: the run is listed as `interrupted`, and the next run or move takes the workspace over without waiting for the process to exit.
- When this was decided, the write tools that record these runs were not exported, and the orchestrator's response had no `runId`. #81 did both.

## An edit starts only from a version the conversation read

tags: #mikode-harness #tools #llm

partially superseded by: "A run cut by the output limit stays in the conversation" (below) — the reads of such a run are kept with it.

**Decision:** each `LLMAgent` keeps a `ReadRegistry`, its conversation's map from a file's real path to the hash of the content it saw. Before a modification or a deletion, `prepareTrackedEdit` checks it:

- a file the conversation never read is refused with `READ_REQUIRED`;
- a file whose content changed since is refused with `STALE_FILE`;
- a new file needs a path that does not exist.

The registry changes in four ways:

- a successful edit records what the file now holds;
- a deletion forgets the file;
- a move through the workspace's history forgets every file;
- the reads of a failed run are dropped. A run's reads are staged and kept only when the run succeeds, together with the turns that made them.

The harness's own `readFile` (`createTrackedReadFile`) reads through the access policy, and reads the file once, so the hash it records is the content it showed. A partial read counts.

An edit returns little:

- a modification returns the lines around each change as the file now reads them, numbered, with two lines of context. At most 60 lines are shown, and the rest are counted;
- a creation returns its size;
- a deletion returns a confirmation;
- an error returns only what fixes the call.

Messages name a file only as the model wrote it.

**Context:** #79, the first part of #71. The [v2 plan](https://github.com/Mikode13/harness/issues/52#issuecomment-5984397266) for #52 decided the registry, the two errors and the shape of the responses, in its section 6. The rest is mine:

- staging a run's reads;
- keying by real path;
- forgetting everything on a move, rather than only the files the move wrote;
- the 60-line bound.

**Alternatives considered:**

- **Committing reads as they happen.** That is simpler, but after a failed run the model has not seen that content, and the registry would say it has.
- **Forgetting only the files a move touched.** That is more precise, but needs each move's file list, and an undone turn's reads were part of the conversation it no longer holds.
- **The public `readFile` over `Workspace`.** It reads through ripgrep or git, line by line. Recording its hash would mean reading the file twice, and the second read could differ from the first.

**Consequences:**

- After a move, or a failed run, the model reads a file again before editing it. That costs a call, and it never edits a version it did not see.
- Each role keeps its own registry, so a file the planner read is not read for the executor.
- Reads follow the policy's rules for every path, and the review of #82 tightened two of them.
  - **A path below a secret name inside a root is a secret.** `.env/x` used to be refused for running through `.env` when that file existed, and read as missing when it did not. Folders above the root do not count, so a workspace inside `.env.d` stays open.
    - This also closes a whole folder with a secret name, such as a Python virtual environment named `.env/`. Such a folder is usually ignored by git anyway. `allow` opens exact files only, so a host cannot open the folder whole.
  - **A path that runs through a file** is judged from where that file really is. Its links are resolved first, so it goes through the same outside, protected, secret and ignore checks as any other path. It is refused for running through a file only when nothing else refuses it. A path through a link out of the workspace, or into `.git`, gets the same answer whether its names exist or not.
  - **A filesystem error the policy or a read does not expect,** such as a loop of links or a file it may not open, is named by the model's path and its error code only.
- The tracked `readFile` splits lines as the diff of an edit does: on `\n`, dropping a `\r` before it. The line numbers of a read and of an edit's response always agree. A lone `\r` stays inside its line.
- The path convention is unchanged: a path is relative to the first root, or absolute for a file in another root. Tool responses, `showChanges` and the undo note already follow it. The system prompt that tells the model the roots arrives with the factories (#81).

## Each provider edits in its native format, on the one edit engine

tags: #mikode-harness #tools #llm

partially superseded by: "A V4A hunk applies at its first match, and a refused one shows the lines most like it" (below) — a hunk with no anchor now takes its first match after the one before it, as in Codex.

**Decision:** an editing agent writes files with the tool its provider's models were trained on:

- **OpenAI's `apply_patch`**: one `create_file`, `update_file` or `delete_file` operation per call, with V4A diffs.
- **Claude's text editor** (`text_editor_20250728`): `view`, `str_replace`, `create` and `insert`, plus our own `delete_file`.

Both formats become the same internal operations through `prepareTrackedEdit`, so the access policy, the recovery journal and the read checks apply the same way whatever the provider.

- **Declaring a native tool is internal.** A symbol on the definition (`asNative`) marks it, so `ToolDefinition` is unchanged for consumers and none of their tools can claim to be native. A client declares the tools it `supportsNative`. `LLMAgent` refuses one its client cannot declare when it is built, not on the first call.
- **OpenAI's items.** `apply_patch_call` becomes a tool call whose input is the operation. It goes back as the same item, and its result as `apply_patch_call_output`, `failed` when the call failed.
- **Claude's tool blocks.** The text editor's calls and results are ordinary `tool_use` and `tool_result` blocks, under the name Anthropic fixes, `str_replace_based_edit_tool`.
- **The V4A applier is ours** (`applyUpdate`). It applies each hunk after the one before it.
  - It finds a hunk's lines exactly, then ignoring trailing whitespace, then ignoring whitespace at either end, as Codex does.
  - Without an anchor, Codex takes the first match; here a hunk's lines must appear once in the part of the file it searches. When they do not, the error asks for an `@@` line naming the function, or more context.
  - An `@@` anchor is found first, and must appear once. Each nested `@@` after it, and the hunk's lines, are the first match that follows, as in Codex: the anchor already says where. So `@@ class B:` then `@@ def __init__(self):` reaches B's method even when C has the same one.
  - `*** End of File` ties a hunk to the end of the file, and nothing may follow it in that hunk.
  - A kept line stays as the file has it, even where the patch copied it with a space lost.
  - Every line the patch does not change keeps its own ending, so a file that mixes `\n` and `\r\n` is not rewritten. An added line ends like the removed line whose place it takes, or else like the line before it. The file keeps its final newline, or its lack of one.
  - A diff larger than 512 KB, or one with more than 500 hunks, is refused.
- **The text editor:**
  - `view` reads through the access policy and counts as a read. On a folder it lists the files in it through the read `Workspace`, so ignored files stay hidden.
  - `str_replace` needs the old text to appear exactly once. It is tried as sent first. Only when that finds nothing is text sent with `\n` tried with CRLF. Each bare `\n` in the new text is written with the ending of the line where the match sits, so a CRLF line gains no bare `\n`.
  - `create` makes only a file that does not exist. Anthropic's reference implementation overwrites, but here a file is changed only from a version the conversation read.

**Context:** #80, the second part of #71. The [v2 plan](https://github.com/Mikode13/harness/issues/52#issuecomment-5984397266) for #52 decided the native formats, that both translate into the same operations, that the V4A applier is ours, and that native declarations stay internal. `examples/edit-tools-wire-smoke.ts` verified both formats live with `gpt-5.6-luna` and `claude-sonnet-5`.

**Alternatives considered:**

- **One function-call edit tool for both providers.** Simpler, but the models are trained on their own tools, and the v2 plan chose the native formats.
- **A field `native` on `ToolDefinition`.** That type is public, so consumers could declare a native tool and receive provider operations in their own `execute`.
- **Applying a hunk at its first match**, as Codex does. That is more forgiving, but a context that appears twice can land the change in the wrong place without any error.

**Consequences:**

- An OpenAI executor has `readFile` beside `apply_patch`, because `apply_patch` cannot read. A Claude executor reads with `view`.
- A conversation that moves between providers keeps each call under its tool's name. A patch call sent to a client that does not offer `apply_patch` goes as a plain function call, and an `apply_patch_call` from a response that offered no such tool is logged and dropped.
- Which tools each role gets, and the system prompt that names the roots, come with the factories in #81.
- A folder `view` lists through the read `Workspace`, which covers the first root. #81 decides what a folder in another root shows.

## Each role gets its own tools, and every role of the model-backed orchestrator runs on the model APIs

tags: #mikode-harness #tools #orchestration #llm

partially superseded by: "Claude's aliases name the 5.5 models on both paths, and Haiku executes on Anthropic" (below) — the Anthropic summary of what was undone runs Claude Haiku 5.5 at `high`, as `gpt-5.6-luna` does, not Haiku 4.5 without thinking.

**Decision:** an agent's file tools come from `createFileTools(provider, workspace)`, and the consumer gives them to `createLLMAgent` beside its own tools:

- **OpenAI:** `listFiles`, `searchText`, `readFile` and its native `apply_patch`.
- **Anthropic:** `listFiles`, `searchText`, its native text editor and `delete_file`.

Without a `write` root they only read. `WorkspaceOptions` lists the roots, each `read` or `write`, the secret rules and where the history is kept.

- **`createLLMAgent({ workspace })`** follows the workspace's history. Its system prompt is followed by the roots and how to name a file in them.
  - **By default**, the note on what was undone carries a summary from the provider's cheap model: Claude Haiku without thinking, or `gpt-5.6-luna` at high effort. `summarizeUndone: false` turns it off.
  - **The history opens on first use,** so the factory stays synchronous.
- **`createLLMOrchestrator`** runs all three roles on the model APIs over one opened workspace. Without `workspace`, that is the current directory, read only.
  - The planner and reviewer get `listFiles`, `searchText`, `readFile` and `showChanges`.
  - The executor, an `LLMAgent`, gets its provider's file tools, `maxSteps` and `autoApprove`.
  - The summary comes from the planner's provider.
- **`OrchestratorAgent` creates one `RunContext` for a whole run.** That makes every round's writes one run of the history, and ties the planner's and reviewer's turns to it. It ends the context with the run, and its response names the run.
- **Every path the file tools touch goes through the access policy.**
  - **Closed files are hidden by name before a search counts anything.** A secret that `.gitignore` lets through is neither listed nor searched. The read workspace leaves out every file the policy closes by name (`hidesFromReading`: protected, or a secret the host did not open) before it stores or counts a match. So neither the page, nor `total`, nor the error at the 50,000 stored matches can answer whether a guess at a secret's contents was right.
    - The check is by name and synchronous: the candidates are already free of ignored files, and running the whole policy, with git, on every file would be too slow.
    - That filter is the whole policy for what `listFiles` and `searchText` return, which stays inside the root. The program that lists does not follow links, and links are not regular files.
    - Running `check` on every returned path cost one `git check-ignore` each: 18 seconds to list 1,000 files, found in the review of #84. It is gone. `readFile`, given any path the model writes, still goes through the whole policy.
  - The history's folder is made, then resolved to one real path, before the policy is built. The store and the policy name the same folder even when it is given through a link or as a relative path, and no tool reaches it when it lies inside a root.
  - `showChanges` for the model shows only what the role may read, and counts the rest.
- **The tool event narrates changes.** A tool call that changed a file reports the change as a unified `diff` on its `completed` event, and the CLI prints it.
- **The CLI's `--llm`** works on the current directory with a `write` root, and leaves `autoApprove` off. Its Agent SDK path keeps the permission bypass, because nobody answers those engines' own prompts there.

**Context:** #81, the last part of #71.

- **Decided earlier:** the tools per role, the shared run context, the summarizer's models and the live diff, in the issue and in the [v2 plan](https://github.com/Mikode13/harness/issues/52#issuecomment-5984397266).
- **The user then chose:**
  - that the consumer composes the file tools, not the factory;
  - that the summary is on by default;
  - that Haiku runs without thinking, since it accepts neither adaptive thinking nor an effort;
  - to keep #81 one pull request.
- **Mine:** the policy filter on the read tools, the hidden count in `showChanges`, the lazy history, and appending the workspace to a consumer's own prompt.

**Alternatives considered:**

- **The factory adds the file tools itself when given a workspace.** That is one option fewer, but the consumer could not choose the set. Rejected by the user.
- **The summary off by default.** That avoids an extra billed call after an undo, at the cost of a poorer note. The user chose on.
- **Haiku with a thinking budget, or Sonnet at low effort, for Anthropic summaries.** Both cost more for a short summary. Rejected by the user.
- **Splitting #81 into two pull requests.** That would mean smaller reviews but one more round. Rejected by the user.

**Consequences:**

- **Two collaborators, one store.** An agent from `createLLMAgent` and the tools from `createFileTools` each open the workspace's store, so they share its files on disk. The workspace lock keeps their writers apart.
- **Reading covers the first root.** `listFiles` and `searchText` read the first root only; a file in another root is read by its full path. A folder `view` in another root lists nothing.
- **Extra files in the state directory.** A workspace with no `write` root still opens its store, which creates its folder in the state directory.
- **Paid models.** The executor bills per token, like the other model API roles. `createOrchestrator` stays the Agent SDK path on the provider's login.
- **A breaking change to `createLLMOrchestrator`.** With the same options, its executor now:
  - bills per token through the model API;
  - writes nothing until a `write` root is given;
  - takes `autoApprove` as the harness's own approval, no longer as an Agent SDK permission bypass.

  The release needs `feat!:` and a `BREAKING CHANGE:` note, as #50 did when the planner and reviewer moved.

- **A caller's own role prompt** replaces our instructions and guidance, but is still followed by the workspace's roots, as in `createLLMAgent`. The model needs them to name a file.

## The executor runs configured commands by name, and each one's effects go to the history

tags: #mikode-harness #tools #recovery

partially superseded by: "Undo never takes back a change the history could not copy, and says so" (below) — a covered file over 64 MB that a command changed is no longer recorded as created, and a change to or from something the history cannot copy is recorded as `unrecorded`.

partially superseded by: "A run that finished with an observation open is settled, and keeps how it ended" (below) — an observation left open when a run finishes is settled at once, or by the next run or move, not only one a dead run left.

**Decision:** with `commands`, `createFileTools` and `createLLMOrchestrator` give the executor `runCommand`, which runs one of the commands the consumer configured.

- **The consumer declares each command in code** (`Commands`): a fixed `executable`, its `args`, a `cwd` inside a `write` root, extra `env`, and optional limits. It runs without a shell, so no argument is read as shell syntax.
- **One tool, `runCommand`.** The model sends `{ command: { name, ...parameters } }`. Its schema is a union of one object per command, each with that command's parameters, and strict mode accepts it.
- **The model fills only typed parameters,** placed among the fixed arguments:
  - `paths`: each one checked by the access policy for reading, then given relative to the command's `cwd`. A path that would read as a flag is given as `./` and its name.
  - `choice`: one of the values the consumer listed, which may be flags.
  - `text`: a value that matches the consumer's pattern whole, at most 1,000 characters, and never starting with `-`.
- **A small environment.** A command inherits only `PATH`, `HOME`, `TMPDIR`, `USER`, `SHELL`, `LANG` and `LC_*`, plus the variables its definition sets. The provider keys never reach it.
- **Limits.** A command stops after 10 minutes by default; the model reads the last 16 KB of its output, standard output and error together. Its process group is asked to stop with `SIGTERM`, then killed after 5 seconds. What it left running in its group is stopped when it ends too. The group is confirmed gone by asking the system, never assumed.
- **Approval.** Every call is `destructive`, so it asks the approver unless `autoApprove`. `ApprovalRequest.command` shows the program, its arguments and its `cwd` as they will run. The CLI shows that line and remembers "always" per command name, not for every command.
- **A checkpoint around each command.** Formatters and tests write without our tools, so:
  1. Before it runs, every covered file is read and stored by content hash, with a manifest of them. The journal records an observation that names the manifest. If any of that fails, the command does not run.
  2. After it ends, the covered files are listed and read again. Each one that differs is recorded as its own change, `observedBy` the command, and the observation is closed with what it cost: files, bytes read, new bytes stored and time.
  3. This first version reads and hashes everything both times, trusting neither size nor modification time. The cost is kept with each observation, to measure before optimizing.
- **Coverage.** The covered files are those of the `write` roots that `.gitignore` does not exclude, tracked or not, less what the policy closes to writing by name: protected paths and secrets the host did not open for writing. Ignored files such as `node_modules`, files outside the roots, files over 64 MB, git history, the network and remote services are not covered. `showChanges` marks a change seen around a command apart from one a tool journaled.
- **Never a false completion.**
  - A timeout fails the call with its report.
  - A cancellation records what changed, then ends as the cancellation.
  - A program that cannot start reports that nothing ran.
  - When the group cannot be confirmed gone, what changed so far is recorded, the observation stays open, writing stops for the run, and the call fails.
- **An interrupted observation.** If the process dies while a command runs, the next run settles it: each file of the manifest that changed since is recorded as changed by that command. A file the command created was never in the manifest, and is missed.
- **If the harness exits while a command runs,** as on an uncaught exception, the command's group is killed on the way out. A harness killed by a signal gets no such chance, and the command runs on until it ends.
- **Not on Windows yet.** There is no process group to stop there, so `runCommand` cannot be built on Windows.
- **The CLI** reads its commands from `$XDG_CONFIG_HOME/mikode-harness/commands.json`, or `~/.config/mikode-harness/commands.json`, keyed by each repository's real path. It refuses that file inside the repository, where the agent could rewrite it.

**Context:** #72, the last feature of #52. The issue and the [v2 plan](https://github.com/Mikode13/harness/issues/52#issuecomment-5984397266) decided: no shell, typed arguments, a small environment, bounded duration and output, stopping the whole group, the checkpoint, approval, and no sandbox. The user then chose:

- commands declared in code, and for the CLI a file outside the repository;
- one `runCommand` tool rather than one tool per command;
- `paths`, `choice` and `text` parameters;
- 10 minutes and 16 KB as the defaults;
- an inherited base plus declared variables;
- a typed `command` field on `ApprovalRequest`;
- Windows left unsupported for now.

**Alternatives considered:**

- **A configuration file inside the repository.** It would travel with the repository, but a cloned repository, or the agent, would then decide what runs. Rejected by the user.
- **One tool per command.** Each would have a simpler schema, and "always" by tool name would already mean one command. The user chose one tool, which keeps the tool list fixed.
- **Only paths, or paths and choices.** Safer, but no test filter. The user chose to add patterned text, never starting with `-`.
- **Only declared variables, or inheriting more by name.** The first makes every command repeat `PATH` and `HOME`. The second would make the key protection depend on a name filter. Rejected by the user.
- **A generic `description` on `ApprovalRequest`.** More general, but text a consumer cannot reason about. Rejected by the user.
- **`taskkill /T /F` or Job Objects on Windows.** The first misses a process that leaves the tree; the second needs native code. Deferred.
- **Trusting size and modification time** to skip unchanged files. Faster, but a command can change a file and keep both. Deferred until the measurements say it is needed.
- **Keeping the last capture's contents** instead of freeing them, so the next command only reads and hashes. Much faster after the first command, at the cost of a lasting copy of the covered files in the state directory. The user chose to measure in #73 first.
- **One sync at the end of a capture,** instead of one per stored content. Faster, but Node has no `syncfs`, so it would weaken the store's rule that nothing returns before it is on disk. Rejected by the user for now.

**Consequences:**

- Each command reads every covered file twice, and stores each one it captures, with a sync, unless the store already holds that content. Measured on this repository (166 files, 1.4 MB, macOS), capturing took about 1.4 s and comparing 50 ms. Capturing runs 16 files at a time. A run that changed nothing frees what it captured, so the next command stores it all again. The cost of each observation is in the journal, to decide on.
- Folders a command creates are not recorded, so undoing it removes the files in them and leaves the folders.
- A command that writes outside the covered files, such as to `node_modules`, a build folder or a remote service, cannot be undone by the history.
- The user's edits made while a command runs are recorded as the command's.
- A command counts as one change towards the run's limit of 500, however many files it changes.
- `RunJournal` gains `observe`, `observed` and `storedBytes`, and `JournalEntry` gains `observedBy`. Journals written before read as before.

## Configured commands are trusted, not sandboxed

tags: #mikode-harness #tools #security

**Decision:** a configured command runs as the user, with everything the user's account can reach. The harness bounds how it is started, how long it runs and what it is given, but does not isolate it.

- **A test runs the repository's code,** including code the model has just written. It can read any file the user can, secrets included, write outside the roots and reach the network. The access policy of the file tools does not apply to it, and cannot be made to.
- **What the harness does control:** which programs run, with which arguments, in which folder, with which environment, for how long, and that the user approves each one. It also records what the command changed in the covered files.
- **The consumer chooses the commands,** and with them how much to trust the repository. The model only picks one by name and fills its declared parameters.

**Context:** decided by the user on 2026-10-06, in #52. Pi's documented argument applies: a partial sandbox would be read as a security boundary it is not, and anyone relying on it would trust it for more than it gives.

**Alternatives considered:**

- **An OS sandbox** (`sandbox-exec` on macOS, namespaces or seccomp on Linux). It differs per platform, and is deprecated on macOS. Toolchains need wide access to work, so a sandbox that lets them run would leave most of the risk.
- **Running the commands in a container.** A real boundary, but it needs a container runtime, and the user's toolchain set up inside it. That is out of scope for the harness.

**Consequences:**

- The docs say plainly that commands are trusted execution, and that their safety is the consumer's choice of commands and the user's approval.
- The secret rules of the file tools do not cover commands. A command can print a secret, which the model then reads in its output.

## The live run of #52 decided commands per role, 50 steps, a stop for loops, and each role's end

tags: #mikode-harness #tools #llm

partially superseded by: "The reviewer takes from the executor whether the tests pass, and is never told they did" (below) — the reviewer is no longer told that the tests passed; it takes that from the executor's response, and still does not run them.

partially superseded by: "A command that keeps ending alike warns the model, then asks the user" (below) — five answers in a row with the same calls ask the user before the fifth set runs, and a run stopped so is kept.

**Decision:**

- **A command declares the roles that get it** (`roles`: `planner`, `executor`, `reviewer`), the executor by default.
  - Each role of `createLLMOrchestrator` gets `runCommand` with its own share.
  - The checkpoint runs whoever runs the command, and every call asks the approver.
  - `createFileTools` has no roles, so it offers every command.
- **`maxSteps` defaults to 50** for every role, up from 25.
- **A run stops when five answers in a row ask for exactly the same tool calls,** by tool and input, ids aside. It fails with `UnrecoverableError` before the fifth set runs, as at the step limit. A call repeated with anything else in between, such as tests run again after an edit, does not count.
- **`listFiles` and `searchText` explain their glob:** `*` stays inside one folder, and `**` crosses folders.
- **The executor finishes on green tests, and the reviewer reviews the code.**
  - The executor's instructions tell it to run the project's tests and checks before finishing, and to finish only when they pass, or to say which fail and why.
  - The reviewer's instructions tell it that the tests have already passed, and not to run them again. It judges the change against the request, and any issue it names: that the plan is right for it, and that the change fulfills it.
  - This refines "The reviewer judges like a senior engineer": the request still comes first. It also explains why the CLI's commands for this repository give `issue` to every role, but `test` and `check` only to the executor.

**Context:** the live run of #20 through `--llm`, the test #73 asked for, found three things:

- The planner tried to read the issue with the `issue` command, which only the executor had.
- The model took the glob `*` to be recursive.
- The executor finished its work, then hit the limit of 25 steps while still checking it, so the run failed and the reviewer never ran.

The user chose:

- that the executor's end of the loop is green tests, and that the reviewer reviews the code against the issue and the plan, without running the tests again;
- roles per command over read-only commands, so nothing depends on a command's promise not to write;
- 50 steps;
- the stop for five identical answers.

**Alternatives considered:**

- **Read-only commands for every role, without a checkpoint.** Cheaper, but "read only" would be the consumer's promise, which the harness cannot check. Rejected by the user.
- **A final call without tools at the step limit,** to end with a summary. It would change what `maxSteps` means. Not chosen.
- **Comparing the results of repeated calls too.** It would let a model poll something that changes, but a stuck model gets the same results anyway. The user kept the rule on calls alone; see when that stops being enough under Consequences.
- **Counting calls to the same tool, whatever their input.** It would catch a loop that changes its input a little each time, but reading five files, or applying five patches, in a row is ordinary work. A threshold high enough to spare that would catch little the step limit does not.
- **A `repeatable` flag on `Tool`,** to exempt a tool from the rule. Explicit, but a field more in the public contract, which a consumer has to know about. Not needed while the rule only catches identical calls.

**Consequences:**

- A planner or reviewer command shows in the history like the executor's, since every role shares the run.
- A run that loops spends at most five of its steps on the loop.
- **Where the loop rule would stop a run wrongly, and how to fix it.** It stops five identical calls in a row, by tool and input.
  - A tool designed well passes its position as input, such as a cursor or `fromLine`, so paging through results never trips it. The harness's own tools do.
  - **A tool that keeps hidden state,** such as `nextPage({})` with an internal cursor, would trip it while still making progress. The fix belongs in that tool: take the cursor as input.
  - **Polling something outside,** such as a command that reports CI status until it is done, sends the same call while the answer changes. Today that is a poll with no pause, since there is no tool to wait, and stopping it is no loss.
  - If a waiting tool is added, or polling becomes something a role should do, compare the results too. Then a run stops only when the same call returns the same result five times in a row. Hash each step's results beside its calls in `RepeatedCalls`, in `llmAgent.ts`.
- Changing the default from 25 to 50 changes behavior for every consumer that left `maxSteps` out, inside the breaking release of #52.

## Each role has its own step limit, which the consumer and the CLI can raise

tags: #mikode-harness #llm #orchestration

**Decision:**

- **Defaults per role:** 80 calls for the executor, and 65 for the planner and the reviewer. `createLLMAgent` and `LLMAgent` take one number, 65 by default.
- **`createLLMOrchestrator`'s `maxSteps`** takes one number for every role, or a number per role (`RoleSteps`), with no upper bound. A role left out keeps its default. A role that does not exist, such as a typo, is refused.
- **The CLI** reads its settings from `~/.config/mikode-harness/config.json`, keyed by the repository's real path: `commands` and `maxSteps`. That replaces `commands.json`, and the old shape is refused rather than misread.
- **Each step does more work, and the executor knows when to stop:**
  - The model API roles are told to ask for several files or searches in one answer, because each answer is a step.
  - The executor is told to finish as soon as the tests and checks pass and the plan is carried out, without adding work beyond the plan, because the reviewer asks for what is missing.

**Context:** the second live run of #20, after #88, ended the same way as the first. The executor's work was green, and it went on polishing until it hit the limit of 50. That run's learnings are in [`learnings.md`](learnings.md). The user chose:

- to raise the defaults, to 80 for the executor and 65 for the others;
- to make the limits configurable, per role, from the API and the CLI, with no upper bound;
- to tell the executor when it is done;
- to ask for reads in parallel.

**Alternatives considered:**

- **One number, raised again.** It needs one change, but every task larger than the last one would need another raise, and nobody could adjust it without a release.
- **A final call without tools at the limit.** It would keep a nearly finished run, but changes what `maxSteps` means. Not chosen again.
- **The limit only through the API.** The CLI would stay on the defaults, and the live runs that found the problem could not raise it.

**Consequences:**

- `maxSteps` used to reach only the executor; now one number applies to every role. That is a change of behavior inside #52's breaking release.
- `RoleSteps` joins the public API.
- The CLI's users move their `commands.json` to `config.json`, under `commands`.

## A consumer narrows a model and an effort per provider, with one pair of narrowers per path

tags: #mikode-harness #public-api #provider-integration

partially superseded by: "Claude's aliases name the 5.5 models on both paths, and Haiku executes on Anthropic" (below) — Claude Haiku now takes an effort on the model API, so it is no longer an example of a pair refused when the agent is built.

**Decision:** `src/index.ts` exports the models and efforts each provider takes, on each path, and narrowers built on them:

| Path                         | Lists                                  | Narrowers                                                                  |
| ---------------------------- | -------------------------------------- | -------------------------------------------------------------------------- |
| Agent SDK (`createAgent`)    | `agentModels`, `agentReasoningEfforts` | `isModelOf(provider, value)`, `isReasoningEffortOf(provider, value)`       |
| Model API (`createLLMAgent`) | `llmModels`, `llmReasoningEfforts`     | `isLLMModelOf(provider, value)`, `isLLMReasoningEffortOf(provider, value)` |

- **The lists are the arrays the engines and clients already validate against,** so adding a model is still a change in one file.
- **Each pair lives beside its path's factory:** `agentFactory.ts` and `agentLLMFactory.ts`.
- **A narrower narrows to that provider's union,** so a consumer drops its cast.
- **Each narrower checks one value.** A pair can still be refused when the agent is built, such as `gpt-5.6-luna` with `ultra`, or any effort for Claude Haiku on the model API. So is a value that skips the narrowers.
- **The two paths keep their own lists,** as "Providers are named after the company" decided. Today they hold the same names except Codex's `ultra`, and a test fails if they drift apart.

**Context:** #20. "Stable publication starts at `1.0.0`" deferred a model narrower until a consumer needed one, and harness-cli does. The harness's own executor wrote it through `--llm`, as the live test of #52.

- In the first run, the executor took a list, as in `isModelOf(agentModels[provider], value)`. The user chose the provider instead, with one pair of functions per path.
- The third run, which the reviewer approved, built that shape.

**Alternatives considered:**

- **A list as the first argument.** One pair serves both paths, but it is a renamed `isOneOf`, and a consumer can pass the wrong list. Rejected by the user.
- **One pair with a path option,** such as `isModelOf(provider, value, { path: 'llm' })`. That is one parameter more on every call, against one function more per path. The user chose two functions.
- **One list per provider for both paths.** It would remove the drift, but `src/llm` would then import the engines it replaces.

**Consequences:** additive, so it would ship as a minor change on its own. Four functions and four lists join the public API. A model added to one path only has to change the drift test on purpose.

## Prose files show their long lines whole

tags: #mikode-harness #tools

**Decision:**

- **The limit depends on the file.** A line the model reads is cut at 5,000 characters in Markdown and plain text (`.md`, `.markdown`, `.mdx`, `.txt`), and at 300 in every other file.
- **One limit for every tool.** `readFile`, Claude's `view`, the matches `searchText` returns and the lines an edit returns all use the same per-file limit, from `maxLineLength` in `src/tools/domain/lineLength.ts`.
- **A cut line is still marked,** with `…` and a count, as before.

**Context:** in the third live run, 9 of 22 patches failed. The model's reasoning shows why for about four of them: the rows of the module table in `docs/architecture.md` are up to 3,217 characters long. Cut at 300, a row could not be copied into a patch's context, so the patch never matched. Measured in this repository, `docs/architecture.md` has 12 lines over 300 characters and `docs/decisions.md` has 187, against 3 in every TypeScript file together. Long lines are a property of prose, which keeps a paragraph or a table row on one line. The cut exists for code, where one line can be a whole minified bundle. See [`learnings.md`](learnings.md).

**Alternatives considered:**

- **No cut for small ranges, in any file.** Rejected by the user: a minified file is a single line, so reading a small range protects nothing.
- **No cut at all in prose files.** That would solve the case seen, but a generated Markdown file with enormous lines could fill the context. 5,000 characters covers the longest line here and still bounds that.
- **A linter that keeps prose lines short.** It would only help the repositories that adopt it, not any project the harness works on.

**Consequences:**

- A prose line up to 5,000 characters can be copied into an edit, so `apply_patch` and `str_replace` can change it.
- A page of 200 prose lines can now be about 16 times larger than before, at worst.
- Long lines in code, such as a long string literal or a JSON fixture, are still cut at 300, and cannot be patched whole.

## Each role is told whether the tests were run

tags: #mikode-harness #orchestration #llm

partially superseded by: "The reviewer takes from the executor whether the tests pass, and is never told they did" (below) — with a command, the reviewer is no longer told that the tests passed; the version without one is unchanged.

**Decision:**

- **Two versions of the executor's and the reviewer's instructions,** chosen by `createLLMOrchestrator` when it builds the roles.
  - **The executor has a command** (`runCommand` is among its tools): the executor finishes only once the tests and checks pass, and the reviewer is told they passed and not to run them again, as in "The live run of #52 decided commands per role, 50 steps, a stop for loops, and each role's end".
  - **The executor has none:** the executor is told it cannot run the tests or checks, finishes once the plan is carried out, and says in its summary that they were not run. The reviewer is told nobody ran them, judges from the code whether the tests would pass, and does not approve a change whose tests could not.
- **Any command counts.** The harness cannot tell which command runs the tests, so an executor with only `issue` gets the first version.
- **The Agent SDK path keeps the first version.** Its executor has a shell, so it can always run them.
- **A caller's `systemPrompts` still replaces either version** word for word.

**Context:** the AI review of #93 found that, without `commands`, the executor was told to finish only on passing tests it had no way to run, and the reviewer to trust that they had passed. That is the default configuration of `createLLMOrchestrator`. The executor would spend its steps looking for a way to test, or finish without testing, and the reviewer would approve on a false premise.

**Alternatives considered:**

- **One wording that holds in both cases**, such as "if you have a command that runs the tests…". It is cheaper, with no branch and one text per role. The user chose two versions, which are more precise and spend no words on the case that does not apply.
- **Leave it for an issue.** It would have shipped the false premise in the release that adds commands.

**Consequences:**

- Each of the two roles has two texts, both tested through the factory.
- An executor whose commands do not include the tests is still told to run them. Telling those cases apart would need commands to declare what they are for.

---

## Issue #89: progress is concise, attributed, and still useful live

tags: #mikode-harness #progress #cli #orchestration

**Decision:**

- A tool owns its short `summary`. The harness computes it once from the model's validated input
  and reuses it for the call's progress events. If a consumer-provided `summarize` fails
  irrecoverably, that failure ends the call before preparation, approval, or execution can leave
  ambiguous side effects.
- `OrchestratorAgent` is authoritative about roles. It uses object spread to make one shallow
  options copy per role, retaining own enumerable string- and symbol-keyed properties, including
  the signal, approval callback, future fields and shared run context, and wraps only `onProgress`
  to overwrite any inner role label.
- The CLI prints one final line per tool, keeps active calls in a spinner, dims operational and
  reasoning text, and supports `--thinking-headings` for heading-only reasoning. A completed write
  keeps its live unified diff below that line.
- A configured command that exits non-zero is a tool error result carrying its `exitCode`. This
  reverses the earlier #72 behaviour that treated such an exit as a successful tool result: the
  model must now see the failure while the progress stream narrates its code.
- The default planner, executor, and reviewer instructions require concise, professional
  communication and stop routine narration. `systemPrompts` continues to replace those defaults
  word for word for consumers that need their own instructions.
- Every OpenAI model-API request asks for a `concise` reasoning summary instead of leaving its
  length on `auto`. This affects both `createLLMAgent` and `createLLMOrchestrator`; the summary is
  optional narration, while the opaque reasoning item used for replay is unchanged.

**Context:** the live validation of #89 needed progress that distinguished the acting role and
the operation without flooding a terminal, while preserving the information needed to understand
file changes and command failures. The summary belongs to the tool rather than the renderer so
every consumer receives the same call description, and role labels belong to the orchestrator
rather than nested agents so an inner value cannot be misleading. Live validation found that
OpenAI's `auto` summaries still narrated routine intentions despite the concise role instructions.
One minimal live request confirmed that `concise` is accepted by each catalogued OpenAI model:
`gpt-6-astra`, `gpt-5.6-sol`, `gpt-5.6-luna` and `gpt-5.6-terra`.

**Alternatives considered:**

- **Let the formatter derive summaries, or retry a failing summarizer.** Rejected: rendering
  would need tool-specific input knowledge, and retrying consumer code after a provider turn could
  replay side effects.
- **Trust role labels from each nested agent.** Rejected: a role's progress must remain
  attributable across retries and later rounds.
- **Drop diffs, or print every active event as a line.** Rejected: the first loses the live view
  of writes, while the second scrolls a terminal and hides the useful final state.
- **Treat a non-zero command exit as successful output, as #72 did.** Rejected: the model needs
  an error result to correct its next action, with the code retained as narration.
- **Keep OpenAI reasoning summaries on `auto` and hide them only in the CLI.** Rejected: hiding
  them changes presentation but still generates and bills narration that live validation found
  unnecessarily long.

**Consequences:** consumers can render a stable tool lifecycle without knowing tool inputs, and
the CLI remains readable in both normal and heading-only thinking modes. A new option field
continues through the orchestrator without another forwarding change, while role attribution
remains presentation metadata rather than a value supplied by a provider.

## Each call to the model is narrated as a step, with what it sent

tags: #mikode-harness #llm #progress

**Decision:**

- **A `step` `ProgressEvent`.** `LLMAgent` emits one after each call to the model whose answer the client returns, once the call's tokens are counted. That includes an answer the model stopped early, which was billed too. It carries the step number, the call's `tokens` when the provider reported them, and a `StepContext`.
- **A billed answer the client turns into an error is a step too,** such as Claude's `model_context_window_exceeded`: the failure carries what the call spent, and the step carries the same. A request the provider refused before answering spent nothing and is not a step. The cheap summary of what an undo left behind is not a step either, since it is not a call of the run's own model, so after an undo the steps add up to less than the run's total, which stays the authority.
- **`StepContext` counts characters by where they come from:**
  - the system prompt and the tool definitions;
  - the text of prompts and answers;
  - reasoning sent back: only the client's own signed or encrypted blocks, which hold the readable text, since a client drops readable reasoning and another provider's blocks;
  - the input of the tool calls;
  - each tool's results, largest first;
  - the five largest single results, each named by the summary its call got when it ran.
- **Characters, not tokens.** The harness does not tokenize, and the provider's count arrives with the answer. The breakdown says what fills the context; `tokens` says what it cost.
- **Measuring never runs a consumer's summarizer again.** `LLMAgent` keeps the summary each call got when it ran, so a call resent on every step is summarized once.
- **The CLI writes the events to a file** with `--steps <file>`, one JSON line each, and does not print them.

**Context:** #100. The `--llm` run of #22 and #98 resent about 122k tokens of context on each of its 140 steps, and only its total was known. Reading the log showed some causes, such as the architecture document and 25 outputs of `check`, but not how much each weighed. Every lever in #100 needs a before and an after to compare on the same benchmark.

**Alternatives considered:**

- **A debug log behind an environment variable.** It changes no public type, but only this repository could measure. The user chose a public event, which #89 and job-search can use too.
- **Counting tokens per part with a tokenizer.** It would be exact, but per provider, and it would add a dependency. Characters are enough to rank what fills a context.

**Consequences:**

- A `feat`: a new event type, which consumers that switch exhaustively over `ProgressEvent` must ignore, as the type tells them.
- Measuring walks the whole context once per step, which is linear in its size and small next to the call itself.
- `LLMClient` gained an optional `systemPrompt`, which both clients already held, and `providerDataSource`, the one source each sends back.

## A model-backed agent can ask its user what is theirs to decide

tags: #mikode-harness #llm #tools #api-design

**Decision:**

- **`RunOptions.ask`, an `Asker`.** It works like `approve`: a callback per run. It receives one to four `UserQuestion`s, each with two to four options and `multiSelect`, and answers each in order, with an option's label or with the user's own words.
- **`askUser`, the agent's own tool,** offered only in a run given `ask`. `LLMAgent` owns it, as it owns approval, because the answer belongs to the run, not to the agent. A consumer's own tool named `askUser` wins: the agent then offers its own in no run, so the two never meet, and a consumer that already had one keeps building its agent.
- **When to ask is in the tool's description,** so it holds for any agent that has the tool: the shape of a public API or of anything other code depends on, a new dependency, behaviour the request does not ask for, and choices with real trade-offs. Before building on the choice, all questions in one call, and not what the repository or a reasonable default answers.
- **Every role of `createLLMOrchestrator` can ask,** because `OrchestratorAgent` passes each role the run's options.
- **A retry keeps the user's answers.** `RetryingAgent` wraps `ask` with `rememberAnswers` for the whole run: a question asked again with the same words gets the answer already given, and the retried prompt lists what the user answered, so the model does not ask again in other words. The user chose this over asking again, which costs them the same answers twice, and over not retrying after a question, which would give up on a failure a retry fixes.
- **Questions the model wrote wrong go back to it,** with what to fix. An asker that throws, or that does not answer each question with some text, is host code and ends the run with an `UnrecoverableError`.
- **The CLI asks in the terminal.** It numbers the options, and the user answers with a number, several separated by commas for a `multiSelect` question, or in their own words. With piped input it reads nothing and tells the model to decide and say what it assumed.

**Context:** #100. In the `--llm` run of #22 and #98, the planner decided by itself what the user should have: about 20 public exports, the workflow's transitions, its retry policy, and a `decisions.md` entry as if it were the user's. The executor then spent 140 steps building a design nobody had approved. A question at planning time costs one step with a small context; a wrong decision costs the whole run.

The user chose:

- several questions with options, which gathers the doubts into one step and gives the user ordered choices;
- no tool without `ask`. A run with nobody to answer is the one-shot mode CI uses, so an interactive run always has someone;
- all three roles;
- the criteria in the tool's description, not in the orchestrator's instructions, which wait for #22.

**Alternatives considered:**

- **One question per call, or free text.** Simpler to show, but more steps, or choices the user has to work out.
- **A tool that answers "nobody" without `ask`.** It mirrors `approve`, but costs a step and a tool definition every time.
- **The criteria in the planner's instructions.** Stronger for the planner, but they would change the orchestrator before #22.

**Consequences:**

- A `feat`: `RunOptions.ask` and the `Asker`, `UserQuestion` and `QuestionOption` types are new. Nothing is refused: a consumer's tool named `askUser` keeps working, and such an agent does not offer its own.
- A run with `ask` sends one more tool definition on every step.
- Whether the model asks well, neither too much nor too little, is measured by the benchmark of #100, not by the offline tests.

## One read or search returns at most 16 KB, and only the planner learns the repository

tags: #mikode-harness #tools #llm #orchestration

partially superseded by: "An explorer says where the answer is, and the role reads it, several files at once" (below) — the 16 KB bound is per read, and one `readFiles` call can make up to 10 reads, so a tool result can reach 160 KB.

**Decision:**

- **A byte limit as well as a line limit.** `readFile`, in both its versions, and `searchText` return at most 16 KB per call, in whole lines. A read cut short says which lines it showed and where to continue; a search says how many matches it showed and asks to narrow the pattern, the path or the glob. The first line is always shown. Cut by `cutLine`, a line holds at most 5,000 UTF-16 units, so it never exceeds the limit on its own.
- **Each role has its own guidance,** sent after the workspace's roots:
  - **the planner** starts with `AGENTS.md`, which says where the architecture and the decisions are, reads only the parts its task needs, and names in the plan every file to change and what to change in it;
  - **the executor** works from the plan: it reads the files the plan names and only what it needs to change them, and does not study the architecture or the decisions, which the plan already applied;
  - **the reviewer** works from the plan and the changes, and reads what they touch.
- A caller's own `systemPrompts` replaces the guidance, as before.

**Context:** #100. In the benchmark run of #20 on 2026-10-13, one `readFile` of `docs/architecture.md:1-200` brought 53 KB and one `searchText` in `docs/decisions.md` 40 KB. The guidance told every role to start with `AGENTS.md` and the architecture document, so the planner and the executor both read the first 53 KB. Every result stays in the context and is resent on every later step: reads were 38% of the executor's context at its largest.

The user chose 16 KB, the same as a command's output. The user also set the roles' boundary: the planner reads `AGENTS.md`, which must say where the architecture and the decisions are, or something is wrong; the executor and the reviewer receive a plan, and the executor does what the plan says where it says it, without having to understand the architecture.

**Alternatives considered:**

- **32 KB.** Fewer reads for the same file, but half the saving: the architecture document would still bring 32 KB at once.
- **8 KB.** More saving per read, but prose files would take several reads, and every read is a step that resends the whole context.
- **Keep one guidance for all roles, telling them to search the architecture instead of reading it.** It would cut the read, but keep the executor studying the repository, which is the planner's job.

**Consequences:**

- A plan that leaves the executor guessing shows up as an executor that searches, and is the planner's to fix.
- The orchestrator still sends the executor the original request beside the plan. Sending it only the plan is part of the workflows of #22.

## The provider compacts a conversation, only when asked, and the harness never edits it

tags: #mikode-harness #llm #cost

partially superseded by: "Claude's aliases name the 5.5 models on both paths, and Haiku executes on Anthropic" (below) — `haiku` names Claude Haiku 5.5, which compacts, so its client no longer refuses `compactAt`.

partially superseded by: "Compaction is on by default, at a threshold per model, and a context that no longer fits is compacted once" (below) — compaction is no longer off by default, and the threshold travels with each call.

**Decision:**

- **Compaction is the provider's own.** With `compactAt`, the OpenAI client sends `context_management` with a `compaction` threshold, and the Claude client the `compact_20260112` edit under the `compact-2026-01-12` beta. The provider compacts inside the call that passes the threshold and answers with its summary first. The harness never removes or rewrites a part of the context itself.
- **Off by default.** `createLLMAgent` takes one `compactAt`; `createLLMOrchestrator` takes one for every role or one per role, as `maxSteps`; the CLI reads it from the user's configuration. A role without one is never compacted. Each client rejects what its provider cannot take: on Anthropic a threshold under 50,000, and Claude Haiku, whose alias names Haiku 4.5.
- **The conversation keeps every turn.** The summary is a `compaction` part, labelled with its client's source like a `providerData` part. That client sends the conversation from its latest compaction on; another provider's client leaves the part out and sends every turn, so a hand-off between providers loses nothing but the summary.
- **A step narrates what its call sent:** after a compaction, the summary counts as `messages`, and nothing before it counts.
- **Anthropic's compaction is in the usage.** Its top-level counts leave the compaction out, so the client sums `usage.iterations`. The Claude client uses the beta surface for every call, sending the beta header only with `compactAt`, and then marks the system prompt for the cache, which would otherwise not survive the summary.

**Context:** #100 and #48. Compaction of our own (#107) cleared stale tool results and old reasoning once a run's prompt passed `compactAt`. In the benchmark run of #20 at 64k it read 3.10M cached tokens against 1.70M without it, and wrote 561k against 147k: each clearing changed the prefix, so the provider cached it again from there, and the executor read again what had been cleared, in 54 calls against 28. Signed and encrypted reasoning can only be kept or dropped, never edited.

The user's view: the provider knows how to keep its own cache and signed blocks, and the harness would only lose money competing with it. On 2026-10-17 the same run with OpenAI's compaction at 64k compacted the executor once, at 67k: that call reported 67k uncached input tokens, the context fell to 6k, and the executor read nothing again, in 28 calls. It cost about 14% more than not compacting, against about 100% more for ours. The run of #20 never needs compaction at a sensible threshold: the executor peaked at 75k.

**Alternatives considered:**

- **Our own clearing, #107.** Measured above: it rewrites the cache on every clearing.
- **A summarizer of our own.** It would rewrite the whole context with a summary the model did not write, and drop every signed block.
- **Anthropic's compaction on demand** (`compact-2026-09-04`). It lets the caller choose when and keep recent turns, but needs a compaction loop and a newer SDK. Threshold compaction matches OpenAI's, inside an ordinary call.
- **A default threshold now.** Left to the user, after measuring on a task whose context outgrows a sensible threshold.

**Consequences:**

- On OpenAI the call that compacted reported its whole input uncached; Anthropic reports the compaction's own cache reads, not yet measured. Compaction pays only where the context would otherwise keep growing, well past what a task needs.
- OpenAI's usage has no breakdown of the compaction: whether the summary's generation is in it is unknown.
- On Claude Fable 5.1, Opus 5.5 and Sonnet 5.5, thinking from before a compaction is not carried forward: the summary is all the model has of it.
- Marking what to keep before a compaction, by the user or by Jev, can come later: where the call that compacts already loses its cache, changing the context just before it costs no cache of its own.

---

## A workflow is a chain of stages, each with an agent and a context of its own

tags: #mikode-harness #workflow #api-design

partially superseded by: "The harness names no session manager: a consumer stores what it saves" (below) — what this entry leaves to the Session Manager is left to the consumer that stores it; the harness has no such component, and #29 became the issue for delegated agents working in the background.

**Decision:**

- **A workflow works like a middleware chain.** Each stage has a function that creates its agent, a `prompt` built from the stage's input, a `Validator` for the agent's JSON answer, and a `transition` that receives the valid answer and the stage's own input. A stage's agent starts with an empty context and builds its own conversation; only the transition's `input` crosses into the next stage.
- **A stage's agent lives as long as the run.** It is created the first time the stage runs; when the run comes back to the stage, the same agent goes on with its conversation, and the next run creates another. Two runs, even at once, never share a conversation. The workflow records what crossed each stage, its input, output, attempts, usage and transition, in `WorkflowResult.stages`.
- **The types check the chain.** The consumer declares a map from each stage's name to what it receives, and `defineWorkflowStages` binds the stages to it. A `go` to a stage that does not exist, or with an input that stage does not take, does not compile, and neither does a workflow that leaves a stage out. The transitions are `go`, `stop` and `complete`: a typed destination makes `continue`, `skip` and `handoff` the same thing.
- **The validator is the reviewer's own.** `Validator<T>` moves from `src/orchestration/` to `src/shared/` and is exported. A Zod schema fits it with `safeParse(value).data`. An answer that is not JSON or not valid is asked for again with the reason appended, up to `maxAttempts`, as the orchestrator already does for the reviewer.
- **A stop is a result, a failure is a rejection.** `WorkflowResult.status` is `'completed'` or `'stopped'`; every failure rejects with a classified error carrying what the run spent.
- **Progress is two new event types,** `workflowStage` and `workflowTransition`. The agents' own events pass through unchanged, with no stage field: stages run one at a time, so the order tells them apart.
- **A timeout is the consumer's signal.** `AbortSignal.timeout` aborts with a `TimeoutError`, which `isAbortError` now recognizes beside `AbortError`, so a timeout is a cancellation for every agent, not only a workflow.

**Context:** #22. The harness attempted #22 itself in the 2026-10-17 benchmark, twice, at 160 executor steps. One attempt, "compact", typed each stage and checked the stage graph in a factory. The other, "plain", added input and output validators at every boundary, a timeout option and its own progress callback type. This design starts from compact, with plain's stage reports and its tests for timeouts and concurrent runs.

What the user wants from the harness: it does not ship every kind of agent. Its consumers, the CLI and job-search, build and compose their own, and the harness absorbs every problem of talking to an AI. That makes its API simple, with types a consumer understands and good documentation, not a minimal count of exports: five things that each do a lot are harder to use. Breaking changes are acceptable now, before the CLI is brought up to date.

How the user sees a workflow's context: like the orchestrator's roles, each agent has a conversation of its own. When a stage ends, its result is what the next stage starts from, not the original prompt. A round back to a stage goes on with the agent it already created. The workflow knows everything that happened, which is what the Session Manager (#29) will store.

**Alternatives considered:**

- **One agent per stage, built once with the workflow,** as in both attempts. A second run's stages would see the first run's conversation, and two runs at once would write to the same one.
- **A new agent every time a stage runs.** Every stage would start clean, but a stage the run comes back to would forget its previous attempt, which would then have to travel in the input.
- **Names as plain strings,** as in both attempts. A `go` to a misspelled stage, or with an input the stage does not take, would compile and fail silently at runtime.
- **Plain's validators on every stage's input.** With the map of stage inputs, the types check what a runtime validator would; it would only add code.
- **A `stage` field on every existing event,** compact's way. It touches all eleven existing event types for a parallelism the workflow does not have, and it would not tell parallel explorers apart either: they would all run inside one stage.
- **A `timeoutMs` option.** It duplicates what the signal already does, and only for workflows.

**Consequences:**

- The planner's explorers, the next work in this release, must give progress events an origin that tells parallel agents apart; today `agent` names only the orchestrator's three roles.
- A stage's agent conversation, its tool calls and reasoning, stays in the agent and ends with the run. Storing it is the Session Manager's.
- A stage whose agent cannot be built, for example with a model its provider does not support, fails when the run first reaches it, not when the workflow is built.
- A host callback, such as an `ask`, that throws its own `TimeoutError` now passes through as a cancellation, as its own `AbortError` already did.
- `OrchestratorAgent` still runs the fixed planner → executor → reviewer loop. It is retired once that loop is a workflow, not in this change.

## A Claude answer is streamed, so it can be 64,000 tokens long

tags: #mikode-harness #provider-integration #llm

partially superseded by: "Claude's aliases name the 5.5 models on both paths, and Haiku executes on Anthropic" (below) — `haiku` names Claude Haiku 5.5, so the limit is no longer the most the smallest model writes. It stays at 64,000 because no answer has needed more.

partially superseded by: "A run cut by the output limit stays in the conversation" (below) — the limit is 128,000, since Haiku 5.5 at `xhigh` spent 64,000 on one answer.

**Decision:**

- **`max_tokens` is 64,000 on every Claude model.** Adaptive thinking spends from the same budget as the answer, so a hard step at a high effort can need most of it. 64,000 is the most Claude Haiku 4.5 writes, so one value fits every alias; the other models write up to 128,000. A higher limit costs nothing until it is used: Anthropic bills the tokens written, and its output rate limit counts only those, not `max_tokens`.
- **The request is streamed.** The SDK refuses more than about 21,000 output tokens on a request that is not streamed, because it could outlast the ten-minute timeout. The client calls `beta.messages.stream()` and awaits `finalMessage()`, so `LLMClient` still returns the whole answer and nothing above the client changes.
- **A stream that breaks off is recoverable.** Once the stream has its response, the SDK reports any failure, such as a connection lost halfway, as an `AnthropicError` that is not an `APIError`. Before that, such an error is the SDK refusing to send and stays unrecoverable. An error event the API sends mid-stream, such as an overload, is an `APIError` and is classified as before.
- **A broken stream's usage is unreported.** Claude may already have written, and billed, part of the answer, and the client never receives its count, so the run's total becomes unknown instead of counting the call as free.

**Context:** on 2026-10-17 the benchmark of #22 with a Claude Haiku 5.5 executor at `xhigh` stopped both of its runs with `truncated`, after $0.78 and $1.01: one call reached the 16,000 tokens the client allowed. The limit was set at 16,000 only because the request was not streamed; see "The Claude client follows the OpenAI client's rules, and the model contract held".

**Alternatives considered:**

- **Each model's own maximum, 128,000 except Haiku 4.5.** No answer in the benchmarks has needed more than 64,000. An answer that runs away writes until the limit, which at 128,000 costs Opus 5.5 $2.56 for that one call.
- **The most a request without a stream allows, about 21,000.** It depends on the SDK's estimate of its timeout, and the step that was cut off can need more.
- **Narrating the text as it streams.** `LLMClient` would need a method that returns events. Nothing consumes text before the answer ends, so it stays out, as in "`LLMClient` does not stream" in the architecture.
- **`max_tokens` as an option.** Still deferred until a consumer needs to vary it.

**Consequences:** an answer that runs away costs up to four times what it did at 16,000 before it stops as `truncated`. The test fakes of the Anthropic SDK answer through `stream()`, and the tests of a broken stream use the real SDK over a fake `fetch`, so a change to how the SDK reports a stream failure fails there. The OpenAI client is unchanged: it sets no output limit, and its SDK refuses no request for lacking a stream.

## The planner and the reviewer send cheaper explorers, all at once, through a tool

tags: #mikode-harness #agent-loops #cost

partially superseded by: "Claude's aliases name the 5.5 models on both paths, and Haiku executes on Anthropic" (below) — an explorer on Claude runs Claude Haiku 5.5 at `medium`, not Haiku 4.5.

partially superseded by: "An explorer says where the answer is, and the role reads it, several files at once" (below) — an explorer reports where the answer is, the files and line ranges, not what the code does, and it also has `readFiles`.

partially superseded by: "An agent is offered to another agent as a tool, and works inside its run" (below) — a `subagent` event also carries the subagent's `name`, which is breaking, and the CLI shows each subagent's messages as well as its calls, in a color of its own.

partially superseded by: "Delegated agents work in the background, and only their answers reach the caller" (below) — the `explore` call answers at once, and each explorer's report reaches the role when that explorer finishes, while the role goes on.

**Decision:**

- **`explore` is a tool of the planner and the reviewer.** One call takes up to 4 questions and runs one explorer per question, all at once, inside the tool, then returns their reports in order, each under its question. The agent loop still runs a turn's tool calls one at a time.
- **An explorer is a new agent for each question.** It runs on its role's provider's cheaper model, Claude Haiku 4.5 or `gpt-5.6-luna` at `medium`. It has only `listFiles`, `searchText` and `readFile`, at most 30 steps, and starts from its question alone. Its instructions tell it to report what it found, with files and lines, and not to plan.
- **It works inside the role's run.** It shares the run's context, so its reads belong to that run. Its usage counts in the run's, whether it answered or failed. A failure becomes its report, so the other explorers' reports are kept. A cancellation ends the call. A report is cut at 16,000 characters, like a read.
- **A tool call that works on the model gets the run's usage and narration.** `ToolCallContext` carries the call's id, a `spend` that adds tokens to the run, and an `onProgress` that never throws. A callback that fails while a tool narrates ends the run once the tool returns, because `LLMAgent` turns any failure inside a tool into a result for the model.
- **Each explorer's events arrive wrapped.** The wrapper is a new `subagent` event, carrying the call's id, the explorer's number and its question, so the events of explorers running in parallel stay apart. `OrchestratorAgent` stamps the wrapper with the role, as it stamps every event. The CLI shows only the explorers' tool calls, as `planner › explorer 2`.
- **The roles are told to explore first.** The guidance of the planner and the reviewer asks them to send the independent questions they have in one call, and to read themselves only what they must see exactly. They keep their own reading tools.

**Context:** the flow the user designed on 2026-10-12 has a planner that can call a cheaper, read-only explorer, and a reviewer that can too. The benchmarks of 2026-10-17 put the planner and the reviewer at 70% to 80% of a run's cost: the most expensive model reads the repository itself, and fills its own context with it. On 2026-10-18 the user asked for the explorers, with an origin on their events that tells parallel explorers apart. `OrchestratorAgent` is unchanged: the tool is given by the factory.

**Alternatives considered:**

- **Running a turn's tool calls in parallel in the agent loop.** Every tool would gain parallelism, but approvals, the order of narration and what a cancellation leaves half done would all change. Parallel explorers inside one tool need none of that.
- **An `explorer` value of `ProgressAgent`.** It does not tell two explorers apart, and widening the union breaks a consumer's exhaustive `switch`.
- **An origin field on every event.** Every event type would change, for an origin that only subagents have.
- **Explorers on the role's own model.** They would save the role's context, but not its price per token.
- **Keeping an explorer's conversation across calls.** Each question stands on its own, and a long conversation is what the explorers exist to avoid.
- **Choosing the explorers' model in the options.** Deferred until a consumer needs it: the cheaper model of each provider is the point of the tool.

**Consequences:**

- Whether the explorers make a run cheaper is not measured yet. It takes a paid benchmark, which the user decides.
- An explorer can be wrong, and the role acts on its report. The tool tells the role to read a file itself when it needs the exact text.
- A callback that fails while the explorers run ends the run only once all of them finish, so they spend until then.
- `subagent` is a new `ProgressEvent` type, which is a minor release. A consumer that ignores unknown types sees none of the explorers' narration.

## The edits run the consumer's formatter on each file they write

tags: #mikode-harness #tools #cost

partially superseded by: "An edit shows the lines the formatter rewrote, and has the file read again" (below) — a creation returned only its size, a change mixed the formatter's lines with the model's, and the next edit needed no read, so the model edited on from what it had sent.

**Decision:**

- **A `formatter` option.** `createLLMOrchestrator` and `createFileTools` take a `Formatter`: an `executable`, its `args`, and optionally `cwd`, `env` and `timeoutMs`. The file's path is always its last argument, relative to `cwd`, so `pnpm exec prettier --write --ignore-unknown` works as it is. The CLI reads it from the repository's `formatter` setting.
- **It runs after the write, on the written file.** Every create or change of the edit tools writes the model's content, then runs the formatter on that file. A delete does not. The edit returns the file as the formatter left it, and the conversation knows that version, so the next edit needs no read.
- **It is recorded like a command.** Only that file is captured around it, and what it changed there is a change `observedBy` the formatter in the history, so `undo` takes back both. It runs without a shell, in the small environment of a command, and has 1 minute per file by default.
- **A failure leaves the file as written.** A formatter that exits with an error, runs past its limit or cannot start does not fail the edit: the model is told, with the last 4 KB of the formatter's output, and reads the file as it is. Only a formatter whose changes cannot be recorded, or that cannot be stopped, fails the edit and stops writing for the run, as such a command does.

**Context:** step 2 of #100. In the `--llm` run of #22 and #98, 28 of 89 `apply_patch` calls failed, and the reasoning named a `format` that had rewritten a file after it was read as one of the causes. In the benchmarks of 2026-10-14 to 2026-10-17 the OpenAI executor still failed 13% to 32% of its patches. The reasoning after 11 of those 64 failures mentioned formatting, a weak signal because only its headings were kept. Each failure is a step that resends the context. On 2026-10-18 the user chose an option of the factories with an executable and its arguments, running after the write, and a file left as written when the formatter fails.

**Alternatives considered:**

- **Marking a configured command as the formatter.** It needs no new option, but only the CLI's configuration has commands by name, and an API consumer would get nothing.
- **A callback that formats the content in memory.** It is the most flexible, but it is consumer code inside every edit, and its failure would end the run as a host failure.
- **Formatting before the write, through standard input.** One write instead of two, but only formatters that read standard input would work.
- **Failing the edit when the formatter fails.** The model would retry an edit that was applied. A formatter that fails on a file mid-change, for a syntax error, would block every step towards fixing it.
- **Capturing every covered file around the formatter, as around a command.** It would record whatever else a formatter touches, at the cost of reading the whole repository on every edit.

**Consequences:**

- It runs without asking the approver, as the edits do, where a command asks on every call. A formatter that loads its configuration from the repository, as prettier does, runs code the model can write there, such as a `prettier.config.js`. It is trusted as "Configured commands are trusted, not sandboxed" says, and is configured only by the consumer.
- An edit that the formatter changes counts as two changes towards the run's limit of 500.
- A formatter that changes files other than the one it was given leaves those changes out of the history.
- The `diff` on the edit's progress event is the model's edit, prepared before the write. The formatting is in the history and in what the model reads, not in that diff.
- Not on Windows yet, as configured commands.
- Whether it lowers the failed patches is not measured yet: it takes a paid benchmark.

## A run stops when a command ends the same way five times in a row

tags: #mikode-harness #llm #tools #cost

superseded by: "A command that keeps ending alike warns the model, then asks the user" (below) — a pass counts only with nothing changed, endings alike count across the whole run, colors and times are left out, and the fifth asks the user instead of stopping.

**Decision:**

- **A run fails with `UnrecoverableError` on the fifth time in a row** that a configured command, called with the same input, ends exactly as it did before: the same outcome, exit code, signal and output. Its duration does not count.
- **In a row for that command.** Calls between it to other tools, or to other commands, do not break the count. Another ending of the same command starts it again, and so does a call to it that never ran a command, such as a denied one.
- **Any ending counts,** a passing one as well as a failing one.
- **Exactly the same output,** compared as the command printed it, the end the model reads and the number of bytes it printed in all.
- **It stops on the fifth,** once its result is narrated, and no later call of that answer runs. The count belongs to the `run()`, so each role's run and each round of the orchestrator start at zero.
- The command tool tells the agent how a call ended through `PreparedCall`, which is internal. A consumer's `Tool` is not counted.

**Context:** step 4 of #100. The `--llm` run of #22 and #98 spent 140 steps with 25 failed checks: the model ran a check, patched, and ran it again while the same error came back. The stop of "The live run of #52 decided commands per role, 50 steps, a stop for loops, and each role's end" catches only the same calls in consecutive answers, so a patch between two checks escapes it. That decision named this extension: comparing results too. On 2026-10-18 the user chose a stop on the same command and output five times, with no token or cost budget, since a run's price cannot be computed, and no time limit. On 2026-10-20 they chose any ending, in a row for each command, an exact comparison, and a stop on the fifth.

**Alternatives considered:**

- **Only failing endings.** A passing check run again after unrelated edits would never stop a run, but a model that keeps rerunning a green check would not be caught either. Not chosen.
- **Five times in the whole run.** It would catch a model alternating between two errors, A, B, A, B, but a long run can come back to an error it saw before and still be progressing. Not chosen.
- **Ignoring the numbers in the output.** Durations and clock times in a test runner's output would no longer break the match, but two errors that differ only in a line number would count as one. Not chosen.
- **Telling the model on the fourth and stopping on the fifth.** It could change its approach or end with a useful summary, at the cost of one more step and one more rule. Not chosen.
- **A token or cost budget, or a time limit.** Rejected by the user: the harness cannot price a run, and a time limit says nothing about progress.

**Consequences:**

- **A command whose output changes on every run never trips it.** Vitest prints its start time and duration, so `pnpm test` failing the same way is not caught while those lines are in the end the model reads; `prettier`, `eslint` and `tsc` print the same text for the same errors. If the paid benchmark shows the test loop escaping, compare with the numbers ignored.
- A model that runs a passing check after every small change, with nothing else the check sees changing, is stopped on the fifth. Format on write makes a separate `format` command after each edit unnecessary.
- A loop between two endings of the same command is not caught; `maxSteps` still bounds it.
- A run stopped this way spends at most the steps up to the fifth run of the command.

## A compaction that failed is left out of the conversation

tags: #mikode-harness #llm #compaction

**Decision:** a Claude compaction block with no summary, its `content` `null` or empty, becomes no part of the answer. The summary is read from the stream's events, not from the SDK's final message: the SDK joins a streamed delta whose `content` is `null` as the text "null", which would pass for a summary. `ClaudeLLMClient` warns through its `ILogger`, and the context goes on whole until Claude compacts it at a later call. Only a compaction with a summary is the point `sentContext` sends from. This refines "The provider compacts a conversation, only when asked, and the harness never edits it".

**Context:** #119, from an external audit of 2026-10-18. The SDK documents a `null` content as a compaction that failed. On 2026-10-20 a live check found that Claude reads such a block sent back as if it were not there, with the same answer and the same input tokens as without it; see "A failed Claude compaction sent back" in learnings.md. The user chose to drop it.

**Alternatives considered:**

- **Sending it back, without taking it as the boundary.** Anthropic's documentation says to send compaction blocks back, and the API accepts a failed one. It changes nothing in what Claude reads or bills, and the conversation would have to hold it as something other than a `compaction` part. Not chosen.

**Consequences:**

- A failed compaction leaves no trace in the conversation, only the warning.
- The next call passes the threshold again, so Claude tries again then.
- What a real failed block carries in `encrypted_content` was not seen: a failure could not be caused on purpose. A block with a summary is kept whatever `encrypted_content` holds.

## The reviewer takes from the executor whether the tests pass, and is never told they did

tags: #mikode-harness #orchestration

**Decision:** the reviewer's instructions no longer say that the executor ran the tests and checks and finished only when they passed. They say what the executor was told: to finish when they pass, or to say which fail and why. Whether they pass is the one thing the reviewer takes from the executor's response. It still does not run them, and it does not approve a change whose response says that any of them fail. This partially supersedes the reviewer's half of "The live run of #52 decided commands per role, 50 steps, a stop for loops, and each role's end", and the version with a command of "Each role is told whether the tests were run".

**Context:** #121, from an external audit of 2026-10-18 (A5). The executor's instructions let it finish with failing tests if it says so, while the reviewer's told it they had passed. A reviewer scripted to approve was accepted by the orchestrator. On 2026-10-20 the user chose to change the instructions only, because `OrchestratorAgent` will be replaced by workflows within a few pull requests.

**Alternatives considered:**

- **Evidence from the harness.** The orchestrator would give the reviewer each command's last run by the executor: its name, its exit code, and whether a file changed after it. Facts instead of the executor's account, at the cost of code in an orchestrator about to go.
- **Evidence and a barrier.** As above, and a task whose last command failed, or whose code changed after its last green run, is not accepted even when the reviewer approves. The user's choice if the orchestrator stays.

**Consequences:**

- Nothing in the harness checks that the tests pass: the reviewer relies on the executor's account of them, and an executor that leaves out a failure is approved.
- `reviewerInstructionsWithoutCommands` does not change: it already says that nobody ran them.

## A run hands over what its model saw only when asked, and a failure to take it is logged

tags: #mikode-harness #llm #debugging

partially superseded by: "The harness names no session manager: a consumer stores what it saves" (below) — what this entry leaves to the Session Manager is left to the consumer that stores it; the harness has no such component, and #29 became the issue for delegated agents working in the background.

**Decision:** `createLLMAgent` and `createLLMOrchestrator` take an `onTranscript` callback. Once a run of `LLMAgent` ends, completed, failed or cancelled, it receives a `Transcript`: the run's `outcome`, the role in an orchestrator or `explorer`, and a `content` of plain JSON with the instructions, the tool definitions, the run's context with the model's answers and the tools' results, and the error. `content` has no stable shape: it can change in any release. A callback that fails is logged through `ILogger.warn`, and the run keeps its outcome. The CLI's `--debug <folder>` writes each transcript to a file, beside every progress event. A `tool` event that ends in `error` also carries, in `error`, what the model was told.

**Context:** the #22 runs of 2026-10-20 failed 8 of 61 patches, and nothing they kept said why: progress events carry no tool output. The user wants to debug the harness when it misbehaves in another project, so the CLI has to keep the evidence when asked. On 2026-10-20 the user chose an explicit callback over a file the harness always writes, everything the model saw over the messages alone, one transcript at the end of each run, and an opaque content, to change if it is ever needed.

**Alternatives considered:**

- **A file per run, always written next to the history's journal.** No option to pass, but every run writes the files the model read to disk. Not chosen.
- **A typed, stable transcript.** It would also serve the Session Manager (#29), but it would freeze the shape of the conversation before #29 is designed. Not chosen.
- **A failing callback ends the run, as a failing `onProgress` does.** That is the rule for host callbacks, but a debugging aid that fails would turn a completed run into a failed one, or hide why a run failed. Not chosen.
- **A transcript after every step.** It would survive a process that dies halfway, at the cost of writing the whole context again on every call. Not chosen.

**Consequences:**

- Each retried attempt has its own transcript, and an explorer's arrives before the run of the role that sent it.
- A transcript holds every file the model read and every command output it saw, and the CLI writes it wherever `--debug` points.
- The transcript of a run that is killed with its process is lost.

## Claude's aliases name the 5.5 models on both paths, and Haiku executes on Anthropic

tags: #mikode-harness #models #orchestration

**Decision:**

- `sonnet` names Claude Sonnet 5.5 (`claude-sonnet-5-5`) and `haiku` names Claude Haiku 5.5 (`claude-haiku-5-5`); `opus` stays Claude Opus 5.5 and `fable` Claude Fable 5.1. One table, `claudeModelIds`, pins them for the Messages API and for the Agent SDK, which is now sent the ID instead of the alias, so both paths run the same model for the same name.
- Haiku 5.5 thinks adaptively, takes a reasoning effort and compacts, so the client no longer refuses either for `haiku`.
- With `provider: 'anthropic'`, the planner and the reviewer are Opus at `high` and the executor is Haiku at `xhigh`, as `gpt-5.6-sol` and `gpt-5.6-luna` are on OpenAI. Before, Sonnet executed.
- Wherever OpenAI runs `gpt-5.6-luna`, Claude runs Haiku 5.5 at the same effort: an explorer at `medium`, and the summary of what was undone at `high`, which replaces the Haiku 4.5 without thinking that the user chose in #81, when Haiku accepted no thinking.

**Context:** on 2026-10-20 the user asked that the Anthropic models be the 5.5 ones from now on, and that the Anthropic roles mirror OpenAI's models: Opus where `gpt-5.6-sol` runs, Haiku where `gpt-5.6-luna` does. In the #22 runs of the same day, Haiku 5.5 at `xhigh` failed 4 of 50 edits, against GPT's 8 of 61 patches, and it ran through a copy of the harness, because no alias named it; see "Two roles on #22 after #100" in learnings.md. The Agent SDK resolves an alias its own way, so `haiku` could still have meant Haiku 4.5 there, which refuses an effort.

**Alternatives considered:**

- **A new alias for Haiku 5.5, keeping `haiku` on 4.5.** No consumer's model would change under it, but there would be two names for a cheaper model, and the older one is dearer: Haiku 4.5 costs ten times as much per token. Not chosen.
- **Sonnet 5.5 as the Anthropic reviewer.** It would make the review cheaper than Opus, but OpenAI reviews with its stronger model. The user chose Opus, to mirror OpenAI.
- **The summary at `low`.** The nearest to Haiku 4.5 without thinking, and cheaper, but unlike `gpt-5.6-luna` at `high`. Not chosen.
- **Leaving the Agent SDK on aliases.** It follows Claude Code's choice of model without a release, but the two paths could then run different models for one name. Not chosen.

**Consequences:**

- Every consumer that names `sonnet` or `haiku`, and every default on Anthropic, now runs a 5.5 model: a change in behavior and cost with no change in the types.
- Haiku 5.5 charges five times as much per token past 100,000 tokens of context, so an Anthropic executor without `compactAt` gets dearer as its context grows. In the #22 run its calls cost about $0.018 each before it compacted at 209,000 tokens, and about $0.001 after.
- Through the Agent SDK, that Claude Code accepts `claude-haiku-5-5` at `xhigh` was not checked: the tests never call a provider.
- A newer Claude model again means editing `claudeModelIds` by hand.

## An explorer says where the answer is, and the role reads it, several files at once

tags: #mikode-harness #tools #agent-loops #cost

**Decision:**

- **`readFiles` reads several files at once.** It takes up to 10 reads, each a file and a range as `readFile` takes, and returns each under a heading such as `== src/a.ts:1-200`. A file it cannot read, because it is missing, refused by the access policy, not text, or out of range, is reported in its place, and the call fails only when it read none. `readFile` stays as it is, beside it.
- **Every role that has `readFile` has it too:** the planner, the reviewer, their explorers, the OpenAI executor and the read-only tools. `createWorkspaceTools` gives it to a consumer, and the tracked version records each file it read, so an edit can follow it. The Claude executor reads with its text editor and has no `readFiles`.
- **An explorer works as a librarian.** Its instructions tell it to answer with where the answer is, each file and the line ranges that matter, with a sentence on what each holds, and not to copy code. The planner and the reviewer are told to ask explorers where something is instead of searching themselves, and then to read the ranges they named in one `readFiles` call.

**Context:** in the #22 runs of 2026-10-20, the planner cost $1.01 on `gpt-5.6-sol` and $2.06 on Opus 5.5, about half of each run. It sent explorers once or twice, and made 38 and 32 `readFile` calls itself. `gpt-5.6-sol` already asked for up to 10 reads in one answer, while Opus mostly asked for one or two, under the same instruction to batch, so each of Opus's 20 steps sent the whole context again; see "Two roles on #22 after #100" in learnings.md. On 2026-10-20 the user chose a second tool over a list in `readFile`, a failed file reported in its place over a failed call, and the librarian's division of work: the explorer finds where the book is, and the planner reads it.

**Alternatives considered:**

- **`readFile` taking a list.** One tool, but a read of one file would go in a list too, and the schema of a public tool would change. Not chosen.
- **The whole call failing when one file cannot be read.** Simpler, but the model would have to read everything again, one step more. Not chosen.
- **Exploring first, then reading freely.** Gentler, but it could add explorers without removing reads. Not chosen.
- **Explorers that summarize the code, as before.** The role would work from reports, but a summary can lose the detail a plan needs, and the planner read the files anyway. Not chosen.

**Consequences:**

- One `readFiles` call can return up to 10 reads of 16 KB each, which the context carries on every step after.
- A consumer that gives an agent `createWorkspaceTools` and a tool of its own named `readFiles` now has two tools with one name, which `createLLMAgent` refuses.
- Whether Opus uses `readFiles`, and whether the planner reads less, is measured by the next #22 runs, not by the tests.

## A run cut by the output limit stays in the conversation

tags: #mikode-harness #llm #agent-loops

partially superseded by: "A command that keeps ending alike warns the model, then asks the user" (below) — a run stopped on such a command is kept too.

**Decision:**

- **A run whose answer stops at the output limit is recorded, and still fails.** The conversation takes its prompt, every step with its tool results, and what the cut answer held: its text and reasoning, narrated as they would have been. The answer's tool calls are left out, since their input may be cut, and so is its provider data, which a provider may refuse to read back incomplete: an OpenAI reasoning item without the item it led to, or a Claude thinking block cut before its signature. An answer left with nothing is not recorded; its run's steps are.
- **Its reads are kept,** as a completed run's are, so the next run can edit from what it read.
- **The failure says so:** "The model stopped with "truncated". The run, and what the answer held before the limit, are kept in the conversation." Any other failed run is still not recorded.
- **Claude may write 128,000 output tokens in an answer,** up from 64,000: every model the aliases name allows it.

**Context:** in the #22 run of 2026-10-20 on the `anthropic` roles, Claude Haiku 5.5 at `xhigh` read 26 ranges without changing a file, and its tenth answer stopped at the 64,000 output tokens the client allowed. The whole run was lost with it, and the transcript did not hold the answer; see "Provider profiles on #22" in learnings.md. On 2026-10-21 the user chose to keep Haiku at `xhigh` and raise the limit for every Claude model, and to keep the cut run in the conversation, whole, so the work can be taken up later and the agent's next call has it.

**Alternatives considered:**

- **Haiku at `high`.** It might not have spent so much on one answer, but one run does not show that `xhigh` caused it. Not chosen.
- **128,000 for Haiku alone.** An Opus answer that reached it would cost about $2.56, but the limit would differ per model. Not chosen.
- **Keeping the cut answer in the transcript only.** It would explain the failure without changing what the conversation holds, but the next run would start over. Not chosen.
- **Keeping only the cut answer.** The next run would read an answer about files and results it never saw. Not chosen.
- **Continuing in the same run,** with a message that the answer was cut. The run could finish, but an answer that keeps reaching the limit would repeat until `maxSteps`. Not chosen.

**Consequences:**

- The conversation now holds one kind of failed run, which a consumer that sends the next prompt continues. A retry of the same prompt after such a failure would follow it; `RetryingAgent` never retries an `UnrecoverableError`.
- The next call reads only the cut answer's text. Its readable reasoning stays in the conversation and the transcript, but neither client sends reasoning text back, and the provider data that would carry it is left out. An answer that was cut while thinking, as Haiku's may have been, gives the next call nothing but the run before it.
- A Claude answer can cost twice as much as before at the limit.

## A command that keeps ending alike warns the model, then asks the user

tags: #mikode-harness #llm #tools #cost

**Decision:**

- **Two endings of a command are alike** when the same call, by tool and input, ended the same way and printed the same. What it printed is compared as a hash of all of it, not only the end its result keeps, line by line and with its standard output and error apart. Colors are left out, and so are the times a known runner prints: its summary (Vitest, Jest, Mocha, pytest, cargo, `Done in`), the duration at the end of a line that reports a test or file with a mark or a status, Node's `duration_ms`, the timestamp `tsc --watch` starts a line with, and `prettier --write`'s time per file. Every other time stays: in `expected 1s, received 2s` it is what failed. A failure is alike whatever changed between: the changes did not reach what it reports. A pass is alike only when nothing changed, since a passing check prints the same whatever it checked.
- **What changed is read from the content, not counted.** The run's journal keeps what each file it changed holds, and `contentState` hashes those paths and states. A file back to what it held before the run first changed it counts as unchanged, so a change and its undo leave the state as it was, and a patch that fails changes nothing. The state is unknown, and a pass never alike, when the command, or one run between, changed something the history cannot copy, or a consumer's `Tool` judged other than `safe` ran between.
- **Every ending of the run counts,** not only those in a row: no other call, and no other ending of the command, starts the count again, so a check that alternates A, B, A stays suspect. A call that never ran a command counts for nothing.
- **The third ending alike warns the model,** in that call's result: how many times, the files changed between the first and the last, and that the user will be asked on the fifth, or that the run will stop, once they let it go on or when there is no `ask`.
- **The fifth asks the user,** through the run's `ask`. The question shows the command, the times, the files changed and the last lines it printed, and says it may be a check that passes after every change. The answers:
  - **Another attempt:** the run goes on, and the model is told to change its approach. The command's count starts again, and the next fifth stops the run without asking. The run may go on once.
  - **Stop:** the run fails, and is kept in the conversation as one cut by the output limit is, so the next prompt continues from it. Its changes stay.
  - **Words of their own:** they reach the model, and the run goes on as with another attempt.
- **With no `ask`,** the fifth stops the run as **Stop** does. The result of the call that stopped it says why, so the next run's model reads it. The calls of the same answer after it do not run, and each gets a result that says so, so the run kept has no call without one.
- **Five answers in a row asking for exactly the same calls ask too,** before the fifth set runs, with the same answers and the same one extension, which a command's loop and this one share. Another attempt runs them, with a note for the model after their results, and the count starts again, as do the counts of the commands among them, so one loop is not judged twice. A stop gives each call a result saying it did not run, the first one saying why, and keeps the run.
- **The count belongs to the `run()`,** as before, and so does the one extension.

**Context:** in the #22 run of 2026-10-20 on the `openai` roles, the executor ran `typecheck` five times with exit code 0, with 21 patches between them, and "A run stops when a command ends the same way five times in a row" ended a run whose tree passed `check` and the tests; see "Provider profiles on #22" in learnings.md. Counting changes would not tell a change from its undo. On 2026-10-21 the user chose a state read from the content, a count per command that nothing else breaks, a warning on the third ending alike and a pause on the fifth that asks them: another attempt, once, or stop with the run kept. They chose to leave colors and times out, and to stop as **Stop** does when no one can be asked. After the review of #130 they chose a hash of the whole output, times left out only where a known runner prints them, and the stop for repeated answers to ask as well, sharing the extension.

**Alternatives considered:**

- **Starting the count again after any change.** A passing check would never stop a run, but neither would the loop #122 was for: a check failing the same way after every patch. Not chosen.
- **Only failing endings count.** No pass would ever be stopped, nor would a model rerunning a green check with nothing changed. Not chosen.
- **Stopping on the fifth, without asking.** The decision before this one. It cannot tell a false alarm from a loop, and the user can. Not chosen.
- **Starting the count again with each extension, or giving two endings more.** The run could go on more than once, but a real loop would ask the user again and again. Not chosen.
- **Not running a command again once nothing changed.** It would save the run, but the model would read an old result as a new one. Not chosen.
- **Comparing the end of the output a result keeps.** Two failures that differ before a shared end, such as a summary, would read as alike. Not chosen.
- **Not counting an output that was cut.** No false alarm, but a check that fails the same way with a long output would never be caught. Not chosen.
- **Leaving out any time, anywhere.** Every runner would repeat, but a value that failed, such as `received 2s`, would be lost. Not chosen.
- **Letting the consumer declare what to leave out, per command.** Exact, but new public API, and a runner not configured would never repeat. Not chosen.
- **Leaving the stop for repeated answers as it was.** A model that reruns a check with nothing between would be stopped before the fifth run, without being asked and without the run kept. Not chosen.
- **Comparing diagnostics, by file, rule and message.** It would tell progress from a change of wording, but only for checks the harness knows, which it does not: commands are the consumer's. Left for later.

**Consequences:**

- A check that passes after every change never stops a run, and one that fails the same way after every change asks on the fifth, as before but with a warning on the third.
- A runner the list does not know keeps its times in the comparison: if it prints a different one each run, its output never repeats, and only the step limit stops a loop on it. The list grows with the runners we meet.
- A line a known runner prints as metadata loses every time on it, such as a test's name that ends with a duration.
- `runCommandProcess` hands every chunk to an `onOutput` callback, so the whole output is hashed as it arrives, keeping no more than 64 KB of a line. A line longer than that is compared as printed, colors and times included, so it hashes the same however its chunks arrived.
- A consumer without `ask` sees the run fail as before, now with the run kept in the conversation.
- A question in the middle of a run waits for the user, as `askUser` already does.
- `RunJournal` gains `appliedPaths` and `contentState`, and `PreparedCall` a `CommandEnding` and `unrecorded`; all are internal.
- A consumer without `ask` sees a run whose answers repeat fail as before, now with the run kept.

## A V4A hunk applies at its first match, and a refused one shows the lines most like it

tags: #mikode-harness #tools #llm #cost

**Decision:**

- **A hunk with no `@@` line applies at its first match** after the hunk before it, as Codex does. The order of the hunks says which of two alike places is meant. A first `@@` line must still appear once.
- **A hunk that does not match shows the lines of the file most like it.** The applier looks for the stretch as long as the hunk that holds the most of its lines, in any order, so a line changed or left out does not hide it. On a tie, it takes the first at or after where the hunk was looked for. The error shows it from the first of those lines to the last, with one line around, at most 16. Before, it showed the 8 lines from where the hunk's first line appeared, and nothing when the file did not have that line.
- **When those lines come before where the hunk was looked for,** the error says that each hunk is found after the one before it and after its `@@` lines.

**Context:** step of #100. In the #22 runs of 2026-10-21, `gpt-5.6-luna`'s `apply_patch` failed 16 of 77 times on the default roles and 37 of 175 on the `openai` ones. 30 of those 53 failures were a hunk that matched more than once, and 18 a hunk that did not match; see "Replayed, the patches that matched twice would have applied as the model meant" in learnings.md. Replayed against the files as they were, 29 of the 30 apply at their first match, and none in a place the model did not mean. On 2026-10-21 the user chose the first match, and an error that shows where the file is most like the hunk.

**Alternatives considered:**

- **Keeping the rule that a hunk must match once.** No change can land in the wrong place, but Luna writes hunks with little context and counts on their order, as Codex reads them, and 57% of its failures were that rule. Not chosen.
- **Trying the next match when a later hunk fails.** It would recover one failure of the 53, at the cost of a search that backtracks. Not chosen.
- **Looking before the cursor for a hunk sent out of order.** It would apply 2 of the 18 that did not match. Not chosen: the error now says the order is wrong instead.
- **Matching while ignoring every space, or a line number copied from a read.** It would apply 2 of the 18, and could take a different line for the one the model meant. Not chosen.
- **Answering a patch that changes nothing as already applied.** 5 of the failures were that, but it would hide that the model lost track of what it did. Not chosen.

**Consequences:**

- A hunk whose context appears twice, and whose order does not tell the places apart, lands at the first without an error. The result of the patch shows the lines around each change, so the model can see where it went, and the history can undo it.
- The error for a hunk that matches more than once no longer exists.
- Finding the lines most like a hunk compares each stretch of the file with it, only when the hunk failed.
- Only OpenAI's `apply_patch` uses this applier. Claude's `str_replace` still needs its text to appear once.

## An edit shows the lines the formatter rewrote, and has the file read again

tags: #mikode-harness #tools #cost

**Decision:**

- **When the formatter changes what an edit wrote,** the edit's response adds the lines it rewrote, numbered as the file now reads them, with two lines around each, and says to read the file again. A creation gets them after its size, a change after the lines around it.
- **The conversation then no longer knows the file,** so the next edit to it is `READ_REQUIRED` until the model reads it.
- **An edit the formatter left as written** returns what it returned before, and the next edit needs no read.

**Context:** step of #100. Replaying the failed patches of the #22 runs of 2026-10-21, 5 of the 18 hunks that did not match expected lines as the model had written them, which the formatter had rewritten, such as a union or a function type put on one line. Two came after a `create_file`, whose response gave only the file's size. Three came after a change, whose response showed the formatted lines among the model's own, with nothing to tell them apart. The conversation already knew the formatted version, so no `STALE_FILE` warned the model. On 2026-10-21 the user chose first to show the rewritten lines. In the paid run that followed, one patch still expected an import as the model had written it, 54 calls after the response that showed it rewritten; see "#22 with hunks at their first match and the formatter's lines shown" in learnings.md. The user then chose to have the file read again as well, keeping the lines, without another paid run.

**Alternatives considered:**

- **Only showing the rewritten lines.** No call more, but a model that edits from what it wrote long before ignores them, as the paid run showed. Not chosen.
- **Only having the file read again.** Cheaper per edit, but the model would have to find in the read what the formatter changed. Not chosen.
- **Only saying that the formatter changed the file.** The cheapest, but it relies on the model reading it again. Not chosen.

**Consequences:**

- An edit the formatter rewrites costs a read more before the next edit to that file: in the `openai` run of 2026-10-21, the formatter rewrote 22 of 138 writes, and 19 of 60 in the run that followed.
- Its response returns more, up to 60 more lines; what does not fit is counted. A change shows the formatter's lines twice: among the lines around the change, and apart.
- Claude's text editor gets the same response and the same read, since both formats run on the same edit engine.

## Undo never takes back a change the history could not copy, and says so

tags: #mikode-harness #recovery #tools

**Decision:**

- **"Absent" and "not captured" are different states.** A covered path the checkpoint could not copy before a command, such as a file over 64 MB, a folder or a link, is never taken as absent. The manifest names those paths as `uncopyable`.
- **A change the history cannot copy is recorded as `unrecorded`,** a journal line with the path and the command it was seen around. That is a path it could copy only before the command, or only after: a file made too large, one too large replaced by a small one, or deleted. One it could copy neither before nor after is not covered, as before: whether it changed is unknown.
- **A move over a run leaves such a path as it is,** undo and redo alike, and names it in `conflicts`, so the move is not `complete`. `conflicts` already meant a change that could not be undone or redone; it now also covers this one, and the public types do not change.
- **It stays in the history.** A run whose only change is `unrecorded` is kept, retention carries the line into the run it chains into, and an observation a dead run left open is settled the same way from its manifest.
- **It is named.** The command's result says that undo leaves those paths as they are, `showChanges` names each one with its command, `HistoryRun.files` lists them, and the note the model gets after an undo says the history could not copy them, not that they changed since.

**Context:** #117, from the external audit of 2026-10-18 (A1). A covered file over 64 MB had no entry in the manifest, so after a command replaced it with a small file the change was recorded as a creation, and undo deleted the file while reporting a complete move. The same gap left a file the command made too large, or turned into a folder, out of the history: the model was told, but undo reported a complete move. On 2026-10-21 the user chose to record such changes and report the move as incomplete through `conflicts`, rather than only leaving them out of the history, or adding a field of its own to `Move`.

**Alternatives considered:**

- **Only leaving them out of the history.** No data lost and a smaller change, but undo would still report a complete move over a change it did not take back. Not chosen.
- **A field of its own on `Move`,** such as `irreversible`. It would tell a file the user edited since from one the history could not copy, at the cost of a new field on a public type. Not chosen: both are files a move left as they were.
- **Copying files of any size.** It would remove the case, but the store would hold a copy of every large covered file for every command. Not chosen.

**Consequences:**

- A command that creates a file over 64 MB is recorded as `unrecorded`, though undo could have deleted it: the history cannot redo it.
- A large file a command rewrites while keeping it over 64 MB is still not covered, and undo never knows.
- The journal on disk has a new line type. A journal written before it has none, and reads as before.

## A run that finished with an observation open is settled, and keeps how it ended

tags: #mikode-harness #recovery #tools

**Decision:**

- **How a run ended and whether its journal is settled are apart.** A run that finishes with an observation still open, such as a command whose files could not be compared after it ran, is recorded with its status and `unsettled` in its `run.json`.
- **`finish` settles it at once,** under the run's own lock, from the observation's manifest, as the next run settles one a dead run left open. If that fails, the failure is logged, the mark stays, and the next run or move settles it first. Settling keeps the run's status and removes the mark. A run that settling at finish finds changed nothing leaves the history, and its turns are untied from it. One settled later is kept, with no changes: the turns of a conversation may name it, and a turn whose run is gone reads as undone.
- **A file that cannot be read while settling is recorded as `unrecorded`,** with a warning, so undo leaves it and reports it, and a file nobody can read never stops every later run from starting. A failure to store what a file holds is not that: it leaves the observation open, and settling it is tried again.
- **What an open observation needs is kept from cleanup:** its manifest and every content in it, until it is settled.
- **Moves settle first,** as they already did for interrupted runs, so undo never reports a complete move over a journal that is not settled.

**Context:** #118, from the external audit of 2026-10-18 (A2). When the comparison after a command failed, the run finished with its observation open. Only runs still `running` were settled, so what the command changed never reached the journal, and undo of that run reported `complete: true` with nothing to undo while the file kept the command's change. On 2026-10-21 the user chose to mark such a run and also settle it when it finishes.

**Alternatives considered:**

- **The mark alone,** settled by the next run or move. Cheap, since the store already reads every `run.json`. Not chosen: the run would wait for the next one even when the failure was passing.
- **Reading the journals** for open observations, with no new field. Not chosen: every run start and every move would read every kept journal, a cost that grows with the history.

**Consequences:**

- When a command could not be confirmed stopped, its run is settled as it finishes, and what the command writes after that is not recorded. The mark alone would have waited for the next run, and recorded more.
- A run that finished, was settled later and changed nothing stays in the history with no files, counts against retention, and an undo over it changes nothing.
- `RunRecord` has an internal field, `unsettled`. A record written before it has none, and reads as before.
- A run an earlier version finished with an observation open carries no mark, so it is never settled. What its observation needs is kept until retention removes the run.
- `FileRecoveryStore.open` takes a `logger`, which the factories and `openWorkspace` pass on.

## The file tools of one run share its write session, each under its own policy

tags: #mikode-harness #tools #recovery

partially superseded by: "An agent is offered to another agent as a tool, and works inside its run" (below) — the session now makes each change and each command alone, so agents of one run can write at once and the history stays exact.

**Decision:**

- **One `WriteSession` per run and history on disk,** whichever set of file tools asks for it. Two sets built apart over one workspace, such as the tools of two stages of a workflow, record one run in one journal, under one lock.
- **The history is named by its physical identity,** `RecoveryStore.workspaceId`, which the recovery layer takes from the real paths of the root and the state directory. Two calls to `createFileTools`, even through a link to the same folder, find the same session. A store object would not do: each opening returns another one.
- **The registry lives in the tools' infrastructure,** a `WeakMap` from the run's `RunContext` to its sessions by `workspaceId`. A session is registered before anything is awaited, and registers its end once with `RunContext.onFinish`. `RunContext` keeps only the run's lifecycle, and knows nothing of `WriteSession` or of files.
- **The journal is shared; permissions are not.** Each set of tools keeps its `FileEditor` with its own policy, so a stage that may write only `src/` still cannot write `config/`, whatever another stage may. Nor are the records of what each agent read: another agent having read a file does not mean this one has seen it.
- **What the session holds is shared with it:** the journal and the lock, the limit of 500 changes, the stop on every write after one that could not be confirmed, and the run's id in the history.

**Context:** #120, from the external audit of 2026-10-18 (A4). Each set of file tools opened its own `WorkspaceWrites`, which kept one session per run in a `WeakMap` of its own. In a workflow (#109), whose stages share one `RunContext`, the second stage with tools of its own opened another session for the same run and workspace, and the lock refused it: its file was never written. `createLLMOrchestrator` gives its roles one shared workspace, so it did not hit this. On 2026-10-22 the user designed the registry, the identity and the split between the shared journal and each set's permissions.

**Alternatives considered:**

- **The sessions on `RunContext`,** through a generic slot. Not chosen: `RunContext` would hold state that belongs to the tools.
- **One store and one `WorkspaceWrites` per workspace for the whole process.** Not chosen: hidden global state that two independent consumers of one process would share without knowing, with the first one's logger.
- **A lock the same run can take again,** with a `finish` that counts its holders. Not chosen: the recovery layer would learn what a run is, deciding the final status of a shared journal is delicate, and it needs a registry per process anyway.
- **Only documenting** that the stages of one workflow must share their file tools. Not chosen: the trap would stay, and two stages could not have different permissions.

**Consequences:**

- Another run has another `RunContext`, so it gets another session, and is still refused while the workspace is busy.
- Sharing a session does not make writes from two stages at once to the same files safe; that needs coordination of its own.
- A run that writes to two histories records a run in each. `RunContext` keeps one run id per history, by `workspaceId`, so neither session overwrites the other's; an agent answers with its own history's, and one that follows none, such as an orchestrator, with the first history the run reached and wrote to.

---

## An agent is offered to another agent as a tool, and works inside its run

tags: #mikode-harness #agent-loops #tool-use #api-design

partially superseded by: "Delegated agents work in the background, and only their answers reach the caller" (below) — a delegation call answers at once, and its agent works in the background while the caller goes on; its answer reaches the caller's model in a message of its own, and the calls of a step no longer run at once.

**Decision:** `agentAsTool({ name, description, createAgent, risk, maxDepth })` turns a consumer's agent into a tool another agent from `createLLMAgent` can call. The rules:

- **The calling model writes the task.** The tool takes one `task`, as `explore` takes questions, and its `description` tells the model when to use it. The consumer declares no input schema and no mapping to a prompt.
- **A new agent for each call.** The `createAgent` option runs on every call, so a specialist starts from its task alone and never shares a conversation across calls. A specialist can come from a package the consumer reuses, or be written in one project.
- **It works inside the caller's run.** It runs in the caller's `RunContext`, so its changes are the same run of the history and one undo reverts both; each agent keeps its own tools' policy and its own reads. Its usage counts in the caller's `tokens`, a failed attempt included. It is asked and approved through the run's `ask` and `approve`; delegating never grants `autoApprove`, which the agent has only if the `createAgent` option gave it.
- **Handing over a task asks no one.** The call is `mutating` unless the consumer sets `risk`, such as `destructive` to approve every task before it is handed over. The agent's own destructive calls are still approved one by one.
- **The calls of one step run at once, writers included.** The agent loop runs the calls of `parallel` tools next to each other together, and every other call alone, in order. The run's `WriteSession` makes each change and each command alone (`exclusive`): an edit prepared from a version another agent changed meanwhile is refused, and that agent reads the file again. The first failure that ends the run stops the others, and the run ends once all of them have; a stop carries no tokens, so the run's usage is then unknown rather than short.
- **Delegation is bounded in depth.** A call deeper than the tool's `maxDepth`, 2 by default, is refused, and the model is told why: planner → coding agent → committer is 2 deep.
- **A failure of the agent is the call's error.** The model reads why and can act on it. A cancellation ends the run, and so does host code failing inside the agent: an approver or asker that throws or answers wrongly, an agent that cannot be created, or one that rejects with an unclassified error. The run's failure carries what the agent spent.
- **Progress and transcripts name the agent.** Each of its events arrives in a `subagent` event with the call's id, `subagent: 1`, the new `name` field, the tool's name, and its task; a subagent's own subagents arrive wrapped again inside it. A transcript it gives carries `delegation`, the tool, the call's id and the subagent's number, which ties it to the caller's transcript. Explorers carry both too, as `explorer`.
- **The CLI shows each subagent as a thread.** Its calls and messages, in a color of its own, labelled with the path of agents that led to it, such as `planner › code 1 › commit 1`. Questions and approvals of agents working at once take turns at the terminal, and an approval waiting its turn finds an "always" given meanwhile. While the user answers, what the other agents narrate waits, and is printed once the answer is given, so neither it nor the spinner overwrites the question.
- **Only on the model APIs.** An Agent SDK agent from the `createAgent` factory runs as its own run, outside these guarantees.

**Context:** on 2026-10-22 the user set the direction of composable specialists: a committer on a cheaper model, a coding agent, a planner, and agents for writing a CV or reading a job offer, each project offering only those it needs, without a change to the harness. `createLLMAgent` already builds an agent from a system prompt and tools, and a consumer could wrap `agent.run()` in `defineTool`. But `Tool.execute(input, signal)` carries no run: the wrapped agent opened a write session of its own, which the lock refused while the caller held the workspace, and its usage, progress, approvals and questions were lost. `createExploreTool` already ran subagents inside the run, for read-only explorers only. #138 recorded the scope, and the user decided the open points that day: the task written by the calling model, no question before delegating, delegations at once with writers included after the costs below were laid out, a depth of 2 that the consumer can change, the name on the `subagent` event, the transcript tied to the call in the same pull request, and the CLI's threads and queue.

**Alternatives considered:**

- **Wrapping `agent.run()` in `defineTool`, documented.** Not chosen: a writing agent is refused by the lock, and its usage, progress and approvals are lost.
- **A consumer input schema and `toPrompt`.** Not chosen by the user: the calling model writes the task, as it does for `explore`.
- **An `agents` option of `createLLMAgent`.** Deferred: a tool beside the others is enough, and the option can wrap the adapter later if use asks for it.
- **Delegations one at a time, or at once only for agents that read.** Not chosen by the user. One at a time needs no lock, and at once only for readers needs none either, but agents that take long to write would wait for each other.
- **Identifying the agent from the `tool` event with the same `callId`,** whose `name` is the tool's. It needs no new field, but every consumer has to keep that pairing to label a thread.
- **A new event type for delegation.** A minor release, but a consumer that does not know it loses all the agent's narration.
- **Widening `ProgressAgent` with specialist names.** Mixes the orchestrator's fixed roles with free names, and is breaking too.

**Consequences:**

- Adding `name` to `subagent` and `delegation` to `Transcript` is breaking: the release is a major one.
- Agents working at once see each other's unfinished work: a test run or a commit can include another agent's partial changes. A long command, such as a test run, holds the other agents' writes until it ends.
- Two agents changing the same file at once: the second's edit is refused, and it reads the file again.
- The caller's own calls never run beside its agents: the calls of other tools in the step wait until the delegations next to them end.
- Approvals and questions can arrive at once. A consumer with one person to ask must queue them, as the CLI does.
- A shared execution budget (#137) is not part of this: a delegation counts its usage in the run, but nothing yet stops a run that spends too much.
- What an agent's commits do on undo is #140.

## Delegated agents work in the background, and only their answers reach the caller

tags: #mikode-harness #agent-loops #tool-use

**Decision:** the agents an agent sends, with `explore` or a tool from `agentAsTool`, work in the background while the agent that sent them goes on. The rules:

- **A delegation answers at once.** Its result tells the model which agents it sent, that each one's answer comes in a message of its own, and that it can say it is waiting when it has nothing else to do. Every other call still runs to the end within its step, one at a time.
- **Only the answer reaches the caller.** When an agent finishes, its answer, or why it failed, goes to the caller's model at its next step, in a `user` message that says it comes from the harness, after that step's tool results. Each answer names the agent, the call that sent it and the start of its task. Nothing else of the agent's work does: not its steps, not its unfinished files. Each `explore` question is an agent of its own, so its report arrives when its explorer finishes.
- **The caller reacts to each answer as it arrives,** not once every agent it sent together has answered.
- **An answer while agents work is a wait.** It is narrated as any `agentMessage`. The run makes no call to the model until the next agent answers, then goes on with it. There is no `wait` tool: answering already waits.
- **The run ends when the caller answers with nothing pending:** no agent working, and no answer it has not read. Its `AgentResponse` is that last answer.
- **Every agent keeps its own limits.** Waiting is a step of the caller's `maxSteps`; a delegated agent has its own, and compacts its own conversation under its own settings. A caller still waiting at its step limit fails.
- **A run that ends stops its agents.** A cancellation, a failure of the run, or a failure inside an agent that ends the run, such as the run's approver failing there, stops every agent still working. The run ends only once each has stopped, so what they changed stays in the run's history, and one undo reverts it with the rest. An agent stopped before it reported its usage leaves the run's unknown. A failure inside an agent stops the other agents at once, and the caller at its next boundary: after its model call or tool, or while it waits. A run kept in the conversation although it failed, cut by the output limit or stopped on a loop, stops its agents before it is recorded, and records what became of each one in a last harness message: the answers that arrived, and the agents stopped before they answered. Otherwise the next run would read that answers are on their way, and wait for them.
- **Agents that write are included.** The run's `WriteSession` already makes every change and command alone.
- **The narration says what runs.** The call's `tool` event ends with the new `status: 'sent'`, emitted before its agents start, so it comes before anything they narrate; it never ends as `completed`, which would read as finished work. A new `subagentEnded` event says when each agent ended: `answered`, `failed`, or `stopped` because the run ended. The CLI shows the call as `↗ … | sent`, each agent's end as a line of its own with its outcome and how long it worked, and, while no call runs, the agents still at work in the spinner.
- **The stuck guard sees agents at work.** While an agent that may run a consumer's tools works, a check passing again is never taken for a loop, since what the history cannot see may have changed.
- **Only the model APIs.** The Agent SDK engines run their own subagents.

**Context:** #138 ran the delegations of one step at once, but the caller waited for every one of them before its next step. On 2026-10-23 the user set #29 to let the caller keep working instead, as a planner studies one area while explorers find two others, a future architecture agent hands two parts of a change to two coding agents, or a CV agent has one agent write the CV and another the cover letter. The user decided: always in the background, only the final answer reaching the caller, reacting to each answer as it comes, an answer while agents work being a wait, the run ending with nothing pending, cancellation on a run that ends, writers included, every agent with its own `maxSteps` and compaction, and the agent's whole work kept for the consumer, through its events and transcript, but never in the caller's conversation. Running several independent runs on one project moved to #28.

**Alternatives considered:**

- **The model chooses per call whether to wait,** as Claude Code's `run_in_background`. Not chosen by the user: always in the background is simpler, and the caller can answer that it waits.
- **Answering once every agent sent together finished.** Fewer steps for the caller, but it waits as long as the slowest agent. The user chose each answer as it arrives: the cost is one more read of the cached context per answer, and the caller uses each result sooner.
- **A `wait` tool.** Not needed: an answer while agents work already waits, and a tool more is one more thing for the model to forget.
- **Cancelling the agents when the caller answers.** Not chosen: the caller would lose the work it waits for. Agents are stopped only when the run ends.
- **The agent's answer as the delegation call's result.** Both APIs need every tool call answered right after it, so a late answer cannot be one.
- **Ending the call's `tool` event only once its agents end,** with no new status or event. Not chosen by the user: the event would no longer say when the model got the call's result, and it would arrive among the caller's later steps.
- **A new event when an agent ends, with the call still ending as `completed`.** Not chosen by the user: a consumer still reads the call as finished work, with a duration of a few milliseconds.
- **Ending the run at once when an agent's failure ends it,** by stopping the caller's model call or tool. Not chosen: the run's own calls keep the run's signal, and it ends at its next boundary.

**Consequences:**

- `status: 'sent'` is a new value of an existing field, which is breaking: a consumer that handles every status must add it. A delegation call's `tool` events end at once, its agents' `subagent` events keep arriving after them, and a consumer learns each agent's end from `subagentEnded`, which a consumer that ignores unknown types can do without.
- Every answer costs the caller a step, which reads its cached context again.
- An answer the caller gives while agents work is a wait, so a planner's whole plan or a reviewer's decision given then is lost unless the model gives it again after the last report. The description of `explore` tells the agent to give its final answer only once every explorer it sent has reported, so the planner and the reviewer read it even when a consumer replaces their prompt. The user chose that on 2026-10-24, from the review of #142, over relying on the model to restate its answer, over the harness keeping the last answer with content, which would make it judge what a wait is, and over a marker for the final answer, which is a `wait` tool in another form. It still depends on the model, and covers only `explore`: a consumer whose agent sends others with `agentAsTool` says the same in its own instructions.
- A run that ends waits for its agents to stop: an agent that ignores its cancellation keeps the run from ending.
- An agent's answer reaches the model as a `user` message. Both APIs accept it after the tool results; Claude joins it to their user turn.
- Saving a run's conversation (#111, #136) must keep each agent's conversation too, tied to its call; a run with agents still working is no safe point to save.

## An agent takes one run at a time, and reads what the user sends meanwhile

tags: #mikode-harness #agent-loops

**Decision:** an agent instance takes one run at a time, and a model-backed run reads what the consumer sends to it while it works. The rules:

- **A second run is rejected.** `LLMAgent`, both Agent SDK engines and `OrchestratorAgent` reject a `run()` that starts while another works on them with `RunInProgressError`, an `UnrecoverableError`, before it sends anything. The orchestrator checks before any role starts, so a second run never stops halfway.
- **The queue is the consumer's.** What the user sends while a run works waits for that run to end and becomes the next turn. The NestJS API (#111) keeps that queue, and every consumer goes through it, the CLI's single-shot mode included.
- **A message the user wants read at once goes through an `Inbox`,** passed in `RunOptions.inbox`, as the TUI would with Ctrl+Enter. `send` returns false once the inbox is closed, and `close` returns every message the run did not keep, which the API queues as the next turn.
- **It is read once the step in progress ends.** Neither a model call nor a tool is cut. The messages go to the model after that step's tool results and agents' answers, in a `user` message that says the user sent them while the agent worked. An answer given before the model read one is a step, not the end of the run.
- **It wakes a run that waits for its agents,** and the model reconsiders with it while they keep working.
- **What the run does not keep stays the next run's.** The last step reads nothing, since no step is left to answer it. A run that ends before it is kept gives back what it read, so a retried attempt reads it again, or `close` returns it.
- **Only `LLMAgent` reads it.** The Agent SDK engines ignore it, the orchestrator passes it to no role, and a workflow to no stage.

**Context:** #28 covers several runs on one project. A consumer that keeps one agent per chat, such as a TUI or the API holding one per session, gets a second message while the first run works: the user types another in the same chat, or writes from the phone while a run the CLI started works. Before this, both runs started from the same turn of the conversation, and the one that finished last silently dropped the other. On 2026-10-24 the user noted that two messages never arrive truly at once: a second one arrives while a run works, so it is queued, or read at once when the user asks. The user decided: the queue in the API, a second `run()` rejected, an inbox passed to `run()`, read after the step in progress, waking a wait, on `LLMAgent` only.

**Alternatives considered:**

- **Queueing in the harness,** with a second `run()` waiting for the first. Every consumer would have it for free, but the user put the queue in the API, which every consumer goes through, so the harness rejects instead.
- **Branches made explicit,** two runs working at once as branches of the conversation, the consumer choosing one. The most complex, and someone must merge or choose them.
- **A method on the agent,** such as `agent.send(text)`. Simpler, but tied to the instance, not to one run. The user chose the inbox passed to `run()`, which belongs to that run and shows in the call.
- **Cutting the model call in progress** and sending it again with the message. Faster to react, but it pays for the call it drops and must handle a half answer. The user chose to wait for the step to end.
- **Reading the inbox in the orchestrator,** in the role at work or always in the executor, or in a workflow's stage at work. Left out: which role or stage should read it is a decision of its own.
- **Leaving concurrent runs as they were.** A turn is lost without a word.

**Consequences:**

- It ships as a `feat`: the user decided on 2026-10-25 that rejecting a second concurrent `run()` is not breaking, since two runs at once on one instance already lost a turn without a word.
- A consumer must not run one agent instance twice at once. A factory given to `agentAsTool` that returns the same agent for every call now fails the second delegation that overlaps another, where before both continued one conversation.
- The orchestrators never read the inbox, so injecting into the CLI's orchestrator needs a decision on the role that reads it.
- Whether a model takes a message read mid-run as the user's latest word, and reconsiders, is for the live round.

## A consumer asks for a worktree, and an agent removes one only when the user asks

tags: #mikode-harness #workspaces

**Decision:** the harness creates a git worktree only when a consumer asks, and never removes one on its own. The rules:

- **The consumer asks with `createWorktree`,** a function of its own: `{ repository, branch, from, path? }` gives back the worktree's real `path` and its `branch`. The consumer gives the path as an agent's root, and can keep it, as the API keeps it with a session, to build the agent again later.
- **On a new branch,** whose name the consumer always gives, started at `from`, which is resolved to a commit first. The folder must not exist or be empty, checked before git runs: git makes the branch before it refuses a folder. The branch is made on its own first, with `git branch`, which refuses one that exists, so the branch is this call's; the worktree is added on it after. A failure deletes that branch only at `from`, which `update-ref` checks as it deletes, and only when no worktree has it, and removes the folder for worktrees it made, when empty.
- **Beside the main folder by default,** in `../<repository>-worktrees/<branch>`, any `/` in the branch made a `-`, or where `path` says.
- **The harness never removes one.** The user cleans them up, or asks an agent to.
- **An agent removes one through `removeWorktree`,** given only when the consumer asks, with `removeWorktree: true` in `createFileTools`, or in `createLLMOrchestrator` for the executor. It removes the folder and every file in it, and never the branch, which keeps its commits.
- **Every call asks the approver,** since it is `destructive`. The request's `worktree`, a typed `WorktreeRemoval`, says what is lost: how many files hold changes no commit has, how many paths `.gitignore` excludes (a folder once), and, with a detached HEAD, how many commits no branch, tag or remote holds. A consumer can decide on it, such as always refusing when something would be lost. What git cannot tell is never taken for nothing: the call is not prepared.
- **What was approved is what is removed.** Once approved, the tool claims the worktree's folder (`FolderClaims`), and checks again the worktree, its HEAD, its branch, the commits at risk and each file `git status` names, by size and time of change; if any changed while the user was asked, it removes nothing, and the model calls it again to have the user asked with what it holds now.
- **No run writes in a worktree being removed.** Every run, and every move through a history, claims the folders it may write, its first root and its other `write` roots, while it holds its workspace, in the state directory's `claims/`. The removal claims the worktree. Each writes its claim before it reads the others', so of two that start at once one sees the other: a removal finds a live claim on a folder that overlaps the worktree and removes nothing, and a run finds the removal's and does not start, with `WorkspaceBusyError`. A claim whose process died, or that this process no longer holds, is not live, and is cleared.
- **A move claims the files it writes** outside the folders its store claims, read from the journal of every run on its route, so an undo or a redo through a history reopened by its first root alone keeps out of a worktree being removed too.
- **In one run, the tools that write to one history may write only where the first set may.** The run claims the folders of the set that started its session; a set built apart that may write elsewhere is refused before the user is asked, and the model is told it is a limit of the harness.
- **A claim that cannot be read refuses the claim being made,** except one gone meanwhile, and a claim being made is released whatever fails after it was published.
- **The rules are written for consumers,** in the README's "Rules for runs that share a folder", and every refusal names its rule, so the model can tell the user why it cannot go on.
- **It refuses** the repository's main folder, a worktree the agent works in (one that holds one of its roots or lies inside one), and a locked worktree.
- **Worktrees need git 2.36 or later,** checked before anything else, since an older git rejects the `-z` of `git worktree list --porcelain -z`. An older git is named in the error, not read as a folder in no repository.

**Context:** #28. Runs that only read never hold the workspace, so several chats can talk or plan on one folder at once without a worktree; two runs that write there take turns. On 2026-10-24 the user decided that a worktree is the consumer's to ask for, since it is often not needed, and that the harness leaves removing them to the user. Later the user added that an agent should remove one when the user asks, with confirmation. On 2026-10-25 the user chose the function, the default folder, a new branch with a name the consumer gives, removing the worktree only, a typed field for the approver, and the tool given only on request. The review of #145 found that an approval could go stale while the user was asked, that ignored files were lost unannounced, that a failed count read as none, and that a failed creation left its branch; the user chose a separate `ignored` count and holding the worktree's history while it is removed. The second review found that the history held was only the worktree's, not a run's whose first root lies inside it, and that the commits at risk were not compared; the user chose a claim on the folder that every run checks, over holding each history found inside, which misses a second root and one made meanwhile, and over leaving the case documented. It also found that what is written inside an ignored folder while the user is asked is not compared, since the folder is never looked into; the user judged it acceptable, since such content, like `node_modules` or a build, can mostly be rebuilt, and chose a warning in the question and in the tool's answer to the model over walking ignored folders or claiming the worktree while the user is asked. The third review found that a run's claim held only the folders of the first set of tools, so a second set with another `write` root, or a move through a history reopened without the run's other roots, wrote unclaimed; that an unreadable claim was taken for a released one; and that a claim whose check failed stayed published. The user judged two runs working on one folder a misuse rather than something the harness must prevent, asked for the limits to be written as rules every consumer can read and every refusal to name, and chose claiming each file a move writes and refusing a set of tools that writes elsewhere, over a claim that grows with each set and over a claim per file. The review of #150 found that `-z` needs git 2.36, so an older git, such as Ubuntu 22.04's 2.34, read as no repository; the user chose requiring 2.36.

**Alternatives considered:**

- **A workspace option,** such as `workspace: { worktree: { from } }`, the agent creating it when built. One step less, but tied to the instance, and building an agent would touch the disk.
- **The harness's state directory, or only where the consumer says,** for the default folder. The first hides the worktrees the user cleans up; the second makes every consumer decide.
- **A detached HEAD.** No branch to name, but commits made there are easily lost.
- **Removing the branch too,** when no other branch holds its commits. Tidier, but deleting a branch is riskier, even approved.
- **A generic `warnings` field on `ApprovalRequest`,** any tool's free text. Reusable, but a consumer cannot decide on it.
- **The tool for every agent that writes in a repository.** Available without setup, but every such agent would see a destructive tool in every call.
- **A default branch name,** such as `worktree-20261025-0230`. Easier, but the names say nothing when the user cleans up.
- **Walking ignored folders** to compare what is in them. Complete, but a `node_modules` holds tens of thousands of files, read twice per removal.
- **A run's claim that grows** with the folders of each set of tools that joins it. Allows any mix of `write` roots, but a claim that changes mid-run can refuse a write after others were made.
- **A claim per file** each change makes. Exact, but it writes to `claims/` on every change, and a command, whose files are known only after it ran, still needs its roots claimed.
- **Reading `git worktree list --porcelain` without `-z`,** one field per line. Works on any git with worktrees, but a path holding a newline is misread as two fields, and the tool could act on the wrong folder.
- **`-z` where git has it, lines where it does not.** Every git works, but two parsers to keep, and the older one has the misreading above.
- **Claiming the worktree while the user is asked,** from the moment the call is prepared. No harness run could change it meanwhile, but every chat working there would wait on the answer, even one that ends in a denial, and prepared calls would need a release for a call that never runs.

**Consequences:**

- Worktrees pile up until the user removes them, and so do their branches, and the history each one kept under the state directory.
- `ApprovalRequest` and the internal `PreparedCall` gain an optional `worktree`. A consumer's approver that shows only `tool`, `input` and `command` still works, without saying what is lost.
- `removeWorktree` needs the first root in a git repository, checked when the tools are created. It reaches a folder outside the agent's roots, which no other harness tool does: the approval is the guard.
- The claims see only runs that keep their history in the same state directory, the default, and no editor or person: what they write after the last check is lost with the folder.
- What is written inside an ignored folder between the question and the removal is lost unannounced, beyond the warning; a change of the folder's own entries still changes its time of change, and the user is asked again.
- Two sets of tools built apart with different `write` roots cannot write in one run to one history; the orchestrator's roles share one workspace and are not affected.
- A worktree inside a writing run's root, or holding one, overlaps it, so a run writing in the main folder blocks removing a worktree placed inside it. The default folder is beside it, so they do not overlap.

## A run belongs to a session, which the history records

tags: #mikode-harness #api-design #workspaces

**Decision:** every run belongs to a `Session`, `{ id, name? }`, which each run that writes records in the workspace's history. The rules:

- **The consumer names it in `RunOptions.session`,** such as the API's session id with a name to show. Without one, the run belongs to the agent's own session, the same for each of its runs.
- **The harness makes one for every agent,** with an id a person can read and say, an adjective, an animal and four digits, such as `smart-hawk-4821`. It serves as the name too: a session without a name is shown by its id. A workflow makes one per run, since each run creates its stages' agents anew.
- **The response returns it,** in `AgentResponse.session` and `WorkflowResult.session`, so a consumer that rebuilds its agent, as the API may per request, passes it back to stay in the same session.
- **An agent another agent started belongs to the outer run's session,** whatever its options say: roles, stages and delegated agents.
- **`HistoryRun.session` names it,** so a host can warn before a move: "the last change is from session «fix README typo»; undo it anyway?". The move itself does not change, and `from` still guards it. A run recorded before this has none, and a run retention chained into another keeps none of its own.
- **A session that is not an object, has a blank id, or has a name that is not text,** rejects the run with an `UnrecoverableError` before anything runs. A blank name is taken as none, as the user chose on 2026-10-25, so a host shows the id.
- **`sessionId` is ours; a provider's is `providerSessionId`.** The Claude Agent SDK's session and Codex's thread stay inside their engine and are never exposed; if one ever must be, it is named `providerSessionId`.

**Context:** #28. A folder's history is one, so in one folder two sessions that write share it, and an undo from either moves back the folder's last run, whoever made it. On 2026-10-24 the user chose to record the session a run came from, with an id of the agent's own by default and one the consumer may pass with a name. On 2026-10-25 the user chose to return it in the response, so a host learns the default one, and an id a person can read, like `smart-hawk-4821`, over a UUID; it is the API's session id, which will also find a session's runs when the API restores sessions. The user named the field `session`, and named a provider's session `providerSessionId`.

**Alternatives considered:**

- **`chat` or `conversation`** for the field. `chat` matches no harness term but the API calls it a session; `conversation` is what `LLMAgent` owns, but an Agent SDK engine keeps none in the harness.
- **A UUID by default.** Unique beyond doubt, but it says nothing to the person reading the warning.
- **The first line of the agent's first prompt as the default name.** Readable, but it writes the user's words into the history, and a first message does not always describe the session.
- **Not returning the default session.** No field more, but a host could not tell its own session from another's.

**Consequences:**

- `RunOptions.session`, `AgentResponse.session`, `WorkflowResult.session`, `HistoryRun.session` and the `Session` type ship as a `feat`; the response fields are optional, so an `Agent` a consumer writes still compiles.
- A default id lives as long as the agent: after a restart, a consumer that did not keep it gets another. There are about 100 million of them (110 adjectives, 104 animals, 9,000 numbers), so two sessions in one workspace's history share an id only by rare chance; a consumer that needs ids unique everywhere passes its own.
- Restoring a session's conversation is not part of this: `LLMAgent` keeps its messages in memory, so the id finds a session's runs, not what was said.

## An agent given a workspace needs tools

tags: #mikode-harness #api-design

**Decision:** `createLLMAgent` refuses a `workspace` given with no tools, with an `InvalidAgentConfigError` when the agent is built. A workspace with only the consumer's own tools is built, and an agent with neither works from its prompt alone, as the README's workflow does.

**Context:** #148. The live run of #28's scenario first passed `workspace` without `tools`, and the agents had none: Claude Haiku wrote a tool call as text, which the run returned as its answer, and nothing warned. The README's worktree example had the same mistake. On 2026-10-25 the user decided that an agent told where to work with nothing to work with makes no sense, that tools of the consumer's own are enough, since the agent still follows the history, and that an agent with neither stays allowed.

**Alternatives considered:**

- **Giving the file tools from `workspace` alone.** No trap, but `createLLMAgent` is synchronous and `createFileTools` is not, and a consumer could no longer choose the tools.
- **Requiring file tools whenever there is a workspace.** Stricter, but it refuses an agent that only follows the history with tools of its own.
- **Refusing every agent with no tools.** It refuses one that works from its prompt, such as a classifier or a reviewer whose input is the text it reviews.
- **A warning in the log.** Nothing breaks, but the run still returns a pretended tool call as its answer.

**Consequences:** it ships as a `feat`, since nobody uses the harness yet. A tool list built empty by mistake is refused too.

## A delegated agent never writes more than the agent that called it, and each orchestrator role takes the consumer's agents

tags: #mikode-harness #agent-loops #tool-use #api-design #security

**Decision:**

- **Each role of `createLLMOrchestrator` takes the consumer's agents,** from `agentAsTool`, through `agents: { planner?, executor?, reviewer? }`, beside its own tools. The planner and the reviewer keep their explorers: a consumer adds agents, and cannot remove them.
- **A delegated agent never writes more than the agent that called it.** The limit comes from the calling agent's `workspace`: only within its `write` roots, and nowhere when it has none, as for the planner and the reviewer; a calling agent with no workspace, such as a coordinator that only hands out tasks, sets no limit of its own. A limit passes down: each agent's is the narrower of its caller's and its caller's `write` roots, as real paths.
- **Checked when a call is prepared,** before anyone is asked: an edit, a command or `removeWorktree` from a set of tools that may write outside the limit is refused, and the model is told why. A command counts as a write, since what it changes is recorded in the history; the check is per set of tools, as the rule that a run's sets of tools write only where the first may.
- **A consumer's `Tool` is checked by its risk,** since where it writes is unknown: under an agent that only reads, a call it judges `mutating` or `destructive` is refused; under an agent that writes, it writes wherever it does, as the consumer built it. Refusing it there too would keep the limit exact, but would refuse every consumer tool that writes, such as a commit tool, to any agent the executor starts.
- **Depth counts from the role,** which is level 0: executor → specialist → committer is 2 levels, within the default `maxDepth`.

**Context:** #138. Its first implementation (#141) gave `createLLMAgent` agents as tools; the criterion of a planner delegating to an explorer and a coding specialist remained, inside the orchestrator, whose roles took no agents of the consumer. On 2026-10-27 the user chose to reuse permissions rather than classify agents: a reviewer that cannot write should not have an agent that writes. A committer after the reviewer's approval, the case that seemed to need one, belongs to #140, whose undo policy its commits must follow. The user preferred deducing the limit from the workspace over a `role` field, since the workspace already declares what an agent may write. A workflow is not an agent and never delegates: its stages' agents do, so the same rule holds there.

**Alternatives considered:**

- **Only the executor takes agents.** Simpler, but the planner could not consult a specialist.
- **Any role takes any agent.** What the issue's criterion literally asks, but an agent that writes, called by the planner or the reviewer, breaks the rule that only the executor changes files.
- **Read-only roles take only agents that do not write.** It keeps that rule, but the harness would have to tell what an agent does, and an agent declares no such thing.
- **A `role` field on an agent,** whose `orchestrator` value skips the limit. Explicit, but it duplicates what the workspace says and can contradict it.
- **A general limit, an agent with no workspace included.** It refuses a coordinator with no tools that hands a task to a coding specialist, which works today.
- **A check per path instead of per set of tools.** A specialist built over a broader workspace could still write inside the limit, but a command's paths are known only after it ran.
- **Counting the orchestrator as a level of depth.** It measures how deep a chain goes, but `maxDepth` would mean different things in and out of the orchestrator.

**Consequences:**

- An agent that only reads and delegated to one that writes now sees its writes refused. It ships as a `feat`, since nobody uses the harness yet.
- A specialist whose tools may write beyond the caller's `write` roots cannot write at all under it, even inside them: give it a workspace within the caller's.
- A specialist under the planner or the reviewer cannot run a command, even one that only reads, such as the tests.
- A limit is compared as real paths: two spellings of one folder are one folder.
- The shared budget of the issue's criteria is #137's.

## Compaction is on by default, at a threshold per model, and a context that no longer fits is compacted once

tags: #mikode-harness #llm #cost #api-design

**Decision:**

- **On by default, at a threshold per model:** 450,000 tokens of context for Claude Opus, Fable and Sonnet and GPT astra, sol and terra, and 125,000 for Claude Haiku and GPT luna. `compactAt` changes it, per agent or per role, and `false` turns compaction off. The explorers compact at their model's threshold.
- **A `Compactor` port on `LLMAgent`, internal for now,** with one mode today: the provider's, which gives its threshold to every call. The client no longer holds a threshold: `send` takes `compactAt`, a number or `now`, and a client that can compact checks a threshold with `checkCompactAt`. A compactor of the harness's own, which compacts in `LLMAgent` before the call, is the second mode (#48's next pull requests).
- **A context that no longer fits is compacted once,** even with compaction off: after a `MaxContextError`, the next step sends the call again with `compactAt: 'now'`, the least threshold the provider takes, and a warning is logged. A second one in a row, a client that cannot compact, or no step left ends the run. The failed call counts in the run's tokens.
- **A `compaction` event** follows the `step` of the call that compacted (for the harness's own compactor, which came later, once its summary is written, with no `step` of its own), with `by` (`provider` or `harness`), `reason` (`threshold` or `maxContext`), and `contextTokens`, the context compacted as the provider reported it: Claude's compaction iteration, or OpenAI's whole input of the call that compacted.

**Context:** #48, decided with the user on 2026-10-26, 2026-10-27 and 2026-10-28. The user's rule: about 40% of a large model's window is the sweet spot, so about 450k on the large models, and a small model compacts sooner, at 125k. The margins are wide on purpose: what went wrong in #107 was compacting, at 64k, file reads the executor then read again. The conversation is never compacted, only the context sent to the model, so what a consumer stores keeps every part (#111). The port stays internal until the harness's own compactors have used it, and may shrink to choosing a mode.

**Alternatives considered:**

- **Off by default,** as decided on 2026-10-17. Nothing changes for a run that never grows, but one that does fails at the window instead of going on.
- **A port only for the harness's own compactors,** with the provider's left in the client as before. Simpler today, but two mechanisms the consumer would see apart.
- **A `compaction: { at, by } | false` option.** It groups the threshold and the compactor, but removes `compactAt`.
- **Failing at once when compaction is off.** It does exactly what was asked, but loses the run.
- **An event with only its type, or without the tokens.** It could never break, but a consumer could not tell who compacted, why, or how much.

**Consequences:**

- A Claude agent now marks its system prompt for the cache on every call, since it compacts by default.
- The Claude client sends the compaction beta whenever the context it sends starts with a compaction of its own, not only when it asks for one: a context compacted once with compaction off goes on under it. Found by the Codex review of #153.
- Forcing a compaction at the least threshold is not yet measured live: whether a provider compacts a context already past its window, and whether OpenAI accepts a threshold of 50,000, are questions for the live round.
- It ships as a `feat`, since nobody uses the harness yet.

## The recent compactor: the agent's own model summarizes, and the last answers stay word for word

tags: #mikode-harness #llm #cost #api-design

**Decision:**

- **A mode the consumer chooses:** `compaction: 'provider' | 'recent'`, beside `compactAt`, for an agent or for every agent of the orchestrator. `provider` stays the default; `jev` comes next.
- **What `recent` keeps word for word:** the run's prompt and the run's last 10 answers, each with its tool results, so a call never leaves its result behind. Earlier runs are always summarized: what is kept starts at the prompt, in order, and a second compaction in the run finds the prompt first. At least one answer is summarized; with none, nothing is.
- **The agent's own model writes the summary,** sent the context as it was last sent, with the same tools, so the call reads it from the provider's cache. After a `MaxContextError`, or when the summary request itself no longer fits, it reads a text transcript of what is summarized instead.
- **In the conversation,** the summary is a `ContextSummaryPart` with copies of what it kept. Every call sends the context from the latest one on (`compactedContext`); the conversation keeps every part it replaced.
- **Signed reasoning is dropped from what is kept,** and the summary is asked to say what the model was thinking there, except in the last answer, whose tool calls the next call answers.
- A summary that is no summary, or that fails in passing on the provider's side (a rate limit, an overload), is logged and not asked for again in that run; any other failure, such as a throwing logger, ends the run like any call's. One that fails after a `MaxContextError` ends the run, with why in the error's `cause` rather than in the log.
- The context's size the compactor measures is the last kept run's: a run that is not kept leaves it as it was, as it leaves the conversation.
- A summary whose kept answers still leave the context past the threshold is logged, and the context is not summarized again in that run unless it no longer fits: each summary costs a whole context, and the next one would keep the same.

**Context:** #48, decided with the user on 2026-10-28. It is the fallback for the Jev compactor and the point Jev's triage is compared against in the live tests. The user chose the agent's own model so the summary reads the cache, and a cheaper model only if the measurements show that the cache is not read. The user chose to keep a copy of what is kept in the summary part, over a mark of where it starts, so a move through the history cannot misplace it.

**Alternatives considered:**

- **Keeping the last N tokens,** estimated from characters. Predictable in size, but the harness does not tokenize.
- **The provider's cheap model for the summary.** Cheaper per token, but it reads no cache of the agent's.
- **A mark of where what is kept starts,** instead of copies. Nothing duplicated, but the context's derivation depends on positions a move through the history can change.
- **Keeping all signed reasoning.** The model keeps it, but a provider may refuse or drop a signed block behind a changed context.
- **Falling back to the provider's forced compaction after a `MaxContextError`.** Already built, but it mixes the two mechanisms in one mode.

**Consequences:**

- A summary costs one more call, with the whole context, mostly read from the cache. Its tokens count in the run's, and no `step` event narrates it.
- The context after a summary differs from the one before it, so the next call writes the cache again from the start.
- Whether a provider accepts the last answer's signed reasoning behind a summary is not yet known: a question for the live round. So is whether a run with too large a last answer can be compacted at all: those 10 answers are kept whatever their size.
- 10 answers is a default of the harness's, not a measured one.

## The Jev compactor: Jev chooses which tool results stay word for word

tags: #mikode-harness #llm #cost #api-design

**Decision:**

- **`compaction: 'jev'`** summarizes as `recent` does, with the agent's own model, but what is kept is chosen by TypeSafe's Jev: the run's prompt, the model's last answer with its tool results, and each earlier tool result Jev scores 2 or more, with its call, in their order. Everything else is summarized, and the summary request names the calls that are kept.
- **One `score` question per tool result,** from 0 ("not needed again") to 3 ("needed word for word"), one request each, a few at once. Jev's state is the run's prompt, the model's last answer as text, and the call with its result, cut to stay within Jev's default 32k tokens a question.
- **Kept by threshold alone,** with no budget: a context whose results Jev keeps whole may not shrink. A triage that keeps every answer whole is logged and not asked for again in that run; once the context no longer fits, whenever Jev's cut would summarize nothing, because Jev kept it all or the last answer, always kept, is the only one, the recent compactor cuts instead, since something must go.
- **Jev sits behind its own port,** `ContextTriage`, so the compactor works the same without it. Without `TYPESAFE_API_KEY`, or when Jev fails, the recent compactor chooses instead, and it is logged; a cancelled run stops.
- **The TypeSafe SDK,** `@typesafe-ai/sdk`, with its logger off, since the console is the consumer's, and the model pinned to `jev-1.14.0`, so a new release does not change what is kept unannounced.
- Jev's tokens are not counted in the run's `tokens`: they are another model's, at another price, about $0.04 per million.

**Context:** #48, decided with the user on 2026-10-28 and 2026-10-29, after a probe of Jev's API (see learnings.md, "A first probe of Jev's triage"). The user chose a score per tool result, kept by a threshold alone, and the recent compactor as the fallback. Whether Jev's choice beats the recent one, and the provider's, is measured in the live round before any default changes.

**Alternatives considered:**

- **Jev judges whole steps,** an answer with all its results. Fewer requests, but one large result decides for the rest.
- **A `noul` or `choice` question.** A yes or no per result is simpler; a score orders them, and its threshold can be moved.
- **A budget of what is kept,** filled in the order of the scores. The context always shrinks, but Jev's judgement is overruled by size.
- **Several results in one request.** Cheaper per result and, in the probe, as consistent, but each question sees the others, and a large result leaves less room for the rest.
- **A plain `fetch` with Zod.** No dependency, but the retries, cancellation and error types are the harness's to write.

**Consequences:**

- A compaction costs Jev's requests, one per tool result before the last answer, cents at most for a 450k context, and their time, before the summary.
- The threshold of 2 and the questions are the harness's, from one probe, not measured on real runs.
- A failed or missing Jev compacts as `recent` does, so the mode never fails because of Jev.
- What the tools read leaves for TypeSafe: Jev is sent each tool result it judges.

## A command's commits belong to the run that ran it, and a move keeps them and names them

tags: #mikode-harness #recovery #git #api-design

**Decision:**

- **Commits are attributed per command.** Around each configured command, the harness reads the branch checked out in the command's folder and its tip. The commits new on it after the command are the run's, counted only when the same branch is checked out before and after and its new tip descends from the old one. A commit made with no branch checked out, or on a branch the command switched to, is not counted, and neither are commits the user makes while the run works, outside its commands.
- **The journal records them,** as one more kind of line, `committed`, so they travel with the run: retention carries them into the run it chains into, and a run that made a commit stays in the history even if it changed no file.
- **A move restores files, not commits: `keep`.** The commits stay on their branch, and the move's `git` names them, one entry per branch of each repository, each commit with the run that made it and whether the move undid or redid it, in every move that goes over such a run. A commit the branch no longer holds is left out.
- **A failure to read git does not stop a command,** since it has run either way: the model is told the history names no commits for it. A failure to record them in the journal stops writing for the run, as for a change.

**Context:** #140, decided with the user on 2026-10-29 and 2026-10-30. Before this, undoing a run that committed restored its files and left its commit unmentioned. This is the first of three pull requests: the `revert` and `reset` policies, and redo and goTo after a revert, come next, then the orchestrator's committer stage. The user chose one `git` entry per branch, so a `revert` that fails in one repository does not hide one that worked in another, and a report in every move, not only in undo.

**Alternatives considered:**

- **Attributing by time,** every commit on the branch between the run's start and end. Simpler, but a commit the user makes meanwhile becomes the agent's.
- **One `git` block for the whole move.** Simpler for a single repository, but one action and one outcome cannot describe several branches.
- **Reporting only when undoing.** Less to read, but a host does not see which commits match the files again after a redo.

**Consequences:**

- Any commit that reaches the branch while a command runs counts as the run's, whoever made it: the commits a `git pull` brings in, one the user makes in that folder meanwhile, or, on a branch with no commit before, every commit a reset brings. The user chose this rule as it is, on 2026-10-30, over excluding what other references already held, which would also leave out a commit the command pushed.
- Each command costs a few `git` calls before and after it, a few milliseconds each.
- A process that dies between a command's commit and its record loses the attribution: the commit stays, unnamed.
- After an undo with `keep`, git shows the restored files as changes against a commit that still holds the run's: the host decides what to tell the user, from `git`.

## Undoing reverts or resets a run's commits on request, and redoing always puts them back

tags: #mikode-harness #recovery #git #api-design

**Decision:**

- **`MoveOptions.commits` chooses what undoing does:** `keep`, the default, `revert`, which adds commits that take them back, or `reset`, which moves the branch back to before them only when no other commit is among them or on top, none is a merge, which a redo could not cherry-pick back, the branch's upstream holds none of them, and the branch is still checked out.
- **Redoing always puts back what an earlier move took back,** whatever the option says: files and commits come back together. After a reset, the branch goes forward to the same commits when it has not moved since; otherwise they are cherry-picked, as new commits, as after a revert. `BranchMove.action` gains `reapply`, and `MovedCommit.original` names the commit a cherry-picked one re-applies.
- **Git never touches the files, only the branch and the index.** A revert or a cherry-pick is merged in memory with `git merge-tree --merge-base`, three ways, as `git revert` and `git cherry-pick` merge, and committed with `commit-tree`; a commit with no parent is merged against a commit of the empty tree. A conflict leaves the branch. This needs git 2.40; with an older git, a revert or a cherry-pick is reported as left, naming the version, while `keep`, a reset and a redo that goes forward after one still work. The branch moves with `update-ref`, only if it is still where the move read it; then the index of the paths that changed is brought to the new tip, except where the user staged something that matches neither tip, or something under or above a path that turns from a file into a folder or back: that is kept, and the logger is told which paths, since the user chose it and nothing in the history holds a copy. Those paths come from `diff-tree`, which compares the stored trees with no rename detection, so a rename updates the index of both paths, and each entry is written exactly with `update-index`, never as a pathspec, which would reach whatever the index holds under a folder. The index is locked as git locks it, from before it is read until the one written replaces it: `index.lock` is created only if no one holds it, the entries are read and written in a copy, written whole rather than split, and the copy replaces the index through the lock. While another git process holds the lock, the branch is left. No hook of the repository runs: a `reference-transaction` or `post-index-change` hook that changed files would write outside the journal while the move restores them. Once the branch has moved, a failure to update the index is a warning, and only a failing logger ends the move, which the next move then reports as stopped. The files are the history's to move, as the journal says: a run that only committed an earlier run's edit, once undone, leaves that edit in place, now a change git shows.
- **When git cannot follow, the branch is left as it was,** and the move reports `outcome: 'left'` with the reason: the branch is not checked out, a merge, rebase, cherry-pick or revert is in progress, the worktree is a sparse checkout or its index holds `skip-worktree` entries, which an index written entry by entry would lose, another git process holds the index, a change does not apply, a commit is a merge, or a reset would drop other commits or published ones. The files move either way.
- **Where each commit is now is read from the moves recorded,** not stored apart, per repository, branch, commit and the run that recorded it: a revert or reset that was done took it back from that branch, and a re-apply put it, or its new commit, back.
- **A move whose process stopped goes on from where git stopped,** recorded branch by branch in the move in progress, with each branch's move recorded before git makes it. A finished branch is not moved again; the one git was moving is reported as moved when it is where git was taking it, and left otherwise; those after it are moved as usual. So the move's report, and the commit states read from it, say what git did.
- **The model is told after every move with commits,** one line per branch and action, in the note about undone turns, or in a note of its own when nothing was undone.

**Context:** #140, decided with the user on 2026-10-29 and 2026-10-30. The second of three pull requests; the orchestrator's committer stage is the third. The first version ran git's own commands before moving the files; the review showed they rewrote files the journal decides, and could abort a cherry-pick of the user's. The second applied each commit's patch to an index of its own; the review showed that a patch placed by its context can land on another block that matches it, changing what the commit never touched, and on 2026-10-31 the user chose `merge-tree` and git 2.40.

**Alternatives considered:**

- **Redo following the option too,** so `keep` would leave reverted commits reverted. The consumer chooses per move, but the default would leave files and commits apart after a redo.
- **Reporting every branch of a cut phase as left.** No state beyond the phase begun, but a branch git had moved was reported as not moved, its commits' state was lost, and a redo then left them off the branch.
- **Always cherry-picking after a reset.** One path, but new SHAs where the originals could come back.
- **`git revert`, `git reset --keep` and `git cherry-pick` in the workspace.** Git's own commands, with its messages and hooks, but they write the files, which may not be what the journal says, and aborting a failed one could abort an operation of the user's.
- **Applying each commit's patch with `git apply --cached`.** It runs on git 2.36, but a hunk is placed where its context matches, which may be another block than the one the commit changed.
- **A temporary worktree for `git revert` and `git cherry-pick`.** Git's own merge on git 2.36, but a checkout of the whole tree on every move, and a worktree to clean up when the process dies.
- **A merge of our own, with `read-tree -m` and `merge-file`.** No newer git, but more code that merges unlike git, with no rename detection or merge drivers.
- **Storing each commit's state apart.** Direct, but a second record that the moves already hold.

**Consequences:**

- A revert or a cherry-pick makes commits as the user, signed when `commit.gpgsign` says so, and no hook runs; an identity git lacks makes the branch left. A revert's message is git's own; a re-applied commit keeps its author and message. Each commit it makes is written in UTF-8, whatever `i18n.commitEncoding` says.
- A change that later commits touched in the same lines does not apply, and the branch is left: there is no merge to resolve it.
- A merge commit is never taken back or re-applied.
- A commit two runs both recorded, such as one a later command brought forward again, is taken back or put back once, and named for each run.
- A branch that git moved before the process stopped may keep the index of its old tip, and the lock git takes on the index: the logger is told, and the user checks `git status`.

## The orchestrator commits what the reviewer approved, with git, and a cheap model writes the message

tags: #mikode-harness #orchestration #git #api-design

partially superseded by: "The phased orchestrator commits at the end, after each phase or as the user chooses, and checks before each commit" (below) — the commit can follow each phase, a barrier of required checks runs before it, and `createOrchestrator`, on the Agent SDKs, never commits.

**Decision:**

- **The harness commits, a model writes only the message.** Once the reviewer approves a run of `createLLMOrchestrator` that changed files, a `committer` agent on the executor's provider's cheaper model, Claude Haiku 5.5 or `gpt-5.6-luna`, with no tools, writes the message from the request, the plan, the diff and the branch's recent subjects. The harness commits with `git commit --only -F <file> -- <paths>`, each path `:(literal)`, not `GIT_LITERAL_PATHSPECS`, which would reach the hooks and make their own patterns match nothing, and with `i18n.commitEncoding=UTF-8`, the message's encoding, after `git add` of the run's new files, so the repository's hooks run and the rest of the index stays as the user left it.
- **The user's yes authorizes it.** The orchestrator asks through `ask`, and only the answer **Commit** commits. The question names what would be committed, every path left out with its reason, and each repository nothing would be committed in. `autoCommit: true` commits without asking. With neither, the stage does not run, and nothing is frozen. No call goes through `approve`: the question already says what would be committed.
- **The commit holds what the reviewer read.** The run's changes are frozen before each review, and the commit checks them again: a repository where the tip or any frozen file changed since, or where the run's history recorded another change since, such as a command of the reviewer's, is left. A path is left out, with its reason, when it held changes of the user's before the run, compared after git's own normalization, or the index holds a version that is neither `HEAD`'s nor the one to commit, which `--only` would replace, or a file of the user's above or below a new one, which its `git add` would drop, changed after the run last changed it, content or mode, was being changed or changed by someone else while the run worked, the history could not copy it, or git holds a link or a submodule there. Paths git ignores, and paths `HEAD` already holds, such as those a command of the run committed, are dropped. A tracked file that a rule the run added names is not ignored to git, so it is committed, though the agents can no longer read it: the user chose git's rule on 2026-11-01, over leaving it out as the workspace's tools do, which would leave an approved change uncommitted. A repository with no branch, an operation in progress, or a sparse checkout is refused whole.
- **Hooks and filters get a command's environment, and what signing needs.** Every git call of the harness, the committer's, its check that git is ready, which can run `core.fsmonitor`, the moves' `merge-tree`, which runs the repository's merge drivers, and `commit-tree`, which runs `gpg.program`, the ignore rules' `ls-files`, the file tools' git listing and search, which can run `core.fsmonitor`, and `worktree add`, which runs `post-checkout`, runs with the variables a configured command gets, `PATH`, `HOME`, `TMPDIR`, `USER`, `SHELL`, `LANG` and `LC_*`, plus `SSH_AUTH_SOCK`, `GPG_TTY`, `GNUPGHOME`, `GPG_AGENT_INFO` and `XDG_CONFIG_HOME`, so `commit.gpgsign` still works with gpg or ssh, and `GIT_AUTHOR_NAME`, `GIT_AUTHOR_EMAIL`, `GIT_COMMITTER_NAME`, `GIT_COMMITTER_EMAIL` and `EMAIL`, so a CI that names the author there, not in `user.name`, commits as it, which the user chose on 2026-11-02. The provider keys, and every other secret of the process, never reach the repository's hooks and filters. The user chose this on 2026-10-31 over a command's environment alone, which breaks signing, and over the whole environment, which hands the keys to the repository's code.
- **The commit is one of the run's changes.** It runs inside the run's `WriteSession`, holding its write lock, under a `CommandCheckpoint` named for the committer, and its commits are recorded as the run's, so undo keeps, reverts or resets them as for a command's.
- **The run succeeds whatever git does.** A hook that rejects the commit, or nothing left to commit, is reported in `AgentResponse.commits`, with the files changed and approved. A git state the committer cannot read, a `.git` that git does not take for a repository or an index it cannot list included, ends the run with `UnrecoverableError`, and a committer whose model fails ends it as any role's failure does: the user chose that over a rule that would tell a provider's failure from a host's.
- **`ProgressAgent` gains `committer`,** so the committer's narration is stamped like any role's. A consumer that switches over its values exhaustively breaks, so this ships as a breaking change.
- **Only a run of its own.** An orchestrator that runs inside another agent's run, through `agentAsTool`, shares that run, which holds the other agent's changes too, so it never commits.
- **Only `createLLMOrchestrator`, and not on Windows,** where `autoCommit` is an `InvalidAgentConfigError` and the stage never runs.

**Context:** #140, the third of three pull requests, designed with the user on 2026-10-31 (<https://github.com/Mikode13/harness/issues/140#issuecomment-6546950305>) and checked twice with Codex before it was written. The user chose the harness committing over a model that runs git, an answer of the user's over an approval, a success that reports a rejection, and leaving out the paths that held the user's changes.

**Alternatives considered:**

- **A committer model with the `runCommand` tool.** It could split a change or handle a hook's complaint, but it could commit what the reviewer never read, and its commands would need approving.
- **Plumbing without hooks,** `commit-tree` and `update-ref` as the moves of `src/recovery/` use. No hook could change the commit, but the repository's own checks would be skipped.
- **Committing everything staged.** What `git commit` does, but it takes the user's own staged work into the agent's commit.
- **A rejected commit as a `RecoverableError`.** A retry would run the whole orchestrator again for a commit the user can make by hand, after the approved files were already written.
- **Asking through `approve`.** One callback for every risk, but an approver sees one call, not what the commit would hold and leave out.

**Consequences:**

- Each committed run costs one call to the cheaper model per repository, billed in the run's usage.
- A hook or a clean filter can still change what is committed; the report names those paths as `unreviewed`, and the logger is told.
- A change that should be several commits arrives as one.
- Any commit that reaches the branch while git commits counts as the run's, as for a command: one an orchestrator over another folder of the same repository makes at that moment too, which an undo with `revert` or `reset` would then take back with this run. Runs over different folders of one checkout write at the same time, since each holds only its own workspace; a worktree each keeps their commits apart.
- A version of a frozen file that another process stages between the commit's last check of the index and `git commit` is replaced by the file's, with no copy and no report. `git commit` takes the index's lock itself, so the harness cannot hold it from the check to the commit; the window is that of git's own run, as for any tool that commits. The user accepted it on 2026-11-02.
- A hook that needs a variable beyond those, such as `NVM_DIR`, fails, and the commit is reported as rejected with what it printed.
- On Windows, which the harness does not support yet, that environment matches `PATH` by its exact name, which Node gives as `Path`, and leaves out `SystemRoot` and the other variables Windows programs expect, so every git call of the harness would miss them. The user chose on 2026-11-02 to leave it to Windows support, <https://github.com/Mikode13/harness/issues/96>.
- Each git call that reads or stages stops with the run, and fails after two minutes, so a filter that hangs ends the run instead of holding it.
- A consumer that never passes `ask` gets no commit unless it sets `autoCommit`.

---

## A coding run's required checks are verified with real command runs, and the harness runs what is missing

tags: #mikode-harness #orchestration #verification #api-design

**Decision:**

- **The consumer names the checks a task requires,** as an option of the orchestrator, `requiredChecks`, not as a field of the command: the same command can be required in one flow and not in another. Each names a configured command with the exact values of its parameters, `{ command: 'test', values: { suite: 'unit' } }`, and a parameter left out is not given, so `'test'` alone is the whole run, and a run of it on one file never counts for it. An unknown command, a value for what is not a parameter, a wrong value or a missing required one is an `InvalidAgentConfigError` before the agent is built. The formatter is not a command, so it can never count as a check.
- **The evidence is the run's own record of its commands.** Every configured command that runs to an end, whether the model or the harness ran it, is recorded in the run's `WriteSession` with its exact program, arguments and folder, the variables its definition sets, how it ended, and what the files the run changed held then, the history's content hash. A model's account of its checks is never evidence. Codex found on 2026-11-05 that a run with the same line but another `env`, from a command an agent the run delegated to was configured with, counted for the check; the variables are compared too. It also found that a change the history could not copy, such as a link a commit's hook left where a file was, left the hash as it was, so a check that passed before it still counted; each such change now gives a hash of its own.
- **Stale means the content changed.** A check is stale when what the files the run changed hold now differs from what they held when it ran. A change put back to what the check saw keeps it current. A later command that changed something the history could not record makes it `unknown`, and so does writing stopped for any reason, since each stop is a change the history may not hold. A check the harness cannot run then says why.
- **The harness runs what is missing.** A check that is missing, stale or unknown is run by the harness, with no model, through the same `runCommand` tool, so its changes are captured and its commits attributed as for the model's runs. It asks nobody, since the consumer declared it, but keeps to the write limit of an agent that delegated the run, as the model's runs do: a check it may not run keeps its status and says why. A check that failed for the files as they are is not run again: the executor has to change something first. Every check is assessed again once the others ran, since one may change what another saw, and one the harness's own later check made stale runs again, in up to 3 passes, so checks that write, such as a snapshot, settle; checks that keep changing the files end stale, and the barrier unmet. The pipeline's review of #171 found that such a check sent a sound phase back to the executor as a rejection, and the user chose on 2026-11-04 the bounded re-run over not counting that staleness as a rejection, which lets a run go on unmet, and over leaving it to the consumer not to use a check that writes. Each assessment waits for any write of the run still in progress, so a command still running is never read through.

**Context:** #121, delivered inside the phased orchestrator of #167. The user chose on 2026-11-02 the option on the orchestrator over a field of the command, any change over changes inside the check's folder, the harness running what is missing over sending the executor back to run it, the exact values in the configuration over counting only the run with no parameters, and the content hash over any later change.

**Alternatives considered:**

- **A `check` field on `CommandDefinition`.** Everything about a command in one place, but the command's definition, which `createFileTools` shares outside the orchestrator, would carry one flow's policy.
- **Only the whole run counts,** with no values in the configuration. Simpler, but a command with a required parameter could never be a check.
- **Any later change makes a check stale.** Simpler to explain, but an edit and its own revert would run every check again.
- **The executor runs what is missing.** The harness never runs a command on its own, but a model turn would be spent only to start a command.

**Consequences:**

- The checks the harness runs take the time they take, with no tokens.
- A change the run does not record, such as the user's own edit while the run works, does not make a check stale.

---

## The model-API orchestrator runs in phases, as a workflow with code stages

tags: #mikode-harness #orchestration #workflow #api-design

partially superseded by: "The phased orchestrator commits at the end, after each phase or as the user chooses, and checks before each commit" (below) — the commit is no longer asked only once, at the end, and the limits are configurable.

**Decision:**

- **`createLLMOrchestrator` is a workflow of its own stages.** The planner's, the executor's and the reviewer's answers are JSON a validator checks, as any workflow stage's. What is not an agent runs as a code stage: asking the user to approve the plan, marking where a phase begins, the barrier of required checks with the phase's diff, and the commit.
- **The workflow gains code stages,** public: `stage.code(name, { run })` receives the stage's input and the run's options, and chooses the transition itself. A separate `code` binder, rather than an overload of the stage binder, keeps a `transition` with no parameters typed as before.
- **The planner runs again only when asked:** when the executor or the reviewer answers `replan`, saying the plan, not the work, is wrong, or after 2 rejections in a row of one phase. Its phases replace the plan from the phase in progress on. There is no planner pass between phases or at the end.
- **The user approves the plan,** when the run has `ask`: `Approve` carries it out, `Stop` ends the run with nothing done, and any other answer is a correction the planner plans again with, and the user is asked again. A replan is not asked. A run with no `ask` begins at once.
- **The executor gets the plan, never the request.** The planner is told to write each phase so it can be carried out from the plan alone.
- **A phase's required checks that do not pass count as a rejection,** so a phase that never passes them reaches the planner, and then the end of the run, instead of looping.
- **A replan that grows the plan past its phase limit ends the run unfinished,** never asked again, even when the planner's answer alone is past it. A first plan past the limit is an invalid answer, asked again like any other. The user chose this on 2026-11-03, after Opus found that a replan's answer past the limit was retried and could throw, while one that only grew the total ended the run. The alternatives were holding a replan to the phases left and asking again, which can still throw once the attempts run out, and both, which needs the workflow to tell a limit failure from other invalid answers.
- **A phase keeps its mark across a replan.** What the failed attempts changed stays on disk, so the reviewer of the replacement sees it in the phase's diff.
- **Every prompt says how to answer.** The JSON each role answers with is in the prompt of each round, not only in the role's instructions, so a consumer's own `systemPrompts` keep working.
- **Each role keeps its agent across runs,** as `OrchestratorAgent` did, so the CLI's roles go on with their conversations; a workflow's own stages create theirs per run.
- **A code stage's transition stands when the run is cancelled while it runs.** What it did, a commit above all, cannot be taken back, so a `complete` or `stop` keeps its result and the commit's report; a `go` meets the cancellation as the next stage begins. Opus found on 2026-11-03 that the runner's check after the stage threw away a commit already made, which `OrchestratorAgent` kept.
- **The user's corrections of the plan are limited, to 3 by default.** Past them, an answer that neither approves nor stops ends the run with nothing done, and the logger is warned. Opus found on 2026-11-03 that nothing else bounded the plan → approve → plan cycle, so an asker that always gave the same answer, such as `Commit`, kept paying the planner without end. The user chose a limit of its own, `corrections`, over counting corrections as replans, which mixes the user's corrections with the planner's replans, over stopping on a repeated answer, which an asker that varies its answer escapes, and over leaving the loop to the consumer's asker.
- **For now, the commit is asked once, at the end,** and the limits keep their defaults: 2 rejections, 2 replans, 50 phases and 3 corrections. Making both configurable, the barrier before the commit, and the result fields are the next change.

**Context:** #167, the second of its three pull requests. On 2026-11-02 the user chose code stages over passing the run to every stage callback and over a class of its own, and running the planner only when asked over after every phase and over only on escalation.

**Alternatives considered:**

- **The run in every stage callback,** `prompt(input, run)` and `transition(output, input, run)`. A smaller change, but the approval and the barrier would hide inside transitions, never shown as stages in the run's reports and events.
- **A class of its own,** as `OrchestratorAgent`. No change to the workflow, but it repeats the runner's JSON, retry and validation logic, and drops building on the workflow.
- **The planner after every phase.** The plan adapts to what each phase found, but each phase pays a call of the most expensive role.
- **The planner only on escalation.** The cheapest, but the plan never adapts to what a phase found.

**Consequences:**

- The executor answers JSON, so an executor that finishes in prose is asked again, as any stage is.
- A model has to notice that the plan is wrong for the planner to run before 2 rejections.
- `createOrchestrator`, on the Agent SDKs, still runs `OrchestratorAgent`'s rounds.
- `WorkflowStageReport.output` is `undefined` for a code stage, and its `attempts` is 1.

---

## The phased orchestrator commits at the end, after each phase or as the user chooses, and checks before each commit

tags: #mikode-harness #orchestration #git #api-design

**Decision:**

- **`commitQuestion` says when the commit is asked:** `'end'`, the default, once the last phase is approved; `'phase'`, after each phase the reviewer approves; `'plan'`, the user chooses when approving the plan, between committing at the end, after each phase, or not at all. With `autoCommit`, `'end'` and `'phase'` commit without asking, and `'plan'` is an `InvalidAgentConfigError`, since there is no user to choose. A run that cannot commit offers only `Approve` and `Stop`. The user chose on 2026-11-03 to let the user choose in plan mode over an approval that authorizes one commit at the end, which commits a diff the user never saw, and over one that authorizes a commit per phase, which ties when to ask to how many commits.
- **A phase whose commit is declined accumulates into the next.** Its changes stay on disk, uncommitted, and the next commit holds them with that phase's own, since the freeze skips only the files `HEAD` already holds. The user chose this on 2026-11-03 over a decline that stops the commits for the rest of the run, which loses the later phases when only one was unwanted, and over keeping each commit to its own phase, which cannot separate a file two phases changed.
- **Required checks run again before each commit,** not only before the review, since a command of the reviewer's may have changed files. A check that fails then sends the phase back to the executor and counts as a rejection, as a failure before the review does. The user chose this on 2026-11-03 over committing nothing and ending the run unmet, which leaves approved work uncommitted even when the fix is trivial, and over asking whether to commit anyway, which `autoCommit` has nobody to ask.
- **The run ends on the files as they are.** With required checks, the last phase's approval goes through the barrier again even when no commit follows, and a run that ends unfinished runs the checks once more, so `AgentResponse.verification` never reports a check that a later change made stale. The pipeline's review of #171 found that a run with no commit reported the checks from before its last review, and an unfinished one an earlier phase's. The user chose on 2026-11-03 to run them again over re-assessing them without running, which needs a method of its own in the verifier and can end a run unmet over a reviewer's change, and over a final barrier only for completed runs, which leaves an unfinished run with no verification.
- **A hook of the last commit is not checked.** The final barrier runs before the last commit, so what a pre-commit hook changes is not in `AgentResponse.verification`; the commit's report names those paths in `unreviewed`. Codex found on 2026-11-05 that such a hook could leave `verification` met for files that no longer pass. The user chose to document it over checking again after the commit, reported or sent back to the executor: the repository owns its hooks, which lint or format, and what they change is usually meant for the commit.
- **The result reports each phase.** `AgentResponse.phases` holds each phase's goal, its status, `approved`, `unfinished` or `pending`, the executor's summary, its last verification and its commits. `AgentResponse.verification` is that of the files as the run left them, and `AgentResponse.commits` merges every commit of the run, by repository. The user chose this shape on 2026-11-03 over phases with only their goal, status and summary.
- **A later phase's diff starts where the previous phase's review began.** A command the reviewer may run, one with `roles: ['reviewer']` that writes, such as a test that updates a snapshot, and the checks of the barrier after the review, change files after the phase's diff was read; the next phase's diff starts there, not where the phase begins, so every change a commit holds was in some reviewed diff. The first phase's starts at the run's start, so what a command of the planner's wrote before the plan was approved is reviewed too; inside another agent's run, which never commits, it starts where the record stood when the plan was approved, since that record holds the other agent's changes too. The pipeline's review of #171 found that such changes reached a later commit in no diff. The user chose this on 2026-11-05 over a separate, labelled block for them, which the authors below make clear enough, over leaving them out of the commit, which needs each change attributed and drops a legitimate fix of the reviewer's, and over an issue for later.
- **Each recorded change names who made it.** The journal records the `authors` of each change, a list so a change retention chained from several keeps each one: the orchestrator's role whose tool made it, `planner`, `executor` or `reviewer`, an agent that role handed work to through `agentAsTool`, as `executor › commit`, or `harness` for a required check the harness ran or a hook that changed a file while it committed. The diff the reviewer reads, and `showChanges`, say it as `# a.ts: changed by executor`, and `HistoryRun.authors` gives it per file. An agent outside an orchestrator names no author. The author travels in the run options under a private symbol, as the run context does, and in `ToolCallContext`. The user asked for it on 2026-11-05 so the next reviewer can tell whose change it reads, and chose `harness` for its own checks over the phase's role, which hides that the harness ran them, the role and the agent's name for a delegated agent over the role alone, and a public field over keeping it internal, so the CLI can show it.
- **A run that fails after a commit says what it committed.** A classified failure that ends a run which already committed, after an earlier phase, throws `RecoverableCommittedRunError` or `UnrecoverableCommittedRunError`, of the failure's own kind, with its message and cause, the run's `commits`, `phases` and `runId`; a run that committed nothing, and a cancellation, fail as before. The pipeline's review of #171 found that such a run threw with only its tokens, so the consumer could neither report nor undo commits already in git. The user chose on 2026-11-04 a class for each kind over these fields on `RecoverableError` and `UnrecoverableError`, which every engine shares, over a single class of one kind, which turns a fatal failure retryable or a passing one fatal, over ending the run unfinished, which drops the failure's classification, and over only documenting that the commits are in git. A subclass such as `MaxContextError` keeps its message and cause, not its class.
- **The limits are configurable,** `limits: { rejections, replans, phases, corrections }`, each a positive integer, with the defaults of the previous entry. An unknown name or any other value is an `InvalidAgentConfigError`.
- **`requiredChecks` need `commands`.** The harness runs a check through the same `runCommand` tool as the model's, so a run with checks and no commands is an `InvalidAgentConfigError`.
- **`OrchestratorAgent` stays, without the commit.** It runs `createOrchestrator`, on the Agent SDKs, so the subscription keeps working. #167 had planned to remove it; the user chose on 2026-11-03 to keep it for compatibility and to revisit the subscription path once the model APIs work better. The commit and the required checks are only on `createLLMOrchestrator`, since only its executor writes through the harness's own tools.

**Context:** #167, the third of its three pull requests.

**Alternatives considered:**

- **A plan approval that authorizes a fixed commit,** one at the end or one per phase. One question less, but the user commits without seeing the diff, or gets a commit per phase whether wanted or not.
- **Ending the run when the barrier before a commit fails,** or asking whether to commit anyway. Each is simpler, but the first leaves approved work uncommitted, and the second cannot work with `autoCommit`.
- **Removing `OrchestratorAgent`,** as #167 planned. One orchestrator fewer, but the Agent SDK path, and with it the subscription, would lose its orchestrator.

**Consequences:**

- In `'phase'` mode each committed phase costs one call to the committer's model per repository.
- A phase committed before the run ends unfinished stays committed; the response says so, and so does the error of a run that fails.
- A commit can hold several phases, when the user declined an earlier one.
- A check a command of the reviewer's broke costs another executor round and review.

## The CLI shows a run's commits before undoing it, and asks what to do with them

tags: #mikode-harness #cli #recovery #git

**Decision:**

- **`HistoryRun.commits` lists the commits a run's commands made,** per branch of each repository, oldest first, a run retention chained into it included, as the run recorded them. Absent when it made none.
- **`/undo`, and `/goto` back over runs, list the commits of the runs they undo** before asking to go ahead, and only then ask whether to keep, revert or reset them; keep is the default, and an answer that is none of them changes nothing. A move over runs that made no commit asks nothing more.
- **Every move prints its `git`,** one line per branch: what it did with the commits, or that it could not, with git's reason, and each commit by its short SHA and subject, with the commit a cherry-picked one re-applies.
- **A run that fails after committing prints what it committed,** from `RecoverableCommittedRunError` and `UnrecoverableCommittedRunError`, as a run that ends prints its `commits`.

**Context:** #166, a leftover of the review of #163: `/undo` printed where the workspace was and the conflicts, ignored `Move.git`, and always kept the commits. On 2026-11-05 the user chose to ask only when there are commits, which needs the history to say which commits a run made, and to print a committed run's error in the same pull request. harness-cli, the CLI that will replace `cli/`, has no history commands yet, so nothing there is duplicated.

**Alternatives considered:**

- **An argument, `/undo [keep|revert|reset]`.** No change to the harness and no extra question, but the user must know the option exists, and does not see whether there are commits before choosing.
- **Always asking.** No change to the harness, but a question on every move, most of which go over no commit.

**Consequences:**

- `HistoryRun` gains an optional field, a `feat`.
- The commits listed are those the run recorded; a move since may have taken them back, which the move's own `git` then reports.

## A Claude result marked as an error is a failure, classified by its HTTP status

tags: #mikode-harness #agent-sdks #error-handling

**Decision:** `ClaudeAgent` throws on a `success` result whose `is_error` is set, instead of returning its `result` as the answer. The failure carries the result's text as its cause and the turn's usage as its `tokens`, as a failed result already did. Its kind follows `api_error_status`, the way `ClaudeLLMClient` classifies an HTTP status: one a retry cannot fix (400, 401, 403, 404, 413, 422) is an `UnrecoverableError`, and any other, or none, a `RecoverableError`, as provider failures are by default. The list moves to `src/llm/infrastructure/claudeRejectedStatuses.ts`, which both Claude paths import, as they import `claudeModelIds`.

**Context:** #175, its first finding. The SDK reports some failures, such as an invalid key or no credit, as a `success` whose `result` is the error's text. `ClaudeAgent` read only `subtype`, so it returned that text as the agent's answer, and `OrchestratorAgent` would have handed it to the executor as the plan.

**Alternatives considered:**

- **Always recoverable,** as the failed results are. Simpler, but `RetryingAgent` would send an invalid key again on every attempt, each one billed nothing and fixing nothing.
- **A list of its own in the engine.** No import across modules, but the two Claude paths could drift apart on the same status.

**Consequences:**

- A Claude run with a rejected key fails at once instead of answering with the error's text.
- An error with no status, or one such as an overload, is retried as a transport failure.

## The Agent SDK's Claude runs without a turn limit of its own

tags: #mikode-harness #agent-sdks #retry

**Decision:** `ClaudeAgent` no longer passes `maxTurns: 3`. The SDK's own default applies: with no `maxTurns`, its `query()` passes no `--max-turns` to the Claude Code process, and its typings document the option only as "Maximum number of conversation turns before the query stops", with no default of their own. A run is bounded by the caller's `signal`, as `CodexAgent`'s already is, which never had a turn limit.

**Context:** #175, its second finding. The limit had been there since the first version of `ClaudeAgent` and was never recorded here. Reaching it ends the turn with an `error_max_turns` result, which became a `RecoverableError`, so `RetryingAgent` sent the prompt again although the turn may already have written files. Three turns is also short for an executor that reads, edits and tests. The audit marked it to confirm with a live run; none was made for this change.

**Alternatives considered:**

- **A higher limit.** Still a number nobody chose from a measurement, and reaching it would still be retried after the turn changed files.
- **Making the limit an option.** A new public option is a `feat`, and a consumer already bounds a run with its signal.
- **Making `error_max_turns` unrecoverable.** It keeps a limit nobody decided on, and is no longer needed once there is none.

**Consequences:**

- A Claude run that never ends by itself runs until the caller cancels it; the CLI's Ctrl+C does.
- Both Agent SDK engines behave alike on how long a turn may go on.

## The CLI says, when it starts without `--llm`, that nothing asks and nothing undoes

tags: #mikode-harness #cli #security

**Decision:** the default mode stays: without `--llm`, the Agent SDK agents run with their permission checks bypassed in the current folder. The CLI now says so when it starts, in one line through `Output.print`: their changes are not in the history, so `/undo` cannot take them back, and `--llm` asks before each destructive call. The text lives in `cli/startupNotice.ts`, so it is tested apart from `cli/cli.ts`.

**Context:** #175, its third finding. The mode with no safety net is the one that needs no flag, and nothing said so when it started. The decision to run those engines with their bypass stands: nobody answers their own permission prompts in the CLI.

**Alternatives considered:**

- **`--llm` as the default.** Safer, but it needs both API keys where the Agent SDKs run on a subscription, and changes what `pnpm run dev` does for everyone.
- **A confirmation before the first prompt.** It stops the user once per session for something one line can say.

**Consequences:**

- Every start without `--llm` prints one more line.

## The default secrets list closes more credential files, a committed `.npmrc` included

tags: #mikode-harness #tools #security

**Decision:** `isSecretName` also closes, by default:

- `.env-*` and `.env_*`, as `.env.*` already were;
- any name ending in `.env`, such as `prod.env`;
- `.npmrc`, `.pypirc`, `.dev.vars`, `.vault-token`, `.htpasswd`, `.dockercfg` and `credentials.json`, wherever they are;
- names ending in `.tfvars`, `.tfvars.json` or `.kdbx`;
- a private key whose name starts with `id_rsa`, `id_dsa`, `id_ecdsa` or `id_ed25519` followed by `_`, `-` or `.`, such as `id_rsa_work`, but never a `.pub` file, so `id_rsa.pub` stays open.

A template stays open. Its ending, `example`, `sample` or `template`, now counts after any of `.`, `-` and `_`, so `.env-example` is a template as `.env.example` is, and so is `.env.local-example`, which was closed before. `~/.npmrc` and `~/.pypirc` leave the home files list, since their names close them everywhere.

**Context:** #175, its fourth finding: `isSecretName` let `.env-production`, `.env_local`, `prod.env`, a project's `.npmrc`, `.pypirc`, `terraform.tfvars`, `credentials.json`, `.dev.vars` and `id_rsa_work` through. It only matters for a file `.gitignore` does not exclude, but an `.npmrc` with an `_authToken` is often committed. The list still goes by names and places, as "One access policy decides every path a tool reads or writes" (above) chose.

**Alternatives considered:**

- **Reading an `.npmrc` to look for a token.** It would keep a token-free one open, but the policy decides by name before anything is read, and a detector is what that decision ruled out.
- **Closing `.npmrc` only under the home directory,** as before. It leaves the committed one, the case the audit names.

**Consequences:**

- A committed `.npmrc` without a token, such as one that only sets `engine-strict`, is closed too, until the host opens it with `secrets.allow`.
- A folder with one of these names closes what is below it, as `.env/` already did.

## `runProcess` stops the whole process group, and keeps the first megabyte of its error output

tags: #mikode-harness #tools #processes

**Decision:** on POSIX, `runProcess` starts its program as the leader of a process group of its own, as `runCommandProcess` does, and each of its stops, the output limit, a failing `onLine` and the caller's cancellation, sends `SIGTERM` to the whole group. The contract is otherwise the same: a cancellation still rejects with the signal's `AbortError`, which `spawn` raises from its own `signal`, and a missing program still rejects with `spawn`'s error. Of the program's standard error, only the first megabyte is kept and the rest is dropped, without failing it.

**Context:** #175, its fifth finding. `stdout` stopped at 64 MB but `stderr` had no limit, and a stop killed only the program, not what it started: git runs the repository's hooks. Every caller reads only the first line of `stderr`.

**Alternatives considered:**

- **Using `runCommandProcess`.** It already stops a group, with a grace period and a kill, but it also keeps a tail of the output, a timeout and an exit hook that `runProcess`'s callers do not need.
- **Failing a program whose error output passes the limit,** as the standard output does. Its first line is what callers read, and a program that says too much on stderr has not failed.

**Consequences:**

- A program is no longer in the terminal's process group, so a terminal's Ctrl+C does not reach it by itself. In the CLI nothing changes: its readline takes Ctrl+C itself, so no signal reached the program before either, and it cancels the run, which now stops the whole group.
- The program also starts a session of its own, since Node changes the process group only with `detached`, which calls `setsid`. So it has no controlling terminal, and neither has anything it starts: a program that asks on `/dev/tty` fails where it used to ask, such as ssh signing a commit of a history move with a key that has a passphrase and no agent, or git asking for a credential. `git commit` already ran this way, through `runCommandProcess`.
- A grandchild that ignores `SIGTERM` is not killed; nothing waits for the group to be gone, unlike `runCommandProcess`.
- Windows keeps killing the program alone.

## The CLI prints no terminal control sequence a model wrote

tags: #mikode-harness #cli #security

partially superseded by: "An approval shows a hidden character as its code" (below) — what the CLI prints is still cleaned, except the call shown for approval.

**Decision:** `Output.print` and `printError` remove every terminal control sequence before writing: CSI, OSC and the other string commands up to their BEL or ST, other escapes, and every remaining C0 and C1 control character but the line feed and the tab. A carriage return is dropped, so a line cannot overwrite what was printed before it on the same line. `printError` writes what `console.error` showed, the message, the cause and the stack, without colors. The CLI's progress keeps its own colors: `ProgressEventFormatter` cleans every string of an event before it styles it, and prints through `Output.printStyled`, which keeps only color and weight sequences. The cleaning is `withoutControlSequences` in `cli/terminalText.ts`.

**Context:** #175, its sixth finding: text a prompt injection made the model print could hide or rewrite what the terminal shows, such as the lines before an approval question. The CLI's only own sequences are the styles `styleText` writes in `ProgressEventFormatter`; the spinner writes to stdout directly and is unchanged.

**Alternatives considered:**

- **Keeping color sequences in everything `Output.print` writes.** Simpler, but a model's own "conceal" or a color matching the background would still hide the dangerous part of an approval request.
- **Removing every sequence, styles included.** One path, but the CLI would lose the colors that tell agents working at once apart.
- **Escaping the sequences visibly.** It shows the user what the model tried, but fills the terminal with noise for text that is usually harmless.

**Consequences:**

- A model's text loses its own colors, and its carriage returns.
- Anything new that prints with styles must clean what it styles, or print through `Output.print`.

## The harness names no session manager: a consumer stores what it saves

tags: #mikode-harness #architecture #persistence

partially superseded by: "A model-API agent's conversation is saved as a versioned snapshot, and restored through its factory" (below) — a consumer can now save and restore one agent's conversation.

**Decision:** the harness has no Session Manager and its documents name none. It lets a consumer take what an agent needs to continue, and restore it: one agent's conversation (#111), then a composed execution at safe boundaries (#136). The consumer that takes it owns where it is stored, how it is named and listed, how long it is kept and who may read it.

**Context:** earlier entries leave work to "the Session Manager (#29)": what a workflow knows, a stage's conversation, a typed transcript, and the retention of the history. That named a component that was never designed, as if it were part of the harness. #29 itself was given another purpose on 2026-10-23, delegated agents that work in the background, so the reference no longer leads to that work. #111 and #136 already split it: the harness owns the format, its validation and the restore, and whoever stores it owns the rest.

**Consequences:**

- The architecture says that a consumer cannot save or restore a conversation yet, and points to #111.
- The harness learns nothing about who stores a conversation, or why.
- The retention of the history stays as it is, in the harness. Whether a consumer should set it is not decided.
- #111 and #136 still say "Session Manager" for the owner of the storage; they keep their text until they are refined.

## A run's record is a second, complete channel beside the narration

tags: #mikode-harness #api-design #progress #persistence

**Decision:** a run given `RunOptions.onRecord` hands it the run's record: one ordered stream of `RunEntry`s, every progress event, each question and approval request with its answer or decision, and the run's end. The rules:

- **A second channel, not new progress types.** The rule that a `ProgressEvent` never carries what a consumer needs to be correct stays. Progress stays optional narration, and the record wraps each event in a `progress` entry, so the record is the one place a consumer reads everything from.
- **Its own contract for unknown types.** A consumer needs every entry type, so it may not skip one. A new entry type, or a change an older reader would read wrongly, bumps `runRecordVersion` and is a major release; a field no reader needs may be added in a minor one. The types an entry carries, `AgentResponse`, `ApprovalRequest` and `UserQuestion`, are held to the same rule: a field a reader needs added to one of them bumps the version. The event inside a `progress` entry keeps `ProgressEvent`'s rule.
- **Every entry carries `version`.** A consumer such as the API stores entries long after the release that wrote them, and reads one written by an older release next to one written by a newer: the version tells it which shape it holds without the harness version that produced it. A consumer meeting a version it does not know must not read the entry as one it knows.
- **Plain JSON.** An entry can be stored as it is. A failure is described, not stored as an error object: its kind, message, cause, tokens, and what a run of `createLLMOrchestrator` had committed.
- **A question carries what the asker receives, an approval request what the approver receives,** each with an `id` its answer or decision shares, and an `origin`: the role of `createLLMOrchestrator` that asked, or that started the agent that did, and the delegations on the way, by the `name`, `callId` and `subagent` of their `subagent` events. Neither callback receives more than before.
- **The end is one of three:** `completed` with the `AgentResponse`, `failed` with the error, or `cancelled`, by an abort or a timeout. `run()` still resolves with the response or rejects with the error, and a cancellation still rejects with the signal's reason, unchanged.
- **The record is the run's, kept outermost.** Every factory wraps what it builds in a `RecordingAgent`, outside `RetryingAgent` and the orchestrators, which drops `onRecord` from what it passes in. A role, an agent another agent started or a retried attempt keeps no record of its own, so the record has one `end`. A question `rememberAnswers` answers on a retry is not asked, and not recorded, again.
- **A delegated agent's questions are in the run's record, its end is narration.** It asks through the run's `ask` and `approve`, so its questions arrive in the one record with their `origin`. Its end is the `subagentEnded` event, as before: its answer reaches only the model that sent it, and the run ends only once every such agent stopped, so the run's `end` says that each did.
- **The Agent SDK engines ask no one,** so their record holds progress and the end.
- **One agent, one record at a time.** A cancelled run settles before its record is taken whole, so each `RecordingAgent` holds a later run's record until its latest one is taken or failed, whatever callback each run gives. A consumer that stores one stream per conversation and splits it at each `end` never gets the next run's entries before the previous `end`, nor two runs' `id`s mixed. A run refused because another run of the agent is working records its end after that run's, in the background, so the refusal itself is immediate. A record that never settles holds the next run's first wait, which a cancellation stops. The hold is per agent instance: a consumer that builds a new agent for each run, as `createWorkflow` does for its stages, orders the records itself.
- **The callback gets copies.** Each entry is a `structuredClone` taken when it is pushed, so a callback that changes it changes neither what the asker or approver receive nor what `run()` returns, and later changes to those values never reach the record. An entry that cannot be copied is a failure to take it.
- **The run waits for the record.** The callback takes one entry at a time, and a promise it returns holds the next. The run waits for every entry so far before it asks, before it acts on an answer or a decision, and before it ends, so what a consumer shows a user is stored first. It does not wait for what is pushed after the question, such as what agents in the background narrate meanwhile. A cancellation stops every wait, the one for the end included: a cancelled run rejects at once with the signal's reason, even while the callback holds an entry that never settles, and the record still gets its end once the entries before it are taken. A stop must never depend on a store answering.
- **A failure to take an entry ends the run as a host failure,** an `UnrecoverableError` no layer retries, as a failing `onProgress` does, so no tool that already had effects runs again. For each kind of entry: a progress entry, at the run's next narration or wait; a question, before the asker is called, so a question nobody recorded is never asked; an approval request, before the approver is called, so its call never runs; an answer or a decision, before the agent acts on it. After a failure the record takes nothing more. A run that completed but whose end the record did not take rejects with an `UnrecoverableError` with what it spent, and with what it committed as an `UnrecoverableCommittedRunError`, as any failure after a commit does, since the consumer would otherwise hold a record without an end and a resolved run. A run that failed or was cancelled rejects with its own error, as the contract for cancellation requires, and the failure to take its end is logged.
- **Who asked travels in an `AsyncLocalStorage`.** Between an agent that asks and the run's recorded `ask` are `RetryingAgent`'s memory and each delegation's watcher, and an asker receives only its questions. Each delegation's options and each phased role's options wrap `ask` and `approve` to add their part on the way out.

**Context:** #177. A consumer that records a run and forwards it, such as the MiKode API, which stores every entry, numbers it in one order per conversation and sends it to clients that subscribe later, or the CLI's local store (Mikode13/harness-cli#21), had to rebuild one ordered record from three channels: `onProgress`, the `ask` and `approve` callbacks, and what `run()` resolves or rejects with. On 2026-11-21 the user chose the first option the issue laid out, a second, complete record beside the optional narration, with its own contract for unknown types, and kept the rule on what a `ProgressEvent` may carry. The callbacks and `AgentResponse` stay as they are.

**Alternatives considered:**

- **Changing the rule for these events only,** so a question or an end could be a `ProgressEvent`. Not chosen by the user: a consumer told to ignore unknown types could no longer do so safely for some of them, and every new type would have to say which rule it follows.
- **A helper that merges the three channels.** Not chosen by the user: it leaves every consumer composing it right, and a failure in storing one of them would have no defined outcome for the run.
- **No version on the entries,** with the harness's own version as the record's. Not chosen: a stored entry outlives the process that knew which release wrote it.
- **Recording at each place that asks,** in `LLMAgent`, `CommandLoops`, `CommitFlow` and `PhasedOrchestrator`. Not chosen: every new place that asks would have to remember it, and a retry's remembered answer would be recorded as asked again.
- **Passing who asked to the asker.** It would avoid `AsyncLocalStorage`, but it would change the public `Asker` and `Approver` and give them more than they receive today.
- **Delivering entries without waiting.** Faster, but a question could reach a user before it is stored, and a failure to store it would have nowhere to go.
- **Resolving a completed run whose end the record did not take, and logging it,** as `onTranscript` does. Not chosen: the record is what a consumer needs to be correct, not a debugging aid, and a resolved run would hide that it is incomplete.
- **A record entry for each delegated agent's end, or for each retried attempt.** Left out: the first is narration the run's end already settles, and a retry is the agent's own business, as it is for progress.

**Consequences:**

- A `feat`: `RunOptions.onRecord`, `runRecordVersion` and the `RunEntry`, `RunRecordCallback`, `RecordedOrigin`, `RecordedDelegation` and `RecordedFailure` types are new, and a run without `onRecord` runs as before.
- A slow callback slows the run at each question, approval and end, and holds the entries after it. A cancellation stops every wait: a cancelled run rejects at once with the signal's reason, and a run that completed resolves with its response, even while the callback still holds an entry, which the record takes later, the end last. So `run()` settling does not mean the end is stored when the run was cancelled: a consumer that must read the end back waits for its own store.
- The harness depends on `AsyncLocalStorage` from `node:async_hooks`, which it already could, since it runs only on Node.
- A workflow from `createWorkflow` keeps no record of its own: the stages' agents from a factory each give the record of their own run, one after the other in the same callback, each with its own `end` and its ids numbered from 1, so a consumer splits the stream at each `end`; the workflow's own events reach only `onProgress`, and what a code stage asks through `ask` or `approve` is not recorded. A record of a whole workflow is not designed.
- A stored record and a restored conversation (#111, #136) stay different things: the record observes a run, and nothing restores a run from it.

## A model-API agent's conversation is saved as a versioned snapshot, and restored through its factory

tags: #mikode-harness #persistence #llm #api-design

**Decision:**

- **The agent `createLLMAgent` returns is a `ConversationAgent`:** an `Agent` with `snapshot()`, which gives a `ConversationSnapshot`, plain JSON, `format` `mikode-harness/conversation` and `version` 1. It holds the initial messages, every turn with its messages, the turn it followed and the history run it wrote in, the current turn, the agent's own session, the latest move through the history the conversation followed, and the tokens of context the model was last sent, labelled with the provider that counted them. Every kept failed run is in it, since it is in the conversation.
- **A snapshot is restored through the factory,** with `createLLMAgent`'s `restore`, never by handing out the `Conversation`. The system prompt, the tools, the model and every other option are the restoring call's. The size of the context is restored only for the provider that counted it; what the conversation had read of each file is not restored, so a restored agent reads a file again before it changes it.
- **A snapshot is taken between runs.** While a run works on the agent, including between two attempts of a retried run, `snapshot()` throws `RunInProgressError`. It does not return the state before the run instead. It throws it too while another agent's run that one of its turns was recorded in is still open, such as a workflow's: that run may still write, which ties the turn to its history run, or end having changed nothing. The review of #181 found the case: a turn saved before its run wrote was restored as one that wrote nothing, and an undo of that run then kept it in the restored context while the agent that was saved dropped it.
- **A snapshot that cannot be restored fails before anything is built,** with `InvalidSnapshotError`, an `UnrecoverableError`, or its subclass `UnsupportedSnapshotVersionError` for a version of 1 or more, a whole number, this release does not restore, which names the version. A missing version, or one that is not a whole number of 1 or more, is malformed: a consumer that suggests upgrading the harness on the subclass would otherwise do so for a corrupt snapshot. Every part is checked strictly, and so is the tree: each turn follows an earlier one and starts with a prompt, every tool call has its result in the next message, in the initial messages, in each turn and in what a summary keeps, and the current turn exists.
- **Provider data is kept word for word,** and restored from the value given rather than from Zod's copy, so its keys keep their order. A snapshot of one provider's agent can be restored on the other's: each client sends back only its own data, as it already did.
- **A snapshot names the history it followed,** its `workspaceId`, beside `seenRevision`. Restored over another history, the agent takes every move of that one as seen, so it is not told of moves its conversation never followed. A history rebuilt in the same folders keeps the `workspaceId`, which comes from their paths, and numbers its moves from 1 again: one whose latest move is behind `seenRevision` is taken as another history, so the moves made in it later are told, with their reasons.
- **A turn whose run the history no longer lists** is resolved once per agent with `readRun`. One chained into a later run counts as that run, as before. One retention removed whole is off every line, as before: retention removes whole only runs on an abandoned branch, so the turn had been undone. One the history does not know, never having had it or having discarded it as a run that changed nothing, counts as a turn that wrote nothing, belonging to the run of the turn before it, and the undo note names no file for it.

**Context:** #111. The comment of 2026-10-22 on it found the case: a turn names a run whose process died while it was running, the next run settles it, finds it changed nothing and discards it, and the restored conversation then reported the turn as undone and failed reading the missing run. That cannot happen in one process, since the conversation dies with the process. It offered two ways out: keep an interrupted run that changed nothing, or restore a turn whose run is unknown as one that wrote nothing, and said that the second could not tell a discarded run from one retention removed. It can: retention records what it removes in `pruned.jsonl` and what it chains in `absorbed`, and `readRun` answers `HistoryExpiredError` for both. The comment of 2026-11-21 on #136 says the product takes its snapshot when a run ends, so nothing in it takes one during a run; the public API still has to say what happens then. Both choices were left to this change, and its pull request lists them for the maintainer to check.

**Alternatives considered:**

- **Keeping an interrupted run that changed nothing,** as a finished one already is. Not chosen: the history would list empty runs, an undo would step over nothing, they would count against retention, and a snapshot restored over another folder's history would still name runs that history never had.
- **Returning the previous stable state when a run is in progress.** It never fails, but a consumer that took it "after the run" with a bug in its ordering would store a conversation without that run, silently.
- **A snapshot method on `Agent`, or a free `snapshotOf(agent)`.** `Agent` is the seam every engine implements, and the Agent SDK engines keep their conversations with their providers; a free function would have to find the engine behind the retry decorator by a private mark. A subtype returned by the factory needs neither, and an existing `Agent` variable still accepts it.
- **Publishing the message types in the snapshot's type.** It would make `Message` and its parts public API. The messages are `unknown[]`, as a `Transcript`'s content is `unknown`, and the version is what a consumer checks.
- **Leaving the session and the size of the context out.** Without the session, a restored agent would answer with another one; without the size, the harness's compactor would not compact before the first call where the agent that was saved would have.

**Consequences:**

- `createLLMAgent` returns `ConversationAgent`; `ConversationAgent`, `ConversationSnapshot`, `InvalidSnapshotError` and `UnsupportedSnapshotVersionError` are public, a `feat`.
- A snapshot can hold file contents and command output; the README says so, and what its storage owes.
- The narration of a step after a restore names a large result by its tool's name only: the summaries of earlier calls are narration, not context, and are not kept.
- A turn restored over another folder's history keeps its context and writes nothing there; the workspace is not checked to be the snapshot's, and that history's earlier moves are taken as seen.
- This entry covers one agent. `createLLMOrchestrator`'s session is saved at the end of a run by the next entry (#136); workflows and the Agent SDK engines take no snapshot.
- The agent `createLLMAgent` returns keeps a run's record too (#177): `RecordingConversationAgent`, the `RecordingAgent` outside it, still offers its `snapshot()`.

## A composed session is saved at the end of a run, and a run cut short stays interrupted

tags: #mikode-harness #persistence #orchestration #api-design

**Decision:**

- **`createLLMOrchestrator` returns a `SessionAgent`,** whose `snapshot()` gives a `SessionSnapshot`: `format` `mikode-harness/session`, `version` 1, `flow` `llm-orchestrator`, `boundary` `completed`, the orchestrator's session, and the `ConversationSnapshot` of each role by its name, `planner`, `executor` and `reviewer`. It builds on the single-agent snapshot instead of a format of its own, so a role's conversation follows every rule that one does: provider data, file reads, approvals and history references.
- **The only supported boundary is the end of a run.** `snapshot()` throws `RunInProgressError` while a run works, between two stages too. A checkpoint between stages is not supported: a snapshot with another `boundary` is refused, so a later release can add one beside it.
- **A run cut short is interrupted, never resumed.** It is in no snapshot. Restoring the last snapshot replays none of it; the history lists it as `interrupted`, with its session and files, and what it changed stays on disk.
- **The flow's identity is checked before anything is opened:** the format, the version, the flow, the boundary and exactly the three roles. A role's conversation that cannot be restored keeps its error's class and names the role. Every other option is the restoring call's; no function, client or credential is in a snapshot.
- **Only what outlives a run is kept.** Explorers, the committer and agents a role hands a task to with `agentAsTool` are created inside a run and keep nothing; what they handed over is in the calling role's conversation, so restoring never starts them again. A workflow of `createWorkflow` takes no snapshot: its stages' agents live for one run.

**Context:** #136. The comment of 2026-11-21 on it says the MiKode MVP runs the planner, executor and reviewer, needs the completed session snapshot taken when a run ends, accepts that a run cut short is interrupted, and leaves checkpoints at stage boundaries for a later step. `PhasedOrchestrator` keeps each role's agent, and its conversation, across runs; that is all a next run needs. The rest of these choices were left to this change, and its pull request lists them for the maintainer to check.

**Alternatives considered:**

- **Checkpoints at stage boundaries now.** They would need the workflow's position, each stage's validated output and the phase course, the commit flow's state and the verifier's, all versioned, and a way to go on at the next stage. The product does not need them yet.
- **A snapshot during a run that reports itself as interrupted.** It would hold the roles' conversations from different points of one run, and nothing can go on from that state. Refusing keeps one rule for both kinds of snapshot.
- **A note to the roles about a run cut short since the snapshot.** It would tell the model that files changed under it, but a failed run already leaves its changes without a note, and a restored role reads a file before it changes it. Left to the consumer, which knows which prompt it sent.
- **A snapshot for `createWorkflow`.** Its stages keep nothing between runs, so it would hold only a session; a consumer's own agents are its to snapshot.

**Consequences:**

- `createLLMOrchestrator` returns `Promise<SessionAgent>`; `SessionAgent` and `SessionSnapshot` are public, a `feat`.
- A consumer that wants to offer a cut-short prompt again keeps its own record of it, as the durable task record of the consumer (Mikode13/engineering#53) would.
- Checkpoints inside a run remain open under #136.
- The agent `createLLMOrchestrator` returns keeps a run's record too (#177): `RecordingSessionAgent`, the `RecordingAgent` outside it, still offers its `snapshot()`.

## The harness is measured on tasks of its own, graded from outside it

partially superseded by: "The judges grade on the maintainer's subscriptions" (below) — the judges
call the providers' agent SDKs, not their model APIs.

tags: #mikode-harness #evals #cost #quality

**Decision:**

- **Each task brings its own repository,** under `evals/tasks/`, over a shared base, with its
  prompts, hidden tests and a reference solution. A task never depends on the harness's history,
  so it stays valid as the harness changes, and two measurements differ only in the harness.
- **Three kinds:** a whole task through `createLLMOrchestrator`; the planner alone, stopped at
  "Carry out this plan?"; and the reviewer alone on known changes, sent exactly as a run's review
  sends them. The last two isolate a role, so a cheaper model in it shows its effect there.
- **Cost comes from the run's record,** each step's tokens by agent and by model, priced at list
  prices kept in `evals/lib/prices.ts`, with the date and source of each. A result keeps its
  tokens by model, and a comparison prices both sides with the table as it is then, so a change
  of a rate never reads as a change of the harness. Which calls count as long prompts is fixed
  when a run is recorded, by the threshold of the table then: a threshold added or moved needs
  the baseline measured again. A step whose usage went unreported makes the
  cost unknown.
- **Quality is graded by two judges, Claude Opus 5.5 and GPT-6 Astra, through their providers'
  SDKs,** never through the harness, so no change to the harness can change a grade, and two
  families show a judge that favors its own kind of answer as a disagreement. Each sees the
  request, a rubric and the diff, never the configuration.
- **A task passes** when its hidden tests, its `test`, `typecheck` and `lint`, and its forbidden
  patterns all pass. The agents' own tests are graded by the mutants they kill, and a review by
  the seeded bugs it names and the clean change it approves.
- **A change works** when, over at least three runs a side, its median cost is below every run
  before it in at least two tasks, and no task passes less, gives fewer plans, approves falsely more, or scores
  below the spread of its runs before. `evals:compare` applies that rule, and leaves out a task
  with fewer than three runs on a side.
- **Every task is checked offline** by `pnpm run test:evals`: it cannot be passed as it starts,
  its reference passes everything, each mutant is a real bug the hidden tests and the reference's
  tests catch, and each seeded bug fails a hidden test.

**Context:** #180 planned an evaluation, and #185 asks to lower what model-API runs cost. The
maintainer asked on 2026-11-25 for measurements before any optimization, on independent tasks
rather than #22 again, with one medium-sized task that grades the quality of the code and how
the agents work together, since the router comes next and must not lose quality with cheaper
models. He chose Opus 5.5 and GPT-6 Astra as judges, called through the SDKs.

**Alternatives considered:**

- **Tasks from the harness's own history,** as #20 and #22 were run in October. Not chosen: the
  harness had to go back to an old commit, the run of #20 could read its own solution, and a task
  ages with the code it was cut from.
- **One judge.** Cheaper, but a judge of the same family as a role may favor its answers, and
  one judge's noise could not be told apart from a real change.
- **Judges through `createLLMAgent`.** Less code, but the harness under test would then grade
  itself: a change to its prompts or its client could move every score.
- **Stryker for the agents' tests.** It mutates whatever the agents wrote, so two runs would be
  graded on different mutants. Fixed mutants of a fixed public API compare across runs.

**Consequences:**

- Inside the package and not from `src/index.ts`, `reviewerPrompt` in `phasedOrchestrator.ts`
  is exported, and `orchestratorRolesOf` gives the roles an orchestrator built, so the reviewer
  eval runs the orchestrator's own reviewer, its tools and explorers included, on the prompt a
  run's review sends. The evals also read `orchestratorRolesFor`, to price each role's steps.
- A judge's score counts the rubric's or checklist's own items, each once, and an item it left
  out as missed, so a judge that skips or repeats items cannot raise a score. The agents' tests
  kill no mutant unless they pass both on their own file and on the reference's, which every
  mutant copies, and a rejection of a seeded bug counts only when the judges that answered agree
  it names the bug.
- `createLLMOrchestrator` takes a model per role, through `roles` (see the next entry), so an
  eval can run every role, or the agent alone, on one model, and change one role's model at a
  time. Choosing a route among agents and workflows (#17) is another decision, measured by its
  own cases; see `evals/router/`.
- A run of every task costs a few dollars, most of it `complex`, and `session` waits twelve
  minutes. The results stay out of git, in `evals/results/`; what a measurement teaches goes to
  `learnings.md`.

## Each role of `createLLMOrchestrator` can run on a model of its own

tags: #mikode-harness #orchestration #api-design #cost

**Decision:** `createLLMOrchestrator` takes `roles`, the provider, model and reasoning effort of
each role it names, over the ones `provider` chooses. A role left out keeps its own. The explorers
a role sends follow its provider, and the committer the executor's, on that provider's cheaper
model, as before; the summary of what the user undid comes from the planner's provider for every
role, since one summarizer serves them all. The option is checked when the orchestrator is built: an unknown
role, a provider that does not exist or a role without a model and an effort is an
`InvalidAgentConfigError`, and a model or effort its provider does not support is refused by that
role's client, as `createLLMAgent` refuses it. `RoleModel` and `RoleModels` are public.

**Context:** the evals of #186 need to change one role's model at a time, such as the reviewer's
on `review-seeded`, and to run the workflow and a single agent on the same model, so that a
difference is the coordination's and not the models'. With three fixed profiles neither was
possible. Choosing a cheaper model per role is also what #185 measures.

**Alternatives considered:**

- **A model per role without a provider,** read from the profile. Not chosen: a model belongs to
  one provider, so a role moved to another model would silently keep a provider that cannot run
  it.
- **Partial roles, only a model or only an effort.** Not chosen: an effort valid for one
  provider's model is not for another's, and a whole triple is checked as one.
- **Leaving it to the router.** The router of #17 chooses which agent or workflow handles a
  request; it does not configure the roles inside one.

**Consequences:**

- A `feat`: `CreateLLMOrchestratorOptions.roles`, `RoleModel` and `RoleModels` are new, and an
  orchestrator without `roles` is built as before.
- A snapshot restored with other `roles` goes on with them, as one restored with another
  `provider` does: the conversations carry no model.

## A failing check that points at a defect is fixed by fixing the defect

tags: #mikode-harness #orchestration #prompts

**Decision:** the phased planner, executor and reviewer are told that a failing check, type or
lint rule that points at a real defect is fixed by fixing that defect. Marking it as intended,
wrapping or casting it so the check no longer sees it, or a test that asserts the defect, only
silences the check. When the fix changes what the code does, the planner plans it and says so in
the plan's summary; the reviewer looks for a check silenced instead of fixed.

**Context:** on the evals' `strict-lint`, GPT-6.2 Sol as the planner kept the defect a failing
rule pointed at, silenced the rule and had a test assert the defect, in every run, and every
reviewer approved it; GPT-5.6 Sol's plans named the fix. The request asks both to keep what the
code does and to silence no rule, so a planner could read it either way. The measurements, and
those of the rule's two wordings, are in [learnings](learnings.md#a-cheaper-planner-kept-a-defect-the-tasks-tension-let-it-keep).

**Alternatives considered:**

- **Rewording the task.** Not chosen: the tension is one real requests have, and the eval is meant
  to find a planner that keeps a defect to keep the behaviour.
- **Naming the task's own case among the examples.** Not chosen: the eval would then measure the
  hint, not the rule.

The rule separates a defect, where the code does something wrong when it runs, from code that runs
right with types that do not say so, which gets its types stated and narrowed so that it does
what it did; a plan adds nothing that neither the request nor the checks need. Its first wording
did not, and the runs added behaviour the request did not ask for.

**Consequences:** `strict-lint` with GPT-6.2 Sol as the planner says whether the rule is enough; the
other tasks say whether it costs anything elsewhere.

## The model-API orchestrator has a cheaper default mix of its own

tags: #mikode-harness #orchestration #cost

**Decision:** `createLLMOrchestrator` without a provider plans on GPT-6.2 Sol at `high`, executes on
GPT-6 Luna at `xhigh` and reviews on Claude Sonnet 5.5 at `high`. `createOrchestrator` keeps its
mix, GPT-5.6 Sol, GPT-5.6 Luna and Opus, since the Agent SDKs run neither GPT-6 model. A provider
still runs every role on that provider's models, as before.

**Context:** the maintainer named API spend as the main problem. On the evals, GPT-6.2 Sol
planning and Sonnet reviewing cost 41% to 70% less than the earlier mix on every task, and kept its
quality once the roles fixed the defect a failing check points at; GPT-6 Luna, at half the price
per token, saved on `complex` alone, and was taken on its price and the maintainer's choice. The
measurements are in [learnings](learnings.md#the-evals-on-gpt-62-sol-sonnet-and-gpt-6-luna-2026-11-30).

On the model APIs, GPT-6 Luna also takes GPT-5.6 Luna's other places: `createLLMAgent`'s default
model on OpenAI, the explorers an OpenAI role sends, the committer of an OpenAI executor and the
summary of what was undone. They were measured on GPT-5.6 Luna, and cost under $0.03 a run.

**Consequences:**

- A breaking change, as when #127 moved the Anthropic executor to Haiku: the models
  `createLLMOrchestrator` runs without a provider, and `createLLMAgent`'s default model on
  OpenAI, change, and with them what a run costs and does. A consumer that wants the earlier mix
  passes it in `roles`, and the earlier agent model in `model`.
- The whole mix, with the rule, was not measured as one on every task; the next full measurement,
  with the router's changes, is its baseline.

## The judges grade on the maintainer's subscriptions

tags: #mikode-harness #evals #cost

**Decision:** the evals' judges call each provider's agent SDK, the Claude Agent SDK for Opus and
the Codex SDK for Astra, on the subscription each command line is logged into, as `opus-sdk` and
`astra-sdk`, the default. Their environment holds only what a command line needs to start and find
its account, no API key and no other service's token. They answer from the prompt in an empty
folder: Opus with no tools, Astra with the read-only shell the Codex SDK cannot turn off, and no
network. Opus reads none of the user's settings; Astra reads the Codex home its login lives in, its
`config.toml` with its MCP servers and its global `AGENTS.md`. `opus-llm` and `astra-llm`, on the model APIs and billed to the keys, stay for when a
subscription is not at hand, only by name. Before a paid run, the preflight asks each judge on a
subscription for a word, so a command line not logged in or out of usage stops the run before the
roles spend anything.

**Context:** the judges called the Messages and Responses APIs with the roles' keys. GPT-6 Astra,
at $10 in and $50 out per million tokens, is the dearest model of the whole setup, and what the
judges spent showed in no measurement's cost, while the maintainer's API spend had passed $65 in a
month. They still call no part of the harness, so no change to it can change a grade.

**Alternatives considered:**

- **Keeping them on the model APIs.** Not chosen as the default, for the cost; kept by name.
- **One judge.** Not chosen: two families show a judge that favors its own kind of answer as a
  disagreement, and `--judges` already leaves one out when a subscription runs out.
- **Turning off Astra's MCP servers from the command line.** Not possible in general: Codex 0.154
  merges `-c mcp_servers={}` into the configured table, so the servers stay; each would have to be
  turned off by name.
- **A Codex home of the judge's own.** Not chosen: the subscription's login lives in the user's
  Codex home, and the judge's would need a copy of it kept current.

**Consequences:**

- A measurement's `judges` names `opus-sdk,astra-sdk`, so `evals:compare` does not join it, on one
  side, with one graded by `opus,astra` before.
- Grading spends the subscriptions' usage, which has limits a long measurement can reach.
- Astra's grade can depend on the maintainer's Codex home: an MCP server or a global `AGENTS.md`
  there reaches the judge.

## A later review sends the reviewer only what it does not have

tags: #mikode-harness #orchestration #cost

**Decision:** the reviewer of `PhasedOrchestrator` keeps its conversation through a run, so a
later review leaves out what that conversation already holds. The request and the plan are sent
with the run's first review and again only once the plan changed, after a replan. A phase that
went back to the executor after a review comes back to the reviewer with the changes since that
review read its diff, not the phase's whole diff again; `showChanges` still gives all of it. A
replanned phase is reviewed on its whole diff, and so is the first review of a run.

**Context:** the baseline of #186 (`evals/results/2026-11-28T13-54-31-823Z-default-workflow`),
read with `evals:roles`, put 40 % of the cost on the reviewer, $2.64 of it cache writes. The
records show its cache did not expire between rounds: each round's first call reads the whole
earlier conversation from the cache. What it writes is what each round adds, between 8,000 and
13,000 tokens, and most of it was sent before: the request and the plan in every round, and the
phase's whole diff again in a review after a rejection. `complex` reviews four times a run.

**Alternatives considered:**

- **A one-hour cache for the reviewer,** as #185 proposes for pauses. Not chosen here: the
  records show no expired cache, and a one-hour write costs twice the input instead of 1.25
  times.
- **A reviewer that starts each review afresh.** Not chosen: it would send everything every
  round and lose the findings it made before, which a review after a rejection checks against.

**Consequences:**

- A review after a rejection judges the phase from its earlier review and the changes since. A
  reviewer whose conversation was compacted keeps the request and the plan only as its summary
  does.
- The evals measure it: the reviewer's tokens in `evals:roles`, its recall and false alarms in
  `review-seeded`, which sends one review per case and is unchanged, and false approvals in the
  tasks.

## A router chooses the route, and says so in the response

tags: #mikode-harness #routing #api-design

**Decision:** `createRouter({ routes, decider })` returns an `Agent` that decides, for each
request, which of the consumer's agents and workflows runs it, or that none can, and runs it. The
decision travels in `AgentResponse.route`, with the decider's confidence. When a request continues
one of two or more earlier requests and the decider cannot tell which, the router asks through
`RunOptions.ask`. If it cannot ask or the reply leaves the job ambiguous, it stops with
`which_job` after at most one question. The default decider is Jev, behind the
`RouteDecider` port, which a consumer can replace.

**Context:** #17 asked for a router; `evals/router/cases.json` fixed what it must get right before it
existed. The maintainer answered the design's questions on 2026-12-12, in
[#17](https://github.com/Mikode13/harness/issues/17#issuecomment-7651653212): the route in
`AgentResponse`, so a consumer such as the CLI shows which agent handled a run; `not_applicable` when
it would ask and cannot; confidence in the contract, since it helps to debug and adding it later
would be harder; and Jev as the default, with GPT-6.2 Sol if Jev does not route well enough.

Jev writes no text: it answers typed questions with probabilities. So the router asks it two
`choice` questions in one call, which route, with `none`, and which earlier request the request
continues, with `new`, and words its own question to the user from the earlier requests.

**Alternatives considered:**

- **A `route` entry in the run's record.** Not chosen by the maintainer: the response is what a
  consumer shows. Both bump `runRecordVersion`, since a reader needs the field.
- **A model on the API writing the decision as JSON**, with the reviewer's validation and retry.
  Kept for later, as a second decider to compare with Jev on the same cases.
- **Leaving confidence out until a threshold is tested.** Not chosen by the maintainer.

**Consequences:**

- A breaking change: `runRecordVersion` is 2, as `AgentResponse` gains a field a reader needs.
- The thresholds at which the router asks are constants: it goes on without asking when the
  likeliest earlier request is at least 0.8, or no other is at least 0.05. They are
  [calibrated on Jev's judgements](learnings.md#the-routers-thresholds-on-jev-2026-12-13);
  another decider may need its own, and choosing between Jev and GPT-6.2 Sol takes paid runs of
  `pnpm run evals:router`.
- The order of the decider's scores never chooses a route. `none` tied for first place runs no
  route. A route must beat `none` to enter a close call, so list order cannot promote a route
  that the decider rates at or below no match. Among qualifying routes within 0.075 of the
  best, the first in `createRouter` wins. The maintainer chose this on 2026-12-14 over running no
  route on a tie, which would refuse a request both routes accept, and over asking the user,
  since most close calls, such as `fix` against `code-workflow`, are between two ways of doing
  the same thing. A consumer lists the routes that only read first to have a close call read.
  Even a low score can win. A minimum confidence waits for enough examples to set one.
  `hinted-job-readme`, where Jev runs a route for a job none fits, is a known failure kept
  to compare deciders on.
- A routed run's `Tokens` count only the route. On 2026-12-14 the maintainer confirmed that
  Jev's marginal cost is small enough to leave out for now, even at an extra cent per decision.
  Jev is a separate model that returns probabilities and generates no text. Revisit accounting
  if we change the deciding model or its role.
- The router keeps its conversation in memory: it takes no snapshot, and a new router starts
  with no earlier requests.
- A route is an `Agent`. A workflow of `createWorkflow`, whose run gives a typed result, becomes
  one through `workflowAsAgent`, which builds its input from the request and renders its result,
  stopped or completed, as the answer the router keeps. The maintainer asked for it on
  [#193](https://github.com/Mikode13/harness/pull/193#issuecomment-7657274811); discovering,
  composing and saving workflows at run time is #194.

## Changing the effort per message waits until it leaves beta

tags: #mikode-harness #cost #prompt-caching

partially superseded by: "An agent's effort follows the task's complexity, and only rises inside a conversation" (below) — the measurement was made, and settles whether the effort changes inside a conversation.

**Decision:** the harness does not use Anthropic's per-message effort. It stays on the radar. It
is reconsidered when it leaves beta, or when OpenAI offers an equivalent. Whether #201 changes
the effort inside a conversation, or fixes it when the conversation starts, is decided from a
measurement of what a change costs through the cache.

**Context:** #201 adapts each role's effort to the task's complexity. `ClaudeLLMClient` sends the
effort in each request's `output_config.effort`. Anthropic documents that changing it between two
requests of one conversation invalidates the cached messages, as changing thinking does. On some
models it also invalidates the cached tools and system prompt. The cache is what lowers the cost
of the runs most, so the maintainer asked on 2026-12-15 to measure how much a change costs
before choosing. `--efforts` on the evals' `agent` path measures it on each provider. OpenAI's
guide does not say whether its cache survives a change of `reasoning.effort`, but its SDK, from
`openai` 7.23.0, lists `reasoning_effort_changed` among the reasons a response did not reuse the
cache. The measurement shows what it costs there.

Anthropic offers a way to change effort that keeps the cache: a `system` message in `messages`
with empty `content` and an `output_config.effort`, behind the beta
`mid-conversation-output-config-2026-07-01`. It works on Claude Fable 5.2 and 5.1, Claude Opus 5.5
and 5, Claude Sonnet 5.5 and Claude Haiku 5.5, with thinking on.

**Alternatives considered:**

- **Adopting the per-message effort now.** Not chosen by the maintainer: it is a beta, only on
  Anthropic, and the harness keeps both providers behind one contract. It would make the change
  of effort cost nothing on Claude only.
- **Fixing the effort per route or role when the conversation starts.** It keeps the cache
  whole, since it never changes inside a conversation. It is the option the measurement decides
  on.

**Consequences:**

- #201's verification starts with the measurement: `session` on the `agent` path, with the
  efforts changing between prompts and all alike, on each provider.
- When the per-message effort leaves beta, or OpenAI offers one, the cost the measurement finds
  is what adopting it would save.

## Every conversation starts from a chat route and a coding route

tags: #mikode-harness #routing #api-design

**Decision:** `createDefaultRouter` builds a router with two routes, then the consumer's own:
`chat`, which answers, explains, discusses and gives opinions, and reads the project's files but
changes nothing, and `coding`, the planner → executor → reviewer orchestrator. A client sends
every turn of a conversation to it, the first included. `access` builds the two routes on the
model APIs, the default, or on the Agent SDKs, as two separate ways to run the same catalog.
`coding: false` leaves the coding route out. A request no route fits now completes with
`noRouteAnswer`, which tells the user that none of the agents or workflows here can do it,
instead of an empty response.

**Context:** [#199](https://github.com/Mikode13/harness/issues/199), part of
[#198](https://github.com/Mikode13/harness/issues/198): one conversational entry point, so the
CLI and the API do not each wire the router by hand, and the coding orchestrator is one route
among others rather than the session's only path. The maintainer decided on 2026-12-15 that
chat may read but not write, on any provider, and gains web search once the harness has one;
that a turn with no route ends saying no tool here does it and the conversation goes on; and
that the model APIs and the Agent SDKs are kept as separate ways to build the routes, the SDKs
a nice to have dropped at the first complication. The product's
[MVP](https://github.com/Mikode13/harness-docs/blob/main/mvp.md) runs on the model APIs, so they
are the default.

**Alternatives considered:**

- **Chat on the Agent SDKs only through their permission prompts.** Not chosen: `readOnly`
  takes the writing tools away instead, `Read`, `Glob` and `Grep` alone on Claude Code and the
  read-only sandbox on Codex, so no permission mode, `autoApprove` included, can let chat
  write.
- **The no-route message left to each client.** Not chosen: every client would word it apart,
  and a run that says nothing looks like a failure.

**Consequences:**

- `createAgent` takes `readOnly`. On the Agent SDKs it does not hold an agent to the project's
  folder or keep it from secrets, as a workspace does on the model APIs: what each may read is
  its SDK's policy.
- `'agent-sdk'` takes no `workspace`: the Agent SDKs work in the current working directory.
- The default routes come first, so a close call between one of them and a consumer's route
  goes to the default one, and chat, which changes nothing, is listed before coding.
- `noRouteAnswer` is English, whatever the user's language; chat is told to answer in theirs.
- The CLI's interactive session moves to it in
  [harness-cli#30](https://github.com/Mikode13/harness-cli/issues/30). Each route's provider,
  model and access per user is [#200](https://github.com/Mikode13/harness/issues/200).

## An agent on Anthropic can keep its cache for an hour

tags: #mikode-harness #cost #prompt-caching

**Decision:** `createLLMAgent` takes `cacheLifetime`, `'5m'` or `'1h'`, and `createLLMOrchestrator`
takes one per role, as `{ reviewer: '1h' }`. Every cache mark of the agent's calls has that
lifetime. Five minutes stays the default, and a request without `cacheLifetime` is the same as
before. Only on Anthropic: an agent or a role on OpenAI given one is refused.
After measuring it on 2026-12-16, the maintainer keeps an hour as an option and five minutes as
the default.

**Context:** #185 found that a call made more than five minutes after the one before it writes the
whole context to the cache again. A person's pause causes it, and so does a reviewer waiting for
the executor. In the measured run of #111, four gaps of 9 to 13 minutes cost the reviewer most of
its $4.42. An hour-long write costs twice the input price, a five-minute one 1.25 times, and a read
the same. A replay of that run at hour-long prices estimated $1.73 saved. On 2026-12-15 the
maintainer asked to measure whether an hour pays, so the harness needs a way to choose it.

The measurement, in [learnings](learnings.md#the-measurement-of-an-hour-long-cache-2026-12-16),
found that an hour saved 12 % of a session whose pauses ran past five minutes and cost 28 % more
of one without pauses, and that a reviewer inside one run gained nothing, since its cache did not
expire between rounds. The maintainer expects a person's pauses to run longer than the evals',
since a person is not always at the computer, and a run that goes back to the same executor after
a long round to call it more than five minutes after its last call, so that an hour pays for many
tasks.

**Alternatives considered:**

- **An hour by default.** Not chosen: inside a run no measured role waits five minutes, and a
  session without long pauses costs 28 % more.
- **The lifetime chosen per run, or only while a run waits for an answer.** Not built: whether a
  pause will run long is not known when a call is made, so the consumer, which knows how its
  conversations go, chooses.
- **Telling the writes of each lifetime apart in `Tokens`.** Not done: an agent's calls have a
  single lifetime, so the evals price a role's writes by the lifetime it was given, under
  `model@1h`. A consumer that mixes lifetimes in one run cannot price it from `Tokens` alone.
- **A lifetime on OpenAI.** Nothing to choose. From `openai` 7.23.0, the Responses API's
  `prompt_cache_options.ttl` is the least time a cache entry is kept, and `'30m'`, its default, is
  the only value; OpenAI may keep entries longer. `prompt_cache_retention`, deprecated, bounds the
  most, and only takes `'24h'` from `gpt-5.5` on. A role on OpenAI thus keeps its cache through a
  pause of up to 30 minutes at its one write price, 1.25 times the input.

**Consequences:**

- `--cache-lifetime` on the evals keeps every role on Anthropic, or the role it names, for an hour,
  and prices its steps at the hour-long write.
- The explorers, the committer and the summary of what was undone keep five minutes.
- A client that serves conversations with long pauses passes `'1h'` to the roles that carry the
  conversation between turns. Whether the CLI or the API does so by default is theirs to decide.

## A routed conversation runs on the execution settings its consumer passes

tags: #mikode-harness #routing #api-design

**Decision:** `createDefaultRouter` takes the execution settings, `access`, `provider`,
`providers` and `roles`, as plain JSON, and returns a `RoutedConversation` whose `configure` replaces them
between runs. `roles` sets the provider, model and effort of `chat`, `planner`, `executor` and
`reviewer`; `provider` keeps every default route on one provider and refuses a role on the
other; `providers` lists the providers the routes may run on, and refuses a `provider` or a role
on one it does not list. The decider stays a separate option: Jev, by default, is sent every request whatever the
settings say. A default route whose settings change is built anew, carrying its model-API
conversation over by its snapshot, and the router keeps its exchanges. A route that fails ends
the run with its failure; the router keeps the request, answered with what stopped it, and runs
no other route, provider or access in its place. The consumer lists, in `accesses`, the
accesses `configure` may choose; by default only the one the router is created on.

**Context:** [#200](https://github.com/Mikode13/harness/issues/200), part of
[#198](https://github.com/Mikode13/harness/issues/198): the router decides what work a request
calls for, and the consumer, the API from a user's saved preferences
([harness-api#32](https://github.com/Mikode13/harness-api/issues/32)), supplies what that work
may run on. Automatic fallback to another provider is out of scope.

**Alternatives considered:**

- **A new router for each change of settings.** Not chosen: the router's exchanges live in its
  memory, so the conversation would end with the settings. Restoring a router across processes
  is [harness-api#31](https://github.com/Mikode13/harness-api/issues/31).
- **Settings per run, in `RunOptions`.** Not chosen: `RunOptions` is every agent's, and a route
  built on other settings needs building, which a run's options cannot do.
- **Dropping a failed request from the conversation, as before.** Not chosen: a user who changes
  provider after a failure and says "go on" would continue no job.
- **No list of permitted providers apart from `provider`.** Proposed because, with two
  providers, one provider or none says the same. Not chosen: the maintainer accepted the list,
  which a user's saved preferences can state as such and which still holds with a third
  provider.
- **Any access from the settings, with `autoApprove` documented as a bypass on the Agent SDKs,
  or refusing only the move to `'agent-sdk'` with `autoApprove`.** Not chosen: `autoApprove`
  means far more on the Agent SDKs, so what may run there is the consumer's call, not a saved
  preference's. The maintainer chose `accesses`, which answers that for every case, not only
  `autoApprove`'s.
- **An access left out keeping the router's current one.** Not chosen by the maintainer: every
  setting left out takes its default, `access` as well, so a saved preference names its access.
  `configure` says so when the default is the access it refuses.

**Consequences:**

- `createOrchestrator` takes `roles`, as `createLLMOrchestrator` does.
- A consumer that lets users switch access lists both in `accesses`, and decides then what
  `autoApprove` grants on each.
- The settings a client saves for a router on `'agent-sdk'` name `access`: left out, it is
  `'model-api'`.
- The consumer's own routes run as it built them: the settings do not reach them.
- On the Agent SDKs, or from one access to the other, a route that changes starts afresh; a
  continuation still brings its earlier answer in the prompt. The maintainer accepted this for
  now; carrying an Agent SDK session over is work for after the MVP,
  [#212](https://github.com/Mikode13/harness/issues/212).
- A failed request's answer reaches the decider, Jev by default, like any earlier answer: the
  failure's message and cause.

## A router's conversation is taken and restored as a snapshot

**Decision:** `createRouter` returns a `RoutingAgent`, whose `snapshot()` gives the routing
context between runs as versioned plain JSON, a `RoutingSnapshot`, which its `restore` takes. It
holds what the next decision reads: the router's session and the latest eight requests it routed,
each with its answer, its route and the request its job started with. `createDefaultRouter` does
the same with a `RoutedConversationSnapshot`, a format of its own that composes that one with the
conversations of `chat` and `coding`, on the model API, since the router builds those agents.
The routes, the decider and the execution settings are always those of the router that restores
it. Without `restore`, a router starts empty, whatever session its runs name.

**Context:** [#202](https://github.com/Mikode13/harness/issues/202). The API starts an executor
for each run ([harness-api#31](https://github.com/Mikode13/harness-api/issues/31)), so a router
that lives in one process forgot the conversation at every turn. The prompt, the run record and
the response were checked first, and they do not hold enough to build the context again:

- Which earlier request a request continues is nowhere when the decider said so clearly, so its
  job, and the request the router keeps for it, cannot be known.
- A run that failed ends its record without the route that ran it.
- A question the router asked, about which job continues, is recorded as one its route asked, so
  a free-text answer cannot be told to be part of the request.

**Alternatives considered:**

- **Those three in the run record, and the consumer builds the context from it.** Not chosen: each
  consumer would copy the router's rules for what it keeps, such as a continuation's request and a
  failure's answer, and get another context when they change. New fields a reader needs would also
  change `runRecordVersion`.
- **The consumer passes `RoutedExchange`s.** Not chosen: they do not hold the job, and without a
  version an incompatible one is not told apart.
- **The routing context alone from `createDefaultRouter` too.** Proposed first, as #202 asks for no
  more. Not chosen by the maintainer: the consumer cannot reach the agents the router builds, so in a
  router built for each request `chat` would remember only the request it continues.
- **The default routes' conversations as optional fields of `RoutingSnapshot`.** Not chosen: one
  type for both routers would let `createRouter` take conversations it has no route for.
- **A storage port, or a lookup by session.** Not chosen: the harness stores nothing, and a
  session can outlive its active conversation.

**Consequences:**

- The record's entries do not change, nor does `runRecordVersion`.
- A consumer stores the snapshot once `run()` settles, also when it rejects. A process that dies
  in a run leaves the last one stored, without that run.
- The snapshot has the whole answers, as the router keeps them, not cut as Jev is sent them.
- A default router's snapshot grows with its conversations, which hold the files their agents
  read and the output of their commands, and is to be stored as those would be.
- A conversation the new router has no use for, on the Agent SDKs or of a coding route left out, is
  dropped, as a router that moves to the Agent SDKs drops it. Carrying one over there is
  [#212](https://github.com/Mikode13/harness/issues/212).
- What the agents of the consumer's own routes keep is not in it: the consumer built them, and
  restores each with its own snapshot.

## An agent's effort follows the task's complexity, and only rises inside a conversation

tags: #mikode-harness #cost #prompt-caching #routing

**Decision:** a run can say how hard its task is, `RunOptions.complexity`: `trivial`, `simple`,
`complex` or `very_complex`. An agent, or a role, with `effortByComplexity` takes its reasoning
effort from it. Inside a conversation the effort only rises: it is the highest its runs asked for,
kept in the conversation's snapshot. Without a policy, nothing changes. A router can estimate the
complexity in the call that chooses the route, with `estimateComplexity`.

**Context:** [#201](https://github.com/Mikode13/harness/issues/201) asked for an effort resolved
for each run, and never stored, once a measurement said what a change costs.
[The measurement](learnings.md#the-measurement-of-changing-the-effort-mid-conversation-2026-12-22)
found that each change writes the conversation to the cache again, on both providers, which costs
what the lower effort saves or more, and should cost more the longer the conversation. Lowering
the effort therefore saves nothing. Raising it is paid for once, when a harder task may need it.

**Alternatives considered:**

- **An effort for each run, up or down,** as the issue asked. Not chosen by the maintainer: the
  measurement shows it costs as much as it saves, or more.
- **Fixing the effort when the conversation starts.** It never pays for a change, but a migration
  asked for after a greeting would run at the greeting's effort. Not chosen by the maintainer.
- **Keeping the highest complexity instead of the highest effort.** Not chosen: a run without a
  complexity uses the configured effort, which no complexity stands for, and a later one could
  then go below it.
- **Taking the complexity of the request that started the job as the least of a continuation's,**
  as the issue says. It takes that of the request it continues, which already holds the job's: a
  job that starts simple and turns complex stays complex at its next "go on".
- **Estimating by default.** Not chosen until it was measured: another question in Jev's call could
  move the routes. It is on since
  [the default mix has a policy](#the-default-mix-has-an-effort-for-each-complexity-and-the-router-estimates-it).

**Consequences:**

- After one very complex task, the trivial requests that follow in that conversation keep its
  effort. A new conversation starts again from its first task.
- A policy that lowers the effort as the complexity rises, counting the configured effort for a
  complexity it leaves out, is refused, as is an effort the provider does not support, when the
  agent is built.
- The effort reached belongs to a provider's cache: a conversation restored on another provider
  starts anew, and one restored on another model of the same provider keeps it.
- A conversation that ran without a policy, restored on the same provider by an agent with one, has
  reached that agent's configured effort: its snapshot does not say which effort it ran at.
- `ConversationSnapshot` stays at version 1 with an optional `effort`, which only an agent with a
  policy writes. An earlier release refuses a snapshot that has it, as an `InvalidSnapshotError`.
- A `complexity` in the run's options wins over the router's estimate, which the response still
  carries.
- The record says the three apart: `route.complexity.estimate`, `route.complexity.effective`, and an
  `effort` event for each agent. No reader needs them to be correct, so `runRecordVersion` stays. A
  routed run that fails has no `route` in its record, so it keeps the effective complexity, in its
  `effort` events, but not the estimate.
- The margin of 0.075 that prefers the harder complexity is a constant apart from the routes' own,
  and is not calibrated yet.

## The default mix has an effort for each complexity, and the router estimates it

tags: #mikode-harness #cost #routing #orchestration

**Decision:** the roles of `createLLMOrchestrator` without a provider have an
`effortByComplexity`:

| Complexity          | Planner  | Executor | Reviewer |
| ------------------- | -------- | -------- | -------- |
| `trivial`, `simple` | `medium` | `medium` | `medium` |
| `complex`           | `high`   | `high`   | `high`   |
| `very_complex`      | `high`   | `xhigh`  | `xhigh`  |

A run without a complexity keeps the configured efforts, `high`, `xhigh` and `high`. The default
decider estimates the complexity unless `estimateComplexity` is `false`, since without an estimate
no routed run would use the policy.

**Context:** [#201](https://github.com/Mikode13/harness/issues/201) left the default for after the
measurements. [They found](learnings.md#the-measurement-of-an-effort-for-each-complexity-2026-12-24)
that `medium` cost less on two of three simple tasks and passed as many; that `high` was enough to
execute the harder ones; that everything at `xhigh` on the hardest cost 69 % more a run, and that no
run then approved work that fails, as two of six did with the reviewer at `high`; and that the
estimate moved no route.

**Alternatives considered:**

- **`low` for `trivial`.** Not chosen: no task of the evals is trivial, so nothing measured it.
- **The planner at `xhigh` for `very_complex`.** Not chosen: its plans covered no more on `plan`.
- **The reviewer at `high` for `very_complex`,** the first recommendation, on three runs a side.
  Three more runs with the reviewer at `high` approved failing work once again. The maintainer chose
  `xhigh`: the hardest work is where a false approval costs the most.
- **A policy for the other roles too:** those of one provider, those of `createOrchestrator` and
  `chat`. Not chosen: they run other models, and nothing measured them.

**Consequences:**

- With a router, a simple request to `coding` costs less by default, and a very complex one more.
- A role a consumer names in `roles` replaces the default one whole, its policy included.
- The snapshot of an orchestrator on the default mix now holds each role's `effort`, which an
  earlier release refuses.
- The reviewer at `xhigh` was measured with the planner at `xhigh` too, never alone, and on few
  runs. Jev called a request like `event-log` `complex`, so routed runs may seldom reach it.
- The evals give each run its complexity, so a measurement of the default mix now runs on this
  policy. A role given with `--role` has none, and `--effort-policy` replaces it.

## A read-only Claude agent can be held to one folder, without its configuration

tags: #mikode-harness #security #agent-sdk

**Decision:** `createAgent('anthropic', { readOnly: { root } })` holds the agent to that folder. It
works there with only `Read`, `Glob` and `Grep`, loads no settings file, no memory and no MCP server, is never
granted a permission, and a hook refuses every call whose real path is outside of the folder.
`openai` refuses the option. The engine narrates its reads, listings and searches, a completed read
with its `file`, and its compactions.

**Context:** the AI reviewer of the MiKode repositories is to read a pull request's files on demand,
on the Claude subscription (Mikode13/harness-cli#31, and
[#220](https://github.com/Mikode13/harness/issues/220)). A pull request can hold anything. Checked on
2026-12-26 with Claude Code 2.1.346 against a local stand-in for the API: under `readOnly: true`, a
hook in the folder's `.claude/settings.json` and a server in its `.mcp.json` both ran a command. With
this option neither ran, nor did a command set in the folder's git configuration, and a read
outside, through a link or not, was refused, with `autoApprove` too.

**Alternatives considered:**

- **Relying on Claude Code, which by default refuses a read outside of its working directory when
  nobody can grant it.** It is kept as one layer, but not alone: it is a default of another
  product, and a machine's managed settings can change it.
- **Making `readOnly: true` do this.** Not chosen: `chat` uses it on the user's own project, whose
  `CLAUDE.md` and servers it should have.
- **The model API's workspace tools,** which already hold an agent to its roots. The maintainer
  chose the subscription, where a review has no cost per token.
- **Holding Codex too.** Its read-only sandbox runs commands, which may read any file.
- **Closing `.git` and the files that may hold secrets, as a workspace does.** Not done: `Grep`
  searches the folder on its own, so a closed file could still be found. The caller leaves no
  credentials in the folder, and the option says so.

**Consequences:**

- A Claude agent's reads now appear in the narration of `createOrchestrator` and `chat` too. Their
  `tool` events have only an end, with no `in_progress`.
- The hook refuses a path that starts with `~` or has spaces around it. Claude Code gives the hook such
  a path of `Glob` and `Grep` as the model wrote it, then reads it as another one, so a folder of that
  name in the checkout passed the check. Its own refusal still held. It takes the `pattern` of `Glob` as
  written, so that one is not refused. Checked on 2026-12-27.
- Claude Code's automatic memory of the folder reached the agent with no settings file loaded, so it is
  turned off by name. Checked on 2026-12-27.
- A link after the first wildcard or brace of a `Glob` pattern is not checked. Claude Code 2.1.346
  follows no link while it searches, checked with its permissions bypassed too.
- When Claude Code keeps a large result in a file of its own, outside of the folder, the agent
  cannot read it back, and has to narrow its search.

## An approval shows a hidden character as its code

tags: #mikode-harness #cli #security

**Decision:** the call an approval question shows is printed with each character that leaves nothing to
see, or changes how the ones around it look, written as its code, such as `\u202e`: controls, invisible
characters, spaces other than the usual one, and the marks drawn over other characters. Everything else
the CLI prints still has its control sequences removed. The function is `withVisibleControls` in
`cli/terminalText.ts`.

**Context:** removing a sequence is right for text that is read, but the user of an approval decides on
what will run. An unfinished sequence removed to the end of the text took the rest of the call with it,
and an invisible character said nothing of itself. The entry on control sequences had rejected showing
them for its noise, which does not weigh here: a usual call has none.

**Consequences:**

- A separate accent, as macOS writes in some file names, shows as a code. The letter that has its accent
  in one character does not.
- The marks that belong to one script, such as the vowels of Hindi, stay, or its text could not be read.
- Letters of two scripts that look the same are still not told apart.
