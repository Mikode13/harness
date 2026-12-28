# @mikode13/harness

A TypeScript library for running and composing coding agents. It provides its own
model API tool loop for OpenAI and Anthropic, alongside adapters for the Codex and
Claude Agent SDKs. Consumers supply the interface and conversation storage.

## Choose an execution path

| Path       | Factories                                 | Context and tools                                                                      | Authentication                                        |
| ---------- | ----------------------------------------- | -------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| Model APIs | `createLLMAgent`, `createLLMOrchestrator` | The harness owns the conversation and tool loop; callers choose tools and instructions | Provider API keys, billed by the provider             |
| Agent SDKs | `createAgent`, `createOrchestrator`       | The provider SDK owns its session and coding tools                                     | Codex or Claude login; Claude can also use an API key |

Both paths implement `Agent` and can be composed into workflows. They do not have identical
capabilities or billing: see [authentication](#authentication) and
[agents that own their conversation](#agents-that-own-their-conversation).

Start with [installation](#install), then choose [workflows](#composing-agents-into-a-workflow),
[file tools](#agents-that-change-files), [code recovery](#going-back-through-what-an-agent-wrote)
or [worktrees](#working-apart-in-a-worktree). The [architecture](#architecture) describes
boundaries; [tests](#tests) and the [local smoke test](#local-development-smoke-test) cover
contributing and trying the library.

## Motivation

This project exists for three reasons, in this order:

1. **Learning.** Understand how agent SDKs work internally — the agent loop,
   messages, tool calls, cancellation, context continuity, and multi-agent
   coordination — by building the fundamental parts personally instead of
   consuming a framework. No LangGraph, no OpenAI Agents SDK as the engine;
   those come later as comparison points, not as foundations.
2. **A reusable base.** The harness is the library its consumers run agents on.
   It gains a capability, such as routing, typed tools or specialized agents,
   once a real consumer needs it. What a consumer builds on top, such as storing
   conversations or a memory, stays in that consumer.
3. **Defining how AI works inside MiKode.** Standards, explicit per-agent
   responsibilities and tools, traceability, and reproducible runs — following
   the conventions of the `mikode-engineering` repository.

The project advances in small vertical slices: each abstraction must be justified
by a real problem before it is introduced, and no public API is stabilized until
there is at least one real consumer.

## What it does today

The library runs a single agent or a composed workflow through the same `Agent` contract.
The repository's `cli/cli.ts` is a development chat for trying that contract, not a
persistent conversation service.

- **A provider-agnostic `Agent` contract** (`run(prompt, { signal, onProgress })`) with
  two paths to each provider — swapping one agent for another, anywhere in the
  composition, changes nothing else.
- **The Agent SDK path, the development CLI's default**: `CodexAgent` and `ClaudeAgent` drive Codex
  and Claude Code. Codex reuses one `Thread` across turns and Claude resumes via a
  captured `session_id`, so the provider keeps the context.
- **The model API path**: `LLMAgent` calls the OpenAI Responses API or the
  Anthropic Messages API and keeps the conversation itself, in a form that can move
  between providers. It runs its own tool loop over the tools it is given. The
  harness ships tools that read the repository (list, search, read), bounded by
  `.gitignore`, and `createFileTools`, which also change files in each provider's
  native format, every change recorded so it can be undone, and run the commands you
  configure, such as the tests, recording what each one changed too. `agentAsTool` offers
  one agent to another as a tool, such as a cheaper committer to a coding agent, working
  inside the caller's run.
- **The orchestrators**: coordinate a planner, an executor, and a reviewer.
  `createLLMOrchestrator` runs them in phases, on the workflow primitive: the
  planner plans the task in phases, which the user approves; each phase goes to
  the executor, which gets the plan and never the request, then to the reviewer
  with the phase's own diff, once the required checks you name pass, which the harness
  runs itself. A rejection goes back to the executor, and the second in a row to the
  planner, which replaces what is left of the plan. Every answer is JSON, validated
  before it is used. `createOrchestrator`, on the Agent SDKs and their subscriptions,
  runs one plan → execute → review round per attempt. Because both implement
  `Agent`, the chat loop drives them exactly like it drives a bare engine.
- **Workflows** (`createWorkflow`): stages you define, each with an agent and a context
  of its own, or code of yours, such as a check or a question to the user. A stage's JSON
  answer is validated before its transition picks the next stage, stops the run on purpose,
  or completes it. Only the data a transition hands
  over crosses to the next stage, and the types check it against what that stage takes.
- **A router** (`createRouter`): an agent that chooses, for each request, which of the agents
  and workflows you give it runs it, or that none can, and says what it chose and how
  confident it was in `AgentResponse.route`. It asks which earlier request a request continues
  when two are both likely, and passes that request and its answer to the route as context. It
  decides with Jev, TypeSafe AI's model of typed answers, by
  default.
  `createDefaultRouter` builds one with the routes every conversation starts from: `chat`,
  which talks and reads the project but changes nothing, and `coding`, the orchestrator.
- **Progress events**: engines report activity through a typed `ProgressEvent`
  callback, separate from the final response, so a caller decides how to render activity
  and the agent's answer. Available events depend on the path; the model API path does
  not stream response tokens.
- **The record of a run** (`onRecord`): the narration, each question and approval the run
  asked, and how it ended, completed, failed or cancelled, in one ordered stream of plain JSON
  entries, for a consumer that stores a run or forwards it.
- **Retry policy** (`RetryingAgent`) wraps individual agents, not whole
  workflows — a transient failure in one sub-agent is absorbed locally, without
  redoing another sub-agent's already-successful work.
- Cancellation with `AbortController`/`AbortSignal`, shared between the prompt
  and every agent call, all the way down through the orchestrator.

## Architecture

[`docs/architecture.md`](docs/architecture.md) is the current source for the module
boundaries, the dependency direction, the public contract, and the failure classification
every engine goes through. [`docs/decisions.md`](docs/decisions.md) keeps why each of them
was chosen.

## Current limitations

Conversation continuity within an agent instance is not durable conversation storage. An agent
of `createLLMAgent` can take a snapshot of its conversation, which a fresh agent restores
([saving and restoring a conversation](#saving-and-restoring-a-conversation)), and the
orchestrator of `createLLMOrchestrator` can take one of its session once a run ended
([a composed session](#saving-and-restoring-a-composed-session)); where a snapshot is stored is
the consumer's. A checkpoint inside a run, between two of its stages, is not supported yet
([#136](https://github.com/Mikode13/harness/issues/136)), and the Agent SDK engines take no
snapshot: their providers keep their conversations. The file-change history already writes
recovery data to disk, which is a separate capability.
`ProgressEvent` is activity narration; a run's record (`onRecord`) is the complete, ordered
observation of a run, but the harness stores neither: keeping the record is the consumer's.

Worktrees and file-access policies are not an operating-system sandbox. Consumers running
untrusted repository commands need to provide execution isolation. The library supports macOS
and Linux; Windows support is not available.

## Where it is going

Open work is tracked in GitHub issues:

- [#17](https://github.com/Mikode13/harness/issues/17): a decider on a model API to compare
  Jev with.

Deliberately out of scope for now: MCP, long-term memory, graph execution, and
file-based agent registries — each waits for a real need.

## Adding an engine

A new provider only needs one thing to compose safely into everything above:
**it must classify provider failures as `RecoverableError` or `UnrecoverableError`**
(`src/shared/domain/errors.ts`), rather than leaking a raw SDK error. Deliberate `AbortError`
and `TimeoutError` cancellation exceptions remain unchanged. `RetryingAgent` and
`OrchestratorAgent` both decide what to do next by `instanceof`-checking
against those two types; anything else leaking through is treated as
unrecoverable and ends the run, because nothing above the adapter can tell
whether replaying it is safe. Wrap every call into the underlying SDK,
including failures the SDK itself doesn't model as a domain error (network
errors, malformed responses): `classifyProviderFailure` covers a single call,
`classifiedProviderStream` covers an SDK stream. Both are deliberately narrow —
the classification must not span your own item mapping, logging, or the
consumer callback, or a failure in the host is reported as a provider failure
and gets retried. Those host failures are instead classified as unrecoverable,
because the provider turn may already have produced side effects. See the doc
comment on `Agent` in `src/agent/domain/agent.ts`.

## Install

```sh
pnpm add @mikode13/harness zod
```

`zod` 4 is a peer dependency: `defineTool` takes your Zod schemas, so the harness uses
your copy rather than bundling its own.

The package is ESM only and runs on Node.js 22 (22.13 or later) or 24. Its type declarations resolve
internal modules through the `imports` field of its `package.json`, so a TypeScript consumer
needs `moduleResolution` set to `node16`, `nodenext` or `bundler`; the legacy `node10`
resolution cannot read that field.

It supports macOS and Linux. Windows is not supported for now: the tools that write files,
undo a run and run commands are built and tested on macOS and Linux only.

An agent is built by a factory, then driven. The only output the package produces
on its own is diagnostic warnings on stderr, from a default logger that both
factories let you replace through their `logger` option:

```ts
import { createAgent, UnrecoverableError, type ProgressEvent } from '@mikode13/harness';

const agent = createAgent('anthropic', { model: 'sonnet' });
const controller = new AbortController();

const render = (event: ProgressEvent) => {
	if (event.type === 'agentMessage') process.stdout.write(event.message);
};

try {
	const result = await agent.run('Summarize this repository.', {
		signal: controller.signal,
		onProgress: render,
	});
	// `response` is empty when the run produced no text; `tokens` is missing when the provider
	// reported no usage.
	console.log(result.duration, result.tokens);
} catch (error) {
	// A failed run reports what it spent before failing.
	if (error instanceof UnrecoverableError) console.error(error.message, error.cause, error.tokens);
}
```

`readOnly: true` lets an agent of `createAgent` read files but not change them, whatever
`autoApprove` says: Claude Code is offered only `Read`, `Glob` and `Grep`, and Codex runs in its
read-only sandbox, where a command may still run but cannot write. Neither is held to the
project's folder or kept from its secrets the way a workspace holds a model API agent: what
each may read is its SDK's own policy, and the folder's own configuration, such as its hooks and
MCP servers, applies.

For a folder someone else wrote, such as a pull request's checkout, `readOnly: { root }` holds a
Claude agent to it:

```ts
const reviewer = createAgent('anthropic', { readOnly: { root: '/work/checkout' } });
```

The agent works in that folder and is refused anything whose real path, every link resolved, is
outside of it. No settings, hooks, MCP servers, skills, `CLAUDE.md` or memory apply, the folder's or the
user's. Everything in the folder can be read, `.git` included, so leave no credentials there. A
root that is not a folder is refused, and so is one for `openai`, whose sandbox lets a command read
anywhere.

A Claude agent narrates each `Read`, `Glob` and `Grep` as a `tool` event once it ends, and a
completed `Read` has the path of its `file`. When Claude Code compacts the context by itself, that
is a `compaction` event.

`ProgressEvent` is the public seam for live activity; rendering it is the
consumer's decision, not the harness's. `cli/progressEventFormatter.ts` is one
terminal-shaped implementation to copy from. New event types can arrive in minor
releases, so render the ones you know and ignore the rest. Swapping the agent for
`createAgent('openai')`, or for `createOrchestrator()` and its planner → executor →
reviewer workflow, changes nothing else in the snippet above.
`createOrchestrator({ provider: 'anthropic' })` runs every role on one provider, for
example when the other one is out of quota, and `roles` sets the provider, model and effort of
each role it names, as on `createLLMOrchestrator`. On Anthropic, Claude Opus 5.5 plans and reviews
and Claude Haiku 5.5 executes at `xhigh`, as `gpt-5.6-sol` and `gpt-5.6-luna` do on OpenAI.
`createLLMOrchestrator` without a provider has a mix of its own, which the Agent SDKs cannot run:
`gpt-6.2-sol` plans at `high`, `gpt-6-luna` executes at `xhigh` and Claude Sonnet 5.5 reviews at
`high`. A run that says how hard its task is
[changes those efforts](#reasoning-effort-by-task-complexity).

The optional `agent` field on an event identifies the orchestrator role that produced
it (`planner`, `executor`, or `reviewer`). The optional `summary` on a `tool` event
is narration only: it describes the model's call and is not the tool result. A failed
configured command may also carry its optional `exitCode`, and a failed call on the
model APIs its optional `error`: what the model was told went wrong, such as a patch
that did not apply. Both are narration; the command's output and changes still
arrive in the tool result. A role label is applied by the orchestrator,
including retries and later rounds, so a nested agent cannot accidentally attribute
its events to another role. Consumers should continue to handle events without these
optional fields.
`systemPrompts: { planner, executor, reviewer }` replaces a role's instructions;
a role left out keeps the harness's own, and the reviewer must still answer with
the JSON decision described on the option.

### Composing agents into a workflow

`createWorkflow` runs stages you define, each with an agent of its own, so each can use a
different provider, model and instructions. It works like a middleware chain: a stage's agent
starts with an empty context, builds its prompt from what the previous stage handed it, and
answers in JSON. The stage's `validator` turns the answer into a typed value, and its
`transition` picks what happens next. A stage's conversation stays with it; only the
transition's `input` reaches the next stage.

You declare once what each stage receives, and every transition is checked against it: a `go`
to a stage that does not exist, or with the wrong input, does not compile, and neither does a
workflow that leaves a stage out.

```ts
import { z } from 'zod';
import { createLLMAgent, createWorkflow, defineWorkflowStages } from '@mikode13/harness';

const Triage = z.object({ worthAnswering: z.boolean(), topic: z.string() });
const Draft = z.object({ text: z.string() });
const Review = z.object({ approved: z.boolean(), feedback: z.string() });

/** What each stage receives. */
interface Inputs {
	triage: string;
	draft: { topic: string; feedback: string };
	review: { topic: string; text: string };
}
const stage = defineWorkflowStages<Inputs, string>();

const workflow = createWorkflow({
	initialStage: 'triage',
	stages: {
		triage: stage('triage', {
			agent: () =>
				createLLMAgent('openai', {
					model: 'gpt-5.6-luna',
					systemPrompt:
						'Decide whether a question deserves an answer. JSON {worthAnswering, topic}.',
				}),
			prompt: question => question,
			validator: { validate: value => Triage.safeParse(value).data },
			transition: ({ worthAnswering, topic }) =>
				worthAnswering
					? { type: 'go', stage: 'draft', input: { topic, feedback: '' } }
					: { type: 'stop', result: 'Not worth an answer.' },
		}),
		draft: stage('draft', {
			agent: () =>
				createLLMAgent('anthropic', {
					systemPrompt: 'Write a short, accurate answer. JSON {text}.',
				}),
			prompt: ({ topic, feedback }) => (feedback ? `Revise it: ${feedback}` : `Topic: ${topic}`),
			validator: { validate: value => Draft.safeParse(value).data },
			// The stage's own input is the second argument, so the topic need not go through the model.
			transition: ({ text }, { topic }) => ({
				type: 'go',
				stage: 'review',
				input: { topic, text },
			}),
		}),
		review: stage('review', {
			agent: () =>
				createLLMAgent('openai', { systemPrompt: 'Review an answer. JSON {approved, feedback}.' }),
			prompt: ({ text }) => text,
			validator: { validate: value => Review.safeParse(value).data },
			transition: ({ approved, feedback }, { topic, text }) =>
				approved
					? { type: 'complete', result: text }
					: { type: 'go', stage: 'draft', input: { topic, feedback } },
		}),
	},
});

const result = await workflow.run('Why is the sky blue?', {
	signal: AbortSignal.timeout(10 * 60_000),
});
// 'completed' or 'stopped', and what each stage received, answered and chose.
console.log(result.status, result.result, result.stages, result.tokens);
```

- **Agents:** `agent` creates the stage's agent the first time the stage runs in a run.
  When the run comes back to a stage, as `draft` does after a rejected review, the same
  agent goes on with its conversation, so it remembers its first draft. The next run
  creates new agents, so two runs, even at once, never see each other's conversations.
  `agent` may return a promise, so a stage can create an agent that is built async, such as
  one from `createLLMOrchestrator`.
- **Transitions:**
  - `go` runs the stage it names, with `input`.
  - `complete` ends the run finished.
  - `stop` ends it early on purpose, and the result's `status` is then `'stopped'`.
  - A failure rejects the run, so a stop is never mistaken for one.
- **An unusable answer:** an answer that is not JSON, or that the validator rejects with
  `undefined`, is asked for again with the reason. The stage's agent answers at most
  `maxAttempts` times, 3 by default and settable per stage. Then the run fails with an
  `UnrecoverableError` carrying every answer's usage.
- **Code stages:** `stage.code(name, { run })` binds a stage that runs your code instead of an
  agent, such as a check, a question to the user or a read of what the run changed. `run`
  receives the stage's input and the run's own options, with its `signal` and `ask`, and
  returns the transition itself, checked as an agent stage's is. It runs once: there is no
  answer to validate. A failure ends the run as an agent's does: a cancellation or a
  `RecoverableError` or `UnrecoverableError` as it is, anything else as an
  `UnrecoverableError`. What it returns stands even if the run was cancelled while it ran,
  since what it did stays done; the next stage then does not begin.
- **What the run knows:** `result.stages` records, for each stage run in order, its input,
  its validated output, its attempts, usage and duration, and the transition it chose; a code
  stage's output is `undefined`, after one attempt.
- **Bounds:** `maxTransitions`, 100 by default, ends a loop of stages. Without the types, from
  JavaScript, `createWorkflow` checks the stage names and the initial stage; a `go` to a stage
  that does not exist fails the run when it is taken.
- **Narration:** `onProgress` receives a `workflowStage` event before each answer and a
  `workflowTransition` event after each choice. Stages run one at a time, so the agent
  events between them belong to that stage.
- **Cancelling and timing out:** the signal cancels the whole run. `AbortSignal.timeout`
  times it out, and `isAbortError` recognizes both.
- **A workflow runs the flow you picked:** to choose the flow for each request, give it to
  `createRouter` as a route ([routing a request](#routing-a-request-to-an-agent-or-a-workflow)).

### Routing a request to an agent or a workflow

`createRouter` takes the agents and workflows a request may go to, each with a name and a
description, and returns an `Agent`. Each run decides first, then runs the chosen route with the
run's options, and `AgentResponse.route` says what it decided:

```ts
import {
	createFileTools,
	createLLMAgent,
	createLLMOrchestrator,
	createRouter,
	type WorkspaceOptions,
} from '@mikode13/harness';

const reading: WorkspaceOptions = { roots: [{ path: process.cwd(), access: 'read' }] };
const workspace: WorkspaceOptions = { roots: [{ path: process.cwd(), access: 'write' }] };
const router = createRouter({
	routes: [
		{
			name: 'explain',
			description: 'Investigates the repository and explains code. Reads only.',
			agent: createLLMAgent('anthropic', {
				systemPrompt: 'You explain code in this repository. You change nothing.',
				tools: await createFileTools('anthropic', reading),
				workspace: reading,
			}),
		},
		{
			name: 'change',
			description: 'Plans a change, carries it out and reviews it.',
			agent: await createLLMOrchestrator({ workspace }),
		},
	],
});

const { response, route } = await router.run('Why does the parser test fail?', { signal, ask });
// route: { decision: 'route', route: 'explain', confidence: 0.91, asked: false }
```

- Pass only the routes this environment and its user can run: the router never checks
  credentials.
- A workflow of `createWorkflow` is a route through `workflowAsAgent`, which runs it on the
  request and answers with its result. One that takes and gives text needs nothing more; for
  others, `input` builds the workflow's input from the request and `answer` renders its result,
  told whether a stage `stopped` the run or it `completed`. The workflow's tokens, duration, run
  and session pass through, and the run's options reach it as they are:

  ```ts
  const interviews = workflowAsAgent(analyse, {
  	input: request => ({ transcript: request }),
  	answer: (topics, status) =>
  		status === 'stopped' ? topics.reason : `Practise: ${topics.list.join(', ')}`,
  });
  // routes: [..., { name: 'interview-analysis', description: '…', agent: interviews }]
  ```

- `route` is `{ decision: 'not_applicable', reason: 'no_route' }` when `none` is the likeliest,
  alone or tied. No agent runs, and the run completes with `noRouteAnswer` as its `response`,
  which tells the user none of the agents or workflows here can do it, and the probability of
  `none` as its `confidence`. The router goes on with the next request.
- Only routes that score strictly above `none` can run. Among those within 0.075 of the best
  score, the first in `routes` wins. List read-only routes first to prefer them in close calls.
- The router keeps the requests it routed and what each answered. When a request continues one
  of two or more of them and it cannot tell which, it asks through `RunOptions.ask`, with those
  requests as the options. It returns `not_applicable` with `reason: 'which_job'` if it cannot
  ask, if your reply leaves several jobs likely, or if the decider omits `continues` after
  a free-text reply. A decider can use `fresh` to identify a new job explicitly.
  A request that clearly continues one of them reaches its route with that request added.
- Its runs belong to one session, its own or the one `RunOptions.session` names, whichever
  route runs them: it passes that session to the route and returns it in every response, a
  run no route fits included.
- `confidence` is the decider's probability for what it decided, to debug a decision. The
  router asks which job a request continues when the likeliest earlier request is under 0.8
  and another is at least 0.05, thresholds calibrated on Jev's judgements of its eval cases.
- By default it decides with Jev, TypeSafe AI's hosted model, which reads `TYPESAFE_API_KEY` on
  the first run. Each decision sends TypeSafe the request, cut to 8,000 characters, and the
  latest eight requests the router routed with what each run answered, each cut to 2,000: what
  a route answered can quote the repository or a command's output. Pass a `decider` of your own
  to keep them in. Jev's usage is not in `tokens`.
- A custom decider must score every route and `none`, with no other names. Each distribution
  (routes, and optionally earlier requests plus `fresh`) must contain values from 0 to 1 that
  sum to 1 within 0.005 per value, the most that rounding each to two decimals moves the total.
  Invalid scores end the run with an `UnrecoverableError`.
- Jev also estimates how hard each request is, in the same call.
  The router takes the likeliest complexity, or the hardest of those within 0.075 of it, and at
  least that of the request it continues, so "yes, go on" after a migration is as hard as the
  migration. The route runs with it as its `complexity`, unless the run's options give one, which
  wins. `route.complexity` in the response has the `estimate` and the `effective` one. The router
  chooses the route without it, and `estimateComplexity: false` turns it off. A custom decider
  returns `complexity`, a probability for each of the four, or leaves it out.

#### The routes every conversation starts from

`createDefaultRouter` builds a router with two routes, then the consumer's own, so each client
sends every turn of a conversation, the first included, to the agent it returns:

- `chat` talks with the user: it answers, explains, discusses and gives opinions. It can read
  the project's files but changes nothing.
- `coding` changes the project: the planner → executor → reviewer orchestrator.

```ts
import { createDefaultRouter } from '@mikode13/harness';

const router = await createDefaultRouter({
	workspace: { roots: [{ path: process.cwd(), access: 'write' }] },
	routes: [{ name: 'interview-analysis', description: '…', agent: interviews }],
});
```

- `access` is `'model-api'` by default: chat is a `createLLMAgent` with the file tools of the
  workspace, every root turned to `read`, and coding a `createLLMOrchestrator` on it.
  `'agent-sdk'` builds them on the Agent SDKs and the current working directory instead: chat
  is a read-only `createAgent` and coding a `createOrchestrator`. It takes no `workspace`.
- `provider` runs every default route on one provider. By default chat runs on Anthropic, and
  coding on the orchestrator's default mix.
- `providers` lists the providers the default routes may run on, both by default. A `provider`
  or a role on one it does not list is refused, and with one listed every default route runs
  on it, as `provider` would.
- `coding: false` leaves coding out: chat and the consumer's routes still run, and a request
  for a change runs no route.
- `roles` sets the provider, model and reasoning effort of `chat`, `planner`, `executor` and
  `reviewer`, each it names, with the models of `createLLMAgent` on the model API and of
  `createAgent` on the Agent SDK. With `provider`, a role on the other provider is refused, so
  `provider` keeps every default route on one provider. A role's `effortByComplexity` picks its
  effort from the complexity the router estimates. The roles of the model API's default mix have
  one; a role named here has only the one you give it.
- `autoApprove` reaches only coding. On the model API it approves the edits the workspace
  already allows and runs no command; on the Agent SDKs it is their permission bypass, Codex's
  `danger-full-access` and Claude's `bypassPermissions`.
- `accesses` lists the accesses `configure` may move the routes to, and holds the router's own.
  It is the consumer's decision, not a setting: by default the router stays on the access it is
  created on, so a user's saved settings cannot move an `autoApprove` router onto the Agent
  SDKs' bypass. A router given a `workspace` cannot list `'agent-sdk'`.
- The consumer's routes come after the default ones and may not take their names, even coding's
  with `coding: false`. A close call between routes goes to the one listed first, so the default
  routes win it.
- `decider` is where each request goes to be routed, set apart from the routes' settings: Jev,
  by default, is sent every request whatever `provider`, `providers` and `roles` say.

`access`, `provider`, `providers` and `roles` are the execution settings: what a user permits the routes to
run on, as plain JSON a client can keep. `configure` replaces them between two runs, whole, a
field left out taking its default, `access` included, so the settings of a router that is not on
`'model-api'` name their access; the conversation goes on:

```ts
await router.configure({ provider: 'openai' });
```

- The router keeps the requests it routed. A default route whose settings change is built anew;
  on the model API, from the model API, it goes on from the conversation of the one it replaces,
  in that one's session, whatever its provider. On the Agent SDKs, or from one access to the
  other, it starts afresh, and a request that continues an earlier one still brings its answer.
  A route whose access, providers, models and efforts do not change is kept as it is, even when
  `provider` changes and every role it runs names its own.
- Settings it refuses, or a route it cannot build, leave the earlier settings in place. It
  refuses a key other than these four, so a misspelled one does not leave its setting at the
  default, and an `access` that `accesses` does not list. `configure` while a run works, or a run while it builds, fails with
  `RunInProgressError`.
- A route that fails, for example on a provider that is unavailable, ends the run with its
  failure, and the router runs no other route and moves to no other provider or access in its
  place. Its request stays in the conversation, answered with what stopped it, so a request
  that resumes it, on these settings or others, continues its job. What the run had done stays
  as it stays without a router: the files it changed, and the commits of
  `UnrecoverableCommittedRunError`. A cancelled run is not kept.

#### Going on in a new process

A router keeps its conversation in memory. Between runs, `snapshot()` gives it as plain JSON, and
the `restore` of the factory that built it, `createRouter` or `createDefaultRouter`, goes on from
it, so a consumer can build a router for each request and get the decisions one long-lived router
would have made. Without `restore`, a router starts an empty conversation, whatever session its
runs name: a session's id never looks anything up. The harness stores nothing; where, and for
how long, is yours. Here, in memory:

```ts
import {
	createDefaultRouter,
	type RoutedConversationSnapshot,
	type RunOptions,
} from '@mikode13/harness';

const conversations = new Map<string, string>();

async function answer(conversation: string, request: string, options: RunOptions) {
	const saved = conversations.get(conversation);
	const router = await createDefaultRouter({
		workspace,
		...(saved ? { restore: JSON.parse(saved) as RoutedConversationSnapshot } : {}),
	});
	try {
		return await router.run(request, options);
	} finally {
		conversations.set(conversation, JSON.stringify(router.snapshot()));
	}
}
```

- `createRouter`'s is a `RoutingSnapshot`: the router's session and the latest eight requests it routed, oldest first: each
  with what its run answered, the route that ran it, and, for one that continued an earlier
  request, the request its job started with, even when that one has left the eight.
- Take it once `run()` settles, also when it rejects: a request whose run failed is in it,
  answered with what stopped it, and a cancelled one is not, so what completed before stays. While
  a run works, `snapshot()` throws `RunInProgressError`.
- The routes, the decider and the settings are those of the router that restores it. An earlier
  request may name a route that router does not have: it is history for the decider, and only the
  new router's routes can run. Restoring runs nothing again: no agent, no tool, no decision.
- `createDefaultRouter`'s is a `RoutedConversationSnapshot`: that routing context, in `routing`,
  and, in `routes`, the conversations of `chat` and `coding` on the model API, a [conversation
  snapshot](#saving-and-restoring-a-conversation) and a [session
  snapshot](#saving-and-restoring-a-composed-session) with all that those hold. The new router's
  settings apply to them: they go on on whatever provider it gives them.
- A conversation the new router has no use for is left behind, and its own snapshot does not hold
  it: coding's with `coding: false`, and both on the Agent SDKs, whose routes start afresh. There, a
  request that continues an earlier one still brings that one, with its answer.
- What the agents of your own routes keep is in neither: restore a `createLLMAgent` or a
  `createLLMOrchestrator` you pass as a route with its own snapshot.
- **It can hold secrets**: an answer can quote the repository or a command's output, and the
  conversations of the default routes hold the files they read. Store it as you would those.
- One that is not whole throws `InvalidSnapshotError`, and one of a version this release does not
  restore `UnsupportedSnapshotVersionError`, before any route is built or request judged.

### Validating factory options

The provider-aware guards validate command-line strings before a factory is built. Use the
catalog for help text rather than copying the accepted values; choose the catalog and guards for
the path you are using:

```ts
import {
	agentModels,
	agentReasoningEfforts,
	createAgent,
	createLLMAgent,
	isAgentProvider,
	isLLMModelOf,
	isLLMReasoningEffortOf,
	isModelOf,
	isReasoningEffortOf,
	llmModels,
	llmReasoningEfforts,
} from '@mikode13/harness';

const providerInput: string = process.argv[2] ?? '';
const modelInput: string = process.argv[3] ?? '';
const effortInput: string = process.argv[4] ?? '';
const useModelApi = false;

if (!isAgentProvider(providerInput)) throw new Error('Unknown provider');

if (useModelApi) {
	if (
		!isLLMModelOf(providerInput, modelInput) ||
		!isLLMReasoningEffortOf(providerInput, effortInput)
	) {
		throw new Error(
			`Expected model ${llmModels[providerInput].join(', ')} and effort ${llmReasoningEfforts[providerInput].join(', ')}`,
		);
	}
	createLLMAgent(providerInput, {
		model: modelInput,
		reasoningEffort: effortInput,
		systemPrompt: 'Be concise.',
	});
} else {
	if (!isModelOf(providerInput, modelInput) || !isReasoningEffortOf(providerInput, effortInput)) {
		throw new Error(
			`Expected model ${agentModels[providerInput].join(', ')} and effort ${agentReasoningEfforts[providerInput].join(', ')}`,
		);
	}
	createAgent(providerInput, { model: modelInput, reasoningEffort: effortInput });
}
```

These guards describe the provider-wide catalogs. A client can still impose a model-specific
constraint, and the factory's client or engine validation remains the final boundary for values
that bypass the guards. On Anthropic, `opus`, `sonnet` and `haiku` name Claude Opus 5.5, Sonnet
5.5 and Haiku 5.5, and `fable` Claude Fable 5.1, through the Agent SDK and the Messages API
alike: the harness sends the model's ID, not the alias.

Every agent a factory returns already retries recoverable failures. A model or
reasoning effort the chosen provider does not support throws
`InvalidAgentConfigError` when the agent is built. Building a Codex agent throws
`UnrecoverableError` if the Codex CLI binary cannot be found, which happens when
optional dependencies were skipped at install time.

### Reasoning effort by task complexity

`effortByComplexity` gives an agent an effort for tasks of each complexity: `trivial`, `simple`,
`complex` and `very_complex`. `RunOptions.complexity` says how hard a run's task is:

```ts
const agent = createLLMAgent('anthropic', {
	model: 'sonnet',
	reasoningEffort: 'high',
	effortByComplexity: { trivial: 'low', simple: 'medium', very_complex: 'xhigh' },
	systemPrompt: 'You help with this project.',
});

await agent.run('Fix the typo in the title.', { signal, complexity: 'trivial' });
```

- `createAgent` and `createLLMAgent` take it, and so does each role in `roles`. Without it, every
  run has the configured effort.
- A complexity left out, as `complex` above, keeps `reasoningEffort`. So does a run with no
  `complexity`.
- **Inside a conversation the effort only rises.** Another effort makes the provider write the
  conversation to its cache again, which costs more than a lower effort saves. A trivial request
  after a very complex one keeps the higher effort. A snapshot holds the effort reached, and an
  agent restored on the same provider goes on from it. A conversation that ran there without
  `effortByComplexity` goes on from the `reasoningEffort` of the agent that restores it.
- An effort the provider does not support, or a policy that lowers the effort as the complexity
  rises, throws `InvalidAgentConfigError` when the agent is built.
- `complexity` reaches every role of an orchestrator and every stage of a workflow, but not the
  agents another agent's tool starts.
- A run given a `complexity` narrates an `effort` event as each agent starts, with the effort it
  uses, policy or not, so you can see what a policy would act on before you set one.

The roles `createLLMOrchestrator` runs without a `provider` have a policy already:

| Complexity          | Planner  | Executor | Reviewer |
| ------------------- | -------- | -------- | -------- |
| `trivial`, `simple` | `medium` | `medium` | `medium` |
| `complex`           | `high`   | `high`   | `high`   |
| `very_complex`      | `high`   | `xhigh`  | `xhigh`  |
| none given          | `high`   | `xhigh`  | `high`   |

A role you name in `roles` has only the `effortByComplexity` you give it. The roles of one
`provider`, those of `createOrchestrator` and a router's `chat` have none by default.

A router with the default decider estimates the complexity for you: see
[Routing a request](#routing-a-request-to-an-agent-or-a-workflow).

### Authentication

The two paths authenticate differently:

- `createAgent` and `createOrchestrator` use the Agent SDKs, which use the login of
  the Codex CLI and of Claude Code, so a run counts against that subscription.
- `createLLMAgent` and every role of `createLLMOrchestrator`, the executor included, call
  the model APIs, which bill per token and need the key of each provider they use in
  the environment: `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, or both for the
  orchestrator's default roles. A missing OpenAI key fails when the agent is built; a missing
  Anthropic key fails its first run.

The Claude Agent SDK
[authenticates with `ANTHROPIC_API_KEY`](https://code.claude.com/docs/en/agent-sdk) whenever
it is set, so with that key in the environment a Claude agent from `createAgent` or
`createOrchestrator` bills the key instead of the subscription.

### Agents that own their conversation

`createLLMAgent` takes a system prompt and the tools the model may call, and
returns the same `Agent`. `defineTool` builds a tool from a Zod 4 schema; a field the
model may leave out is `.nullable()`, not optional, because both APIs call tools in
strict mode. An optional `summarize` function receives the same input after Zod
validation and supplies the tool's short progress narration. It is called once per
model call; its output is never sent to the provider, and a throwing summarizer
ends the run as an `UnrecoverableError` before the tool is prepared or executed:

```ts
import {
	createLLMAgent,
	createWorkspace,
	createWorkspaceTools,
	defineTool,
} from '@mikode13/harness';
import { z } from 'zod';

const now = defineTool({
	name: 'now',
	description: 'The current time, in ISO 8601.',
	input: z.object({}),
	risk: 'safe',
	summarize: () => 'current time',
	execute: async () => new Date().toISOString(),
});

const workspace = await createWorkspace({ root: process.cwd() });
const agent = createLLMAgent('openai', {
	systemPrompt: 'You answer questions about this repository.',
	tools: [...createWorkspaceTools(workspace), now],
});
```

Each tool judges the `risk` of each call: `safe` (a read), `mutating` (a change git
can undo) or `destructive` (one that loses something), as a fixed level or as a
function of the validated input. Only a `destructive` call is held back. It runs
when the run's `approve` allows it, or always when the agent was built with
`autoApprove`, which is meant for CI where nobody can answer:

```ts
// `ask` stands for however your app asks its user.
await agent.run('Tidy the docs folder.', {
	signal: controller.signal,
	approve: async ({ tool, input }) =>
		(await ask(tool, input)) ? { approved: true } : { approved: false, reason: 'keep it' },
});
```

With no `approve`, a `destructive` call is denied. A denial is not a failure: the
model receives it, with the reason when there is one, and carries on. Progress
reports the call with `status: 'denied'`. An approver that throws, or answers
anything but a boolean `approved`, ends the run with an `UnrecoverableError`, unless
the run was cancelled, and the call never runs.

The harness keeps no state between runs, so "don't ask again" belongs to your
approver. `rememberApprovals(ask)` builds one: when `ask` answers
`{ approved: true, remember: true }`, later calls to that tool are allowed without
asking. An answer whose `approved` or `remember` is not a boolean throws, so it is
neither run nor remembered. Its `key` option decides what counts as the same call,
such as the tool and its path. The memory lives as long as the approver you created,
so create one per session, per user or per run.

A run given `ask` also lets the agent ask its user, through its own `askUser` tool,
what is theirs to decide: the shape of a public API, a new dependency, behaviour the
request does not ask for, or a choice with real trade-offs. The model sends one to
four questions, each with two to four options, and `ask` answers each one in order,
with the label of an option or with the user's own words:

```ts
await agent.run('Add a cache to the client.', {
	signal: controller.signal,
	ask: async questions => Promise.all(questions.map(question => askYourUser(question))),
});
```

Without `ask` the agent has no such tool, and neither does an agent given a tool of its own
named `askUser`, which keeps it. Questions the model wrote wrong go back to it to correct. An
asker that throws, or does not answer each question with some text, ends the run with an
`UnrecoverableError`. The Agent SDK engines ignore `ask`, and `createLLMOrchestrator` passes it
to every role.

### One run at a time, and what the user sends meanwhile

An agent continues one conversation, so it takes one run at a time: a `run()` that starts
while another run on the same agent works rejects with `RunInProgressError`, an
`UnrecoverableError`, and changes nothing. Queue what the user sends meanwhile, and run it
once the run in progress ends. For one chat, keep one agent; for another chat, create another.

A message the user wants read at once goes to the run in progress through an `Inbox`:

```ts
import { Inbox } from '@mikode13/harness';

const inbox = new Inbox();
const running = agent.run('Add the export button', { signal, inbox });
// Later, while it works:
inbox.send('Make it a dropdown too');
await running;
// What the run did not keep, such as a message sent after its final answer, is the next turn's.
const unread = inbox.close();
```

`createLLMAgent` reads what was sent once the step in progress ends, without cutting a model
call or a tool, as a message from the user. It also reads it while it waits for agents working
in the background, so the model can reconsider at once. The Agent SDK engines, the orchestrators
and the workflows never read it, so `close()` returns everything sent to them. Neither does a
run's last step, which has no step left to answer it. A run that fails before it is kept gives
back what it read: a retried attempt reads it again, or `close()` returns it.

### Sessions

Every run belongs to a session. Name it in `RunOptions.session`, such as your API's session
id with a name to show; without one, the run belongs to the agent's own session, which the
harness makes for each agent with an id a person can read, such as `smart-hawk-4821`.
`AgentResponse.session` returns the session the run belonged to, so a consumer that builds
its agent again passes it back to stay in the same session:

```ts
const first = await agent.run('Add the export button', { signal });
// Later, maybe with an agent built again:
await other.run('Make it a dropdown too', { signal, session: first.session });
```

An agent another agent started belongs to the outer run's session, and a workflow makes a new
one for each run that names none. A session without a `name`, or with a blank one, is shown by
its `id`. Each run that writes records its session in the workspace's history, as
`HistoryRun.session`, so a host can say whose change an undo takes back. It is the harness's
session, not a provider's, which stays inside its engine.

### Saving and restoring a conversation

An agent of `createLLMAgent` is a `ConversationAgent`: between runs, `snapshot()` gives
everything it recorded as plain JSON, and `createLLMAgent`'s `restore` builds a fresh agent that
goes on from it, as in a new process after a restart:

```ts
import { createLLMAgent, type ConversationSnapshot } from '@mikode13/harness';

const agent = createLLMAgent('anthropic', { systemPrompt, tools, workspace });
await agent.run('Add the export button', { signal });
await db.save(chatId, JSON.stringify(agent.snapshot()));

// Later, maybe in another process:
const saved = JSON.parse(await db.load(chatId)) as ConversationSnapshot;
const again = createLLMAgent('anthropic', { systemPrompt, tools, workspace, restore: saved });
await again.run('Make it a dropdown too', { signal });
```

The harness owns the format, its checks and the restore; you own where a snapshot is stored,
how it is named and listed, how long it is kept, and who may read it.

**What a snapshot holds.** The conversation's whole tree of turns: each turn, with every prompt,
answer, tool call and tool result in it, the turn it followed and the run of the workspace's
history it wrote in, and the turn the next run follows. Runs the harness keeps although they
failed are in it too: one cut by the output limit, and one stopped on a command or on calls that
kept repeating, each with every tool call answered. It also holds the agent's own
[session](#sessions), the latest move through the history the conversation followed, and the size
of the context the model was last sent, which decides when the harness compacts it. It holds the
providers' opaque data word for word, such as Claude's signed thinking and OpenAI's encrypted
reasoning. A snapshot is versioned, and each release says which versions it restores.

**It can hold secrets.** Tool results hold the contents of the files the agent read and the
output of the commands it ran, which may include whatever those printed. Store a snapshot as you
would the repository and its logs: with the same access, and deleted with them.

**What it does not hold.** No system prompt, no tool, no model, no credential, no approver: the
agent that restores it takes all of them from its own options, so a snapshot can never grant a
tool or an approval the restoring configuration does not. An approval remembered with
`rememberApprovals` lives in your approver, and a restored agent asks again. What the
conversation had read of each file is not kept either: a restored agent reads a file again before
it changes it, since the file may have changed meanwhile. Nor is what a run was doing: take a
snapshot once `run()` settles. While a run works on the agent, including between two attempts
of one retried run, `snapshot()` throws `RunInProgressError`; the run is recorded only when it
ends, so a snapshot never holds half a run. An agent that works inside another agent's run, such
as a stage of a workflow or an agent another agent's tool calls, throws it too until that outer
run ends: the run may still write, which ties the agent's turn to it.

**Another provider.** A snapshot one provider's agent took can be restored on the other's. Each
provider's client sends back only its own opaque data, so the other provider reads the text,
the tool calls and their results, and not the private reasoning, which stays in the conversation
and goes back to the first provider if the conversation returns to it. The size of the context is
measured again: providers count tokens their own way.

**The workspace's history.** A restored agent given the same `workspace` follows the history from
where the snapshot left it. A move made since, such as an undo in another process, is followed as
the agent would have followed it: the undone turns leave the context and the model is told what
was undone. A turn whose run retention chained into a later one counts as that run. A turn whose
run retention removed whole was on a branch the workspace had left, since retention removes whole
only runs off its current line, so it reads as undone, and the note names no file for it. A turn
whose run the history does not know is taken as a turn that wrote nothing, belonging to the run
of the turn before it: a run whose process died before it changed anything leaves the history so,
and so does a snapshot restored over another folder's history, whose earlier moves the agent then
takes as seen: the snapshot names the history it followed. A history deleted and made again in the
same folders has the same name and numbers its moves from 1 again; the agent takes it as another
history too, once its latest move is behind the last one the snapshot saw.

**When it cannot be restored.** `createLLMAgent` checks a snapshot whole before it builds
anything, so no model or tool runs. A snapshot whose version is a whole number of 1 or more this release does not restore throws
`UnsupportedSnapshotVersionError`, an `InvalidSnapshotError` with the `version` it names; anything else, a missing version included, that is not a whole
snapshot, such as a part of an unknown type, a turn that follows a later one or a tool call
without its result, throws `InvalidSnapshotError`. Both are `UnrecoverableError`s.

### Saving and restoring a composed session

`createLLMOrchestrator` returns a `SessionAgent`: once a run ended, `snapshot()` gives a
`SessionSnapshot`, which its `restore` goes on from in a fresh orchestrator, as
`createLLMAgent`'s does for one agent:

```ts
const orchestrator = await createLLMOrchestrator({ workspace, commands });
await orchestrator.run('Add the export button', { signal, ask });
await db.save(chatId, JSON.stringify(orchestrator.snapshot()));

// Later, maybe in another process:
const saved = JSON.parse(await db.load(chatId)) as SessionSnapshot;
const again = await createLLMOrchestrator({ workspace, commands, restore: saved });
await again.run('Make it a dropdown too', { signal, ask });
```

It holds the orchestrator's session and the conversation of each role, the planner's, the
executor's and the reviewer's, each a [conversation snapshot](#saving-and-restoring-a-conversation)
with all that holds and leaves out: what one says of secrets, approvals, file reads, providers and
the history holds for each role. Every other option, each role's prompt, model, tools and agents,
comes from the call that restores it. The agents that live only inside a run keep nothing: an
explorer, the committer, and an agent a role handed a task to with `agentAsTool`, whose answer is
in the conversation of the role that called it, so restoring never starts it again.

**The supported boundary is the end of a run.** A snapshot says where it was taken, `boundary:
'completed'`: no run was working, so no stage is half done. `snapshot()` throws
`RunInProgressError` while a run works, between two of its stages too. A checkpoint inside a run,
which would go on at its next stage without running the stages before it again, is not supported
yet.

**A run cut short is interrupted, never resumed.** A run the process did not finish, such as one
a crash or a closed process cut short, is in no snapshot. Restoring the last snapshot goes on from
the run before it, and runs nothing of the cut run again: not its prompt, its commands nor its
tools. The workspace's history lists the cut run as `interrupted`, with its session and its files,
and what it changed stays on disk, for the user to keep or undo through `History`; a restored role
reads a file before it changes it. Keep your own record of a run you started, such as the prompt
you sent, if the user should be able to send it again.

**When it cannot be restored.** `createLLMOrchestrator` checks the snapshot before it opens the
workspace or builds any agent: one of another `format` or `flow`, a boundary this release does not
restore, roles other than those three, or a role's conversation that cannot be restored throws
`InvalidSnapshotError`, and a version of 1 or more, a whole number, this release does not restore, of the session or of a
role's conversation, `UnsupportedSnapshotVersionError`; a missing version is malformed.

A workflow of `createWorkflow` takes no snapshot: each of its stages creates its agent for one run,
so once a run ended no conversation is left of it. An agent of yours that a stage gives every run
is yours to snapshot, if it is a `ConversationAgent`.

### The record of a run

A consumer that stores a run, or sends it to clients that connect later, takes its record:
everything the run produced, in the order it happened, from one callback.

```ts
import { runRecordVersion, type RunEntry } from '@mikode13/harness';

await agent.run('Add the export button', {
	signal,
	ask,
	approve,
	onRecord: async (entry: RunEntry) => {
		await store.append(conversationId, entry);
	},
});
```

Each entry is one of:

- `progress`: an event the run narrated, as `onProgress` received it;
- `question` and `answer`: what the run asked `ask`, as the asker receives it, and the answer,
  paired by `id`;
- `approvalRequest` and `approvalDecision`: what the run asked `approve`, as the approver
  receives it, and the decision, paired by the same numbering;
- `end`, always the last: `completed` with the `AgentResponse` that `run()` resolves with,
  `failed` with the error it rejects with (its message, cause, kind, tokens and, from
  `createLLMOrchestrator`, what it had committed), or `cancelled`, `by` an abort or a timeout,
  when it rejects with the signal's reason, which it still does.

The record observes the run: `onProgress`, `ask`, `approve` and the result work as they do
without it. Unlike progress, it is complete, so its contract for unknown types differs. Every
entry is plain JSON and carries `version`, `runRecordVersion` in the release that wrote it. A new
entry type, or any change an older reader would read wrongly, is a new version and a major
release; a field a reader does not need may be added in a minor one. Read an entry by its
`version`, and treat one you do not know as unreadable, not as something to skip. The event of a
`progress` entry is still narration: ignore an event type you do not know.

The callback takes one entry at a time: a promise it returns holds the entries after it until it
settles. Each entry is the callback's own copy, taken when it happened, so changing it changes
nothing the run, the asker or the approver hold, nor what `run()` returns. The run waits for every
entry so far before it asks, before it acts on the answer or the decision, and before it ends, so
a question is stored before anyone sees it, and `run()` settles once its end is taken. A
cancellation stops every one of those waits: a cancelled run rejects at once, and one that
completed resolves with its response, even while the callback still holds an entry, and the record gets its `cancelled` end once the entries before it
are taken. A later run of the same agent instance hands its record nothing until that one is taken whole,
whatever callback each run gives, so two runs' entries never mix in one store. The hold is per
agent instance: a consumer that builds a new agent for each run, as `createWorkflow` does for its
stages, orders its records itself, for example by waiting for a cancelled run's `end` before it
starts the next run's record, or by setting aside what arrives for a run it already closed. A callback that
throws or rejects ends the run with an `UnrecoverableError`, which nothing retries, so no tool
that already had effects runs again: a question it did not take is never asked, an approval it did
not take is never asked for and its call never runs, and an answer or a decision it did not take
is never acted on. It receives nothing more after that. A run that completed but whose end it did
not take rejects with an `UnrecoverableError` too, with what the run spent and, from a run that
committed, an `UnrecoverableCommittedRunError` with its commits, phases and `runId`; a run that failed or
was cancelled rejects with its own error, and the record's failure is logged.

What an agent another agent started asks is in the same record, with an `origin` that names the
`delegation`: each agent on the way, the outermost first, by the `name`, `callId` and
`subagent` of its `subagent` events. Its end is the `subagentEnded` event that narrates it; the
record's one `end` is the run's, which comes only once every such agent has stopped. In
`createLLMOrchestrator`, `origin.agent` names the role that asked, or that started the agent
that did; what the orchestrator asks itself, such as whether to carry out the plan, has neither.
The Agent SDK engines ask no one, so their record holds progress and the end.

The record belongs to the run you started: agents inside it, its roles and the agents it hands
work to, keep none of their own. A workflow from `createWorkflow` keeps no record of its own: it
passes `onRecord` on to each stage's agent, so a stage whose agent comes from a factory gives the
record of its own run, one after the other in the same callback: each ends with its own `end`
and numbers its questions and approvals from 1 again, so split the stream at each `end`. The
workflow's own `workflowStage` and `workflowTransition` events reach only `onProgress`, and what a
code stage asks through `ask` or `approve` is not recorded at all. The harness keeps no record: where it is
stored, and for how long, is yours.

### Agents that change files

`createFileTools` gives an agent the file tools of its provider, over the folders you
declare, each `read` or `write`:

- **OpenAI** gets `listFiles`, `searchText`, `readFile`, `readFiles` and its native
  `apply_patch`. `readFiles` reads up to 10 files or ranges in one call, and reports a file
  it cannot read in its place.
- **Anthropic** gets `listFiles`, `searchText`, its native text editor (whose `view`
  reads) and `delete_file`.

Give the agent the same `workspace`, so it follows what the history undoes:

```ts
import { createFileTools, createLLMAgent, type WorkspaceOptions } from '@mikode13/harness';

const workspace: WorkspaceOptions = {
	roots: [
		{ path: process.cwd(), access: 'write' },
		{ path: '/srv/standards', access: 'read' },
	],
};
const agent = createLLMAgent('openai', {
	systemPrompt: 'You fix bugs, with a test for each.',
	tools: await createFileTools('openai', workspace),
	workspace,
});
```

`workspace` gives no tools: it tells the agent where it works and has it follow the
history. An agent given a workspace and no tools at all is refused with an
`InvalidAgentConfigError`; one with only tools of your own is built, and one with neither
works from its prompt alone.

Every tool goes through one access policy:

- it refuses a path outside the roots;
- it refuses a file `.gitignore` excludes;
- it refuses git's metadata, the history itself, and a secret such as `.env`, `.env-production`,
  `prod.env`, `.npmrc`, `.pypirc`, `credentials.json`, `terraform.tfvars` or a private key such
  as `id_rsa_work` (never a `.pub` key). Templates such as `.env.example` stay open. Add more
  secrets with `secrets.protect`, or open exact files, such as a committed `.npmrc` without a
  token, with `secrets.allow`.

A change happens only in a `write` root, and only from a version of the file the agent
read: editing a file it never read is `READ_REQUIRED`, and editing one that changed since
is `STALE_FILE`. Every change is recorded before it is made, so the history can undo the
run.

With `workspace`, the agent's system prompt is followed by the roots and how to name a file
in them. After the user undoes runs, the agent's next run starts from its conversation as it
was then, with a note on what was undone and why. By default that note carries a summary
from the provider's cheap model, Claude Haiku or `gpt-6-luna`, billed with the run;
`summarizeUndone: false` keeps to the undone prompts. A run that changed a file names its
run in `AgentResponse.runId`. Progress reports each change as a unified `diff` on the tool's
`completed` event.

For debugging, `onTranscript` receives what the model saw in each run once the run ended,
completed, failed or cancelled. A `Transcript` has the run's `outcome`, the role it was of in
`createLLMOrchestrator`, or `explorer`, and a `content` of plain JSON: the instructions, the
tool definitions, the run's messages with what the tools returned, and the error a run that did
not complete ended with. The transcript of an agent another agent handed a task to also has
`delegation`: the tool, the call's id and the subagent's number that started it. `content`
has no stable shape; read it, but do not build on it. A callback that fails is logged, and the
run stays as it ended.

`createLLMOrchestrator()` takes the options of `createOrchestrator()` plus `workspace`,
`roles`, `maxSteps`, `compactAt`, `commands`, `formatter`, `summarizeUndone`, `onTranscript`,
`removeWorktree`, `agents`, `autoCommit`, `commitQuestion`, `requiredChecks` and `limits`, and
returns a promise. Every role runs on the
model APIs:

- the planner and the reviewer read, with a `showChanges` tool that gives the current task's
  changes as far as each may read them, and an `explore` tool that sends up to 4 read-only
  explorers at once, one per question, on the role's provider's cheaper model at `medium`:
  Claude Haiku 5.5, or `gpt-6-luna`. Each starts from its question alone and reports where
  the answer is, the files and line ranges, as a librarian says where a book is; the role
  then reads those ranges itself, with `readFiles`, instead of searching the repository. They
  work in the background, as the agents of `agentAsTool` do, and each report reaches the role
  when its explorer finishes. Their usage counts in the run's, and their narration arrives as
  `subagent` events;
- the executor gets its provider's file tools. `autoApprove` reaches only the executor;
- each role gets the commands whose `roles` name it; a command names only the executor unless
  it says otherwise;
- each role gets the agents `agents` gives it, from `agentAsTool`, beside its own tools: the
  planner and the reviewer keep their explorers. They only read, so their agents only read too;
  the executor's may write within the `write` roots.

```ts
// Each from agentAsTool, as in "Agents that hand work to other agents" below.
createLLMOrchestrator({ workspace, agents: { planner: [architect], executor: [commit] } });
```

Each role's run stops after a number of calls to the model: 80 for the executor and 65 for
the planner and the reviewer by default. `maxSteps` changes it, as one number for every role
or per role, with no upper bound:

```ts
createLLMOrchestrator({ workspace, maxSteps: { executor: 120 } });
```

`roles` chooses the provider, the model and the reasoning effort of each role it names, over
those of `provider`; a role left out keeps its own. The explorers a role sends follow its provider,
and the committer the executor's, on that provider's cheaper model; the summary of what the user
undid comes from the planner's provider for every role. A model or effort the provider does not
support is refused with `InvalidAgentConfigError`:

```ts
createLLMOrchestrator({
	workspace,
	provider: 'openai',
	roles: { reviewer: { provider: 'anthropic', model: 'opus', reasoningEffort: 'high' } },
});
```

`createLLMAgent` takes one number, 65 by default.

Anthropic keeps what a call writes to its cache for five minutes after the last call that read
it. `cacheLifetime: '1h'` on `createLLMAgent` keeps it for an hour, for an agent whose next call
may come later, such as one that waits for its user; on `createLLMOrchestrator` it names the
roles, as `{ reviewer: '1h' }`. An hour-long write costs twice the input price, a five-minute one
1.25 times, and a read the same, so an hour pays only when calls come more than five minutes
apart. It is for Anthropic only: OpenAI keeps its cache at least 30 minutes, which cannot be
changed, and an agent or a role on OpenAI given one is refused with `InvalidAgentConfigError`.

A run also watches for a model that is stuck. Two endings of one command, with the same input,
are alike when it printed the same, all of it, colors aside and the times a known test runner
prints, and either failed both times or passed with no file changed between them: a check that
passes after every change is never counted. On the third ending alike the model is warned. On the
fifth, the run asks you through `ask` whether to go on, and so it does, before they run, when
five answers in a row ask for exactly the same tool calls. **Another attempt** lets it go on
once, **Stop** ends it, and words of your own reach the model. A run stopped this way, or with no
`ask` to ask, fails with `UnrecoverableError`, and is kept in the conversation with its changes,
so your next prompt continues from it.

Each agent's context is compacted once it passes its model's threshold: 450,000 tokens for
Claude Opus, Fable and Sonnet and GPT astra, sol and terra, 250,000 for `gpt-6.2-sol`, which costs
more per token past 272,000 tokens of prompt, and 125,000 for Claude Haiku and GPT luna. The provider compacts it on its side, inside the call that passes the threshold,
replacing the turns before that call with its own summary, which only its model reads back; the
conversation keeps every original turn. The call that compacts can lose its cache, as it did on
OpenAI, so keep the threshold well above what a task needs. `compactAt` changes it: like
`maxSteps`, one number for every role or per role, and `createLLMAgent` takes one; on Anthropic
it must be at least 50,000. `false` turns compaction off:

```ts
createLLMOrchestrator({ workspace, compactAt: { executor: 200_000 } });
```

`compaction: 'recent'` has the harness compact it instead, for the agent and for every role:
before the next call, the agent's own model summarizes the context, reading it from its
provider's cache, and only the run's prompt and its last 10 answers, each with its tool
results, are kept word for word after the summary, without their signed reasoning; earlier runs
are always summarized. The
conversation still keeps every turn; only what the model is sent starts at the summary.

`compaction: 'jev'` summarizes the same way, but TypeSafe's Jev chooses what is kept: the run's
prompt, the model's last answer with its tool results, and each earlier tool result Jev judges
the agent still needs word for word, with its call. Jev is sent the run's prompt, the model's
last answer and each of those tool results, so what the tools read leaves for TypeSafe. It reads
its key from `TYPESAFE_API_KEY`;
without one, or when Jev fails, the recent choice is made instead, and logged.

Either way, a context that no longer fits the model is compacted once and the call tried again;
in the recent mode the model summarizes a transcript of it. When it still does not fit, the run
fails with `UnrecoverableError`. A `compaction` event says who compacted, why, and how many
tokens of context it compacted: after the `step` of the call that compacted, or once the
harness's summary is written. The summary's tokens count in the run's.

Without `workspace` it works on the current directory, read only. One run of the
orchestrator is one run of the history, every phase included.

#### Phases, checks and limits

The planner answers with a plan in phases. With `ask`, the user approves it first: **Approve**
carries it out, **Stop** ends the run before any phase, and any other answer is a correction
the planner plans again with. Each phase goes to the executor, then to its barrier, then to the
reviewer with the phase's diff. A rejection goes back to the executor, and so does a phase
whose required checks do not pass. The reviewer keeps its conversation through the run, so it is
sent the request and the plan once, and again only when the plan changes, and after a rejection,
the changes since the review that rejected the phase.

`requiredChecks` names the configured commands every phase must pass, each with the values of
its parameters. A parameter left out is not given, so a run of `test` on some files never counts
for `{ command: 'test' }`, and neither does a run of a command of that name whose `env` differs,
such as one an agent of `agentAsTool` was given with a variable that skips the tests. At each
barrier, before each review, and again after the review before a commit or the end of the run,
the harness runs with no model each check that never ran, or ran on files that changed since,
and does not run one that already failed for these files. A check that another check's run
changed the files under runs again, up to 3 passes in all, so a check that writes, such as a
snapshot, settles. It asks no approver, whatever `autoApprove` says: listing a command in
`requiredChecks` approves its runs. A check that does not pass sends the phase back to the
executor with its output. A check that names no command, or a value that does not fit it, is an
`InvalidAgentConfigError` when the orchestrator is built.

`limits` sets how far a run goes, each a positive integer:

- `rejections`, 2: rejections of a phase in a row before it goes to the planner, which replaces
  what is left of the plan, as it does when the executor or the reviewer says the plan is wrong;
- `replans`, 2: times a phase may go to the planner;
- `phases`, 50: the phases a plan may hold;
- `corrections`, 3: the user's corrections of the plan.

A first plan longer than `phases` is an invalid answer, which the planner is asked for again. Past
any other limit, the run does not throw. Its `response` says what is unfinished and which checks do
not pass, the logger is warned, and nothing more is committed; what the phases changed stays on
disk. `AgentResponse.phases` lists each phase of the plan, `approved`, `unfinished` or
`pending`, with what the executor said, its checks and, when the run commits each phase, its
commit. `AgentResponse.verification` holds the checks for the files as the run left them, `met` or
not: an unfinished run runs them once more as it ends. The last commit's hooks run after that
check, so what a hook changed, such as a formatter's rewrite, is not checked; the commit's
report names it in `unreviewed`.

```ts
const orchestrator = await createLLMOrchestrator({
	workspace,
	commands,
	requiredChecks: [{ command: 'test' }, { command: 'lint' }],
	limits: { rejections: 3 },
});
const { response, verification, phases } = await orchestrator.run(task, { signal, ask });
if (verification && !verification.met) console.warn(response);
```

Once the reviewer approves a run that changed files in a `write` root, the orchestrator can
commit them, after the required checks pass again. `commitQuestion` says when it asks, through
`ask`:

- `'end'`, the default: once the last phase is approved, for one commit with everything;
- `'phase'`: after each approved phase, for a commit of its own. What the user declines is
  asked about again with the next phase;
- `'plan'`: with the plan, where the user chooses **Approve, commit at the end**, **Approve,
  commit each phase** or **Approve, do not commit**, and is not asked again.

Only the answer **Commit** commits, and anything else, words of your own included, leaves the
files changed and uncommitted. `autoCommit: true` commits without asking, for CI, at the end or
after each phase; with `'plan'`, which only asks, it is an `InvalidAgentConfigError`. Without
`ask` and without it, nothing is committed. The
`committer`, on the executor's provider's cheaper model, with no tools, writes the message
from the request, the plan, the diff and the branch's recent subjects, and the harness
commits with git, so the repository's hooks run, with a command's environment and what
signing needs, `SSH_AUTH_SOCK`, `GPG_TTY`, `GNUPGHOME`, `GPG_AGENT_INFO` and `XDG_CONFIG_HOME`,
and the author git's identity variables name, `GIT_AUTHOR_*`, `GIT_COMMITTER_*` and `EMAIL`:
never the provider keys. Its progress arrives with
`agent: 'committer'`, and its usage counts in the run's.

A commit holds what the reviewer read: the run's changes are taken before each review, and a
repository where any of them changed since, or where the run changed another file since, as a
command of the reviewer's can, is left uncommitted. It holds only the run's own files, never
what else is staged. A file is left out, and the report says why, when it held changes of yours
before the run, or a version of yours staged, there or in its way above or below it, changed
after the run last changed it, was changed by someone else while the run worked, is a link or a
submodule in git, or sits under a folder that became a link; files git ignores are not
committed, and files a command of the run already committed are not committed again. A
repository is left whole when no branch is checked out, or when git is in the middle of a merge,
a rebase or another operation, or in a sparse checkout.

The commit is one of the run's changes: undoing the run keeps, reverts or resets it, as for the
commits of a command, and redoing puts it back. `AgentResponse.commits` reports it, every commit
of the run together when it commits each phase: `committed`, `declined`, `nothing` when no file
could be committed, or `failed` when git refused every commit, as a hook that rejects it does.
The run succeeds either way, with the files changed. Each repository says its `outcome`, the
commits made, the paths they hold and those left out, a hook's included, and `unreviewed`, the
paths a hook, a filter or an edit made while git committed changed beyond what was reviewed.
When git cannot be read, the run fails with `UnrecoverableError`, and so it does when the
committer fails, as any role's failure ends the run. A run that fails once an earlier phase is
committed rejects with `RecoverableCommittedRunError` or `UnrecoverableCommittedRunError`, of
the failure's own kind, which carry the run's `commits`, `phases` and `runId`, since those
commits stay in git; a cancellation is let through as it is. An orchestrator that runs inside
another agent's run, as an agent of `agentAsTool`, never commits: that run holds the other
agent's changes too. It does not commit on Windows, where `autoCommit` is an
`InvalidAgentConfigError`.

```ts
const { commits } = await orchestrator.run(task, { ask });
for (const { repository, outcome, reason, commits: made } of commits?.repositories ?? []) {
	console.log(`${repository}: ${outcome}${reason ? ` (${reason})` : ''}`, made);
}
```

### Agents that hand work to other agents

`agentAsTool` offers an agent to another one as a tool. The calling model writes the task, and
a new agent from the `createAgent` option works on it in the background while the caller goes
on. Specialists can come from a package you reuse in every project, or be written in one
project:

```ts
import { agentAsTool, createFileTools, createLLMAgent } from '@mikode13/harness';

const tools = await createFileTools('anthropic', workspace, { commands });
const commit = agentAsTool({
	name: 'commit',
	description: 'Commits the work done so far, with a message that says why.',
	createAgent: () =>
		createLLMAgent('anthropic', {
			model: 'haiku',
			systemPrompt: 'You commit the changes you are told about, one commit, with a clear message.',
			tools,
		}),
});
const coder = createLLMAgent('anthropic', {
	systemPrompt: 'You write code, with a test for each change, and commit when the tests pass.',
	tools: [...tools, commit],
	workspace,
});
```

The agent works inside the caller's run:

- what it writes is the same run of the history, so one undo reverts both; it keeps its own
  tools' access policy, and edits only what it read itself;
- it never writes more than the agent that called it: only within the `write` roots of that
  agent's `workspace`, and nowhere when that workspace only reads. A calling agent with no
  `workspace`, such as a coordinator that only hands out tasks, sets no limit of its own. Its
  tools that may write elsewhere, a command included, are refused before anyone is asked, and
  the model is told why. Where your own `Tool` writes is unknown, so under an agent that only
  reads, a call your tool judges `mutating` or `destructive` is refused too; under an agent
  that writes, it writes wherever your tool does;
- what it spends counts in the caller's `tokens`, a failed attempt included;
- it asks and is approved through the run's `ask` and `approve`, which agents working at once
  may call before an earlier call has its answer; one person at one terminal needs them queued,
  as the CLI does. Delegating never grants `autoApprove`; the agent has it only if the
  `createAgent` option gave it. Handing over a task asks no one unless you set
  `risk: 'destructive'`;
- its progress arrives as `subagent` events of the call, with the tool's `name`, and its
  transcript names the call in `delegation`. The call's own `tool` event ends with
  `status: 'sent'`, the agent's events keep arriving after it, and a `subagentEnded` event says
  when it ended and how: `answered`, `failed`, or `stopped` because the run ended. In the run's
  record, its questions and approvals name it in their `origin`.

The call answers at once, telling the model the agent works in the background. When the agent
finishes, only its answer reaches the caller's model, in a message of its own at the caller's
next step; nothing else of its work does. The caller reacts to each answer as it arrives. An
answer the caller gives while agents still work is a wait, narrated like any other message:
the run makes no call to the model until the next agent answers, and it ends only when the
caller answers with nothing pending. Waiting counts against the caller's `maxSteps`, and each
agent has its own.

Agents that write work at once too. The history stays exact, because every change and command
of a run is made one at a time, but agents working at once can see each other's unfinished
work, and a long command holds the others' writes until it ends. An agent that fails answers
with why, for the model to act on. A cancellation, or your approver or asker failing inside an
agent, ends the run: every agent still working is stopped, the run ends once they have, and
what they had changed stays in the run's history. A call deeper than `maxDepth`, 2 by default,
is refused. Only agents from `createLLMAgent` work this way: an Agent SDK agent from the
`createAgent` factory runs as a run of its own.

### Running the project's commands

With `commands`, `createFileTools` and `createLLMOrchestrator` add `runCommand`, which runs
one of the commands you configure, by name. Nothing goes through a shell, and the model
fills only the parameters a command declares:

```ts
const tools = await createFileTools('openai', workspace, {
	commands: {
		test: {
			description: 'Runs the tests. Give the test files to run only those.',
			executable: 'pnpm',
			args: ['vitest', 'run', '--', { type: 'paths', name: 'files', description: 'Test files' }],
		},
		format: { description: 'Formats the repository', executable: 'pnpm', args: ['format'] },
	},
});
```

- **Parameters:** `paths` inside the roots that the agent may read; a `choice` among the
  values you list; or `text` that matches your pattern and never starts with `-`.
- **Approval:** every call of an agent asks the approver, which sees the exact program,
  arguments and folder in `request.command`. `autoApprove` skips it. The `requiredChecks` the
  harness runs itself never ask: listing a command there approves it.
- **Roles:** in `createLLMOrchestrator`, a command goes to the executor, or to the roles its
  `roles` lists, such as `['planner', 'executor']` for one that reads an issue. Whoever runs it,
  its files are captured around it. `createFileTools` offers every command.
- **Environment:** a command inherits only `PATH`, `HOME`, `TMPDIR`, `USER`, `SHELL`, `LANG`
  and `LC_*`, plus its own `env`. The provider keys never reach it.
- **Limits:** 10 minutes, then its whole process group is stopped (`timeoutMs`). The model
  reads the last 16 KB of its output (`outputBytes`).
- **History:** the files of the `write` roots are captured before each command and compared
  after it. What it changed is recorded in the history, so `undo` takes it back.
  - Not covered: what `.gitignore` excludes (`node_modules`, build output), secrets, files
    outside the roots, the network and remote services.
  - A timeout or a cancellation is never reported as a finished command.
- **Not on Windows yet.**

A command is trusted execution, not a sandbox. A test runs the repository's code, including
code the model just wrote, with everything your account can reach. The secret rules of the
file tools do not apply to it, so a command can print a secret into the model's context.
Configure only commands you would run yourself on that repository.

### Formatting what the agent writes

With `formatter`, `createFileTools` and `createLLMOrchestrator` run your formatter on every
file an edit creates or changes, right after writing it. The edit's response shows the lines
the formatter rewrote, as it left them, and the model must read a file the formatter rewrote
again before it edits it, so it never edits on from the lines it sent:

```ts
const tools = await createFileTools('openai', workspace, {
	formatter: { executable: 'pnpm', args: ['exec', 'prettier', '--write', '--ignore-unknown'] },
});
```

- **Arguments:** the file's path is always the last one, relative to the formatter's `cwd`.
- **History:** what the formatter changes in that file is recorded, so `undo` takes it back with
  the edit. Changes it makes to other files are not.
- **Failures:** a formatter that fails, runs past its limit (1 minute, `timeoutMs`) or cannot
  start leaves the file as the model wrote it, and the model reads why.
- **Environment:** as a command's: no shell, and only the inherited few variables plus `env`.
- **Approval:** none, as for the edits themselves. A formatter that loads configuration from
  the repository, as prettier does, runs code the model can write there.
- **Not on Windows yet.**

### Going back through what an agent wrote

The harness's write tools record every run that changes files, outside the repository,
under the platform's state directory. `createHistory` reads that record and moves the
workspace through it:

```ts
import { createHistory, historyStart } from '@mikode13/harness';

const history = await createHistory({ root: process.cwd() });
const { runId } = await agent.run('Rename the helper.', { signal: controller.signal });

if (runId) console.log(await history.changes(runId)); // a git-style diff
await history.undo({ reason: 'keep the old name' });
await history.redo();
await history.goTo(historyStart); // as it was before the agent's first run
```

`list()` gives every run kept, oldest first, with its parent, status, the files it changed and
the session it came from, and the run the workspace is at (`head`), absent at the start. A run
of `createLLMOrchestrator` also says who changed each file, in `authors`: the role, such as
`executor`, an agent it handed work to, as `executor › commit`, or `harness` for a required
check the harness ran or what a hook changed while it committed; the diff `changes` gives says
it too, as `# a.ts: changed by executor`. Runs form a tree: going back and writing again starts
a new branch, and `goTo` reaches the old one. `redo` returns towards where the workspace was
most recently. A run's `runId` is in its `AgentResponse` when it changed a file, and a run that
failed or was cancelled after writing is still listed, with that status. A run that changed
nothing is not kept.

A move writes a file only if it still holds what the history expects. A file you
changed since is left as it is and named in the move's `conflicts`, and the move is
then not `complete`. So is a file a command changed into, or from, something the history
cannot copy, such as a file over 64 MB: what it held on the other side is unknown. The
reason is kept with the move.

When a configured command commits, the run records the commits it made: those new on the
branch it ran on, as long as that branch stayed checked out and only moved forward, so
commits a `git pull` brings in count too. `list()` gives them in each run's `commits`, per
branch of each repository, so a host can show them before a move that undoes the run. What
undoing does with them is `commits` in the move's options:

- `keep`, the default, leaves them on their branch. Git then shows the restored files as
  changes against a commit that still holds the run's.
- `revert` adds commits that take them back.
- `reset` moves the branch back to before them, only when no other commit is among them or on
  top, none is a merge, the branch's upstream holds none of them, and the branch is still
  checked out.

Redoing, or a `goTo` forward, always puts back what an earlier move took back: the branch goes
forward to the same commits when it has not moved since a reset, and they are cherry-picked,
as new commits, otherwise. The move's `git` reports each branch of each repository: the
action, `done` or `left` with the `reason` git could not follow, such as a revert that
conflicts, and each commit with the run that made it, whether the move undid or redid that
run, and, for one cherry-picked, the `original` it re-applies. The files move either way. An
agent over the workspace is told what git did with them, on its next run. Reverting and
cherry-picking need git 2.40 or later; with an older git, the branch is left, and the `reason`
names the version. In a sparse checkout, or with `skip-worktree` entries in the index, only `keep`
follows: the other actions leave the branch.

```ts
const move = await history.undo({ commits: 'revert' });
for (const { branch, action, outcome, reason } of move.git ?? []) {
	console.log(`${branch}: ${action} ${outcome}${reason ? ` (${reason})` : ''}`);
}
```

A move can be tied to where the workspace is. Pass `from`, a run or `historyStart`, and
the move happens only if the workspace is still there; otherwise it fails with
`WorkspaceMovedError` and changes nothing. Pass it when you showed the user what a move
will do, so a run that ends while they answer cannot make it do something else:

```ts
const { head } = await history.list();
// … show the user what undoing `head` does, and wait for a yes …
await history.undo({ from: head ?? historyStart, reason });
```

A consumer branches on five errors: `WorkspaceBusyError` while a run or another move
holds the workspace, `WorkspaceMovedError` when it is not at `from`,
`NothingToMoveError` with nothing to undo or redo,
`UnknownRunError` for a run the workspace never had, and `HistoryExpiredError` for one
retention took. The history keeps 25 runs per workspace. Older runs are chained into
the next, so `historyStart` always restores the original state. For a chained run,
the error's `keptIn` names the run that now holds its changes, and that run's
`absorbed` in `list()` names it.

The history is not version control. It holds only what the harness's own tools wrote:
not your edits, not other programs', and not the Agent SDK engines' changes. The lock
keeps a second harness run out, but not an editor.

### Working apart in a worktree

Runs that only read never hold the workspace, so several chats can read and plan in one
folder at once. Only one run at a time writes there. For runs that write side by side,
give each its own git worktree: a folder of its own, with a history of its own.

```ts
import { createFileTools, createWorktree, type WorkspaceOptions } from '@mikode13/harness';

const { path } = await createWorktree({
	repository: process.cwd(),
	branch: 'feat/export-button',
	from: 'main',
});
const workspace: WorkspaceOptions = { roots: [{ path, access: 'write' }] };
const agent = createLLMAgent('openai', {
	systemPrompt: 'You build the export button, with a test for it.',
	tools: await createFileTools('openai', workspace),
	workspace,
});
```

The worktree checks out `branch`, a new branch started at `from`. Without `path` it goes
beside the repository's main folder, in `../<repository>-worktrees/<branch>`, with any
`/` in the branch made a `-`. It fails with an `UnrecoverableError` when the branch
exists or is not a valid name, `from` names no commit, or the folder exists and is not
empty. A failure leaves no branch or folder of its own behind.

Worktrees need git 2.36 or later, the first whose `worktree list` can name a folder whose
path holds a newline. With an older git, `createWorktree` fails with an
`UnrecoverableError`, and `removeWorktree: true` fails with an `InvalidAgentConfigError`
when the tools are created; both name the version found.

The harness never removes a worktree. An agent given `removeWorktree: true`, in
`createFileTools` or `createLLMOrchestrator` for its executor, can remove one when the
user asks. It removes the folder and every file in it, never the branch, which keeps
its commits. Each call asks the approver, and the request's `worktree` says what is
lost: `uncommitted` counts the files with changes no commit has, `ignored` the paths
`.gitignore` excludes, such as `.env` or `node_modules`, a folder once, and
`commitsOnlyHere` the commits only a detached HEAD holds. An ignored folder is never
looked into, so what is written in it while the user is asked goes too: when `ignored`
is not zero, say so in the question. The tool's answer tells the model the same. The
tool refuses the repository's main folder, a worktree the agent works in, and a locked
one. Once approved, it claims the worktree, so no harness run starts writing in it,
and removes nothing while a run may write there, from the worktree, a folder inside it
or a second root, or if the worktree changed while the user was asked: the model then
calls it again, and the user is asked anew.

### Rules for runs that share a folder

The harness coordinates its own runs on one folder by these rules. Each refusal says which
rule stopped it, worded so the model can tell the user why it cannot go on.

1. **An agent takes one run at a time.** A second `run()` on a busy agent rejects with
   `RunInProgressError`. Queue the message, or send it to the run in progress through
   its `Inbox`.
2. **Reading never waits.** Any number of runs read and plan in one folder at once.
3. **One run at a time writes to a workspace.** A run holds its workspace from its first
   write until it ends, and so does an undo, a redo or a `goTo`. Meanwhile another run's
   write is refused and the model is told why, and a move rejects with
   `WorkspaceBusyError`. For runs that write side by side, give each its own worktree.
4. **No worktree is removed while a harness run may write in it,** from the worktree, from
   a folder inside it, or through a second root, and no run starts writing in a worktree
   being removed. An undo or redo protects every file it writes, wherever it is, even
   when the history was opened by its first root alone.
5. **In one run, every set of tools that writes to one history may write only where the
   first set may.** A run claims the folders of the tools that wrote first; tools built
   apart, with another `write` root, are refused, and the model is told why. Give every
   set the same `write` roots, or build the widest first.
6. **What is removed is what was approved.** If a worktree changed while the user was
   asked, nothing is removed, and the user is asked again. The inside of a folder
   `.gitignore` excludes whole is not watched (rule 7).
7. **The harness sees only its own runs** that keep their history in the same state
   directory. An editor, a terminal, another program, an Agent SDK engine or a history
   kept elsewhere is not held back by any of these rules, and the inside of an ignored
   folder is never looked into. Writing by hand in a folder an agent is writing in can
   overwrite either side; keeping them apart is up to whoever does it.

## Tests

`pnpm test` runs the unit suite against deterministic fakes; it never contacts a
real provider. Provider-boundary correctness (SDK auth, request shape, model
availability) is not covered by an automated suite here — it surfaces through
actual usage and monitoring, not by scheduling calls to a live SDK on a timer.

## Local development smoke test

`cli/` is a separate, unpublished workspace project — a development-only harness
runner (own `package.json`, not part of the `@mikode13/harness` package) that
exists solely to exercise the library manually while working in this repository:

```sh
pnpm run dev
```

The agents work on the repository root, which is the directory the script runs in.
`pnpm run dev --llm` runs all three roles on the model APIs instead, through
`createLLMOrchestrator`, and needs the API keys in the environment (see
[Authentication](#authentication)).

Type your prompt at `>`. Press Ctrl+C twice while idle at the prompt to exit; pressing
it while an agent is running cancels only that turn and returns to the prompt. Ctrl+C also ends a
`tee` that reads the output, and the CLI closes with it: use `tee -i` to cancel only the turn. A failure that no
later turn can recover from ends the CLI with exit code `1`.

A line that starts with `/` is a command for the CLI, not a prompt. Four commands
move through the [history of what the agents wrote](#going-back-through-what-an-agent-wrote),
without the model:

- `/history` shows the tree of runs and marks where the workspace is.
  `/history --files` adds the files each run changed.
- `/undo` goes back to the run before the current one.
- `/redo` goes forward again.
- `/goto <run | start>` goes to a run, named by its id or its last six characters, or
  to `start`, before any run.

Each move says what it will do and changes nothing until you answer `y`. When the runs it
undoes made commits, it lists them first and, once you agree, asks whether to keep, revert or
reset them; keep is the default. It then asks why, and records the reason, if you give one,
with the move. After the move it prints what git did with each branch's commits, or why it
could not, and names the files it left as they were because they changed since. A run that
fails after committing prints those commits too, as a run that ends does. With `--llm` the executor
writes to the current directory through the harness's tools, so its runs are in that
history. The Agent SDK path changes files through its own tools, which the history does not
record.

The CLI asks in the terminal before a destructive tool call runs: yes, always for
that tool until the CLI exits, or no with an optional reason for the model. With
piped input, or with the output redirected, as in `| tee session.log`, nobody can answer, so such a
call is denied: a line written for a later question never approves one. Piped lines answer the prompt and the history commands in
order. With `--llm`, the executor asks before a destructive change, such as one that would
make `.gitignore` hide less. With `--llm`, any role can also ask you a question: the CLI
numbers its options, and you answer with a number, several separated by commas where it
allows more than one, or in your own words. With piped input or the output redirected nobody
answers, and the model is told to decide and say what it assumed.

With `--llm`, the agents can also [run commands](#running-the-projects-commands) you configure
for the repository, in `~/.config/mikode-harness/config.json` (or under `$XDG_CONFIG_HOME`). The
file maps each repository's real path to its `commands` and, optionally, its `maxSteps`, its
`compactAt`, or `false` to turn compaction off, its `compaction` (`provider`, `recent` or `jev`,
as `createLLMOrchestrator` takes them) and [`formatter`](#formatting-what-the-agent-writes). It
lives outside every repository, so neither a cloned repository nor the agent decides what runs,
or for how long:

```json
{
	"/Users/me/code/app": {
		"commands": {
			"test": { "description": "Runs the tests", "executable": "pnpm", "args": ["test"] }
		},
		"maxSteps": { "executor": 120 }
	}
}
```

The CLI shows each command as the line it will run before asking, and "always" allows
that command again, not every command. Tool calls finish as one dimmed line with an
icon, role, tool name, summary and duration; a failed configured command includes
`exit N` beside its duration, while a command event also includes its exit code.
A denied call is marked `denied`. A call that sent agents to work in the background is marked
`↗ … | sent`, and each of its agents gets a line of its own when it ends, `✓` when it answered,
`✗` when it failed and `⊘` when it was stopped, with how long it worked; while no call runs,
the spinner names an agent still at work. Messages remain normal text under a bold role
heading. Reasoning is dim italic and complete by default; pass
`--thinking-headings` to show only Markdown bold headings as `∴ …`. A tool start
updates the spinner rather than printing a second line, and cancelling a turn clears
its pending spinner state. Pass `--steps <file>` to append one JSON line per call to the
model to that file: the call's tokens and what its context held, by origin, for measuring
what a run spends. A subagent's call is written as the `subagent` events that carry it, which
name the role and the agents that led to it. Each subagent's calls and messages are shown as a
thread, in a color of its own, such as `planner › explorer 2`, and questions and approvals of
agents working at once take turns. Pass `--debug <folder>` to keep,
in a folder for the session under it, every progress event in `events.jsonl` and, with
`--llm`, the transcript of every run of every agent, one numbered file each, such as
`003-executor-failed.json`. A failed tool call's event says what the model was told, in
`error`. They hold what the model read and what the commands printed, so only your user can
read them.

`cli/cli.ts` currently enables `autoApprove` for its Agent SDK agents, not for `--llm`.
This maps to each provider's permission-bypass mode and grants those processes
unrestricted command access. Their changes are not in the history, so `/undo` cannot take
them back; the CLI says so in one line when it starts without `--llm`. Keep it disabled when
the host may receive untrusted prompts, or provide an approval workflow from the entry point.

Everything the CLI prints reaches the terminal without the control sequences a model may
have written, which could move the cursor, rewrite earlier lines or hide text: escape
sequences, carriage returns and other control characters are removed. Only the colors and
weights the CLI gives its own progress lines are kept. The call an
approval question shows is the exception: there, each of those characters, and any other that is
invisible or drawn over another, is written as its code, such as `\u202e`, so none of it is hidden.

Real consumers (a future REST/WebSocket server, a chatbot UI) build agents
through `createAgent` and `createOrchestrator` and bring their own I/O, and
optionally their own `ILogger` adapter. `ConversationLoop`/`IPromptEmitter` are not
part of the published package — they encode one specific interactive,
turn-by-turn consumption pattern (see `cli/`), not the harness seam itself; a
consumer that wants that same loop can use `cli/`'s implementation as a
reference rather than depend on it as a library.

## Releases

Versions follow Semantic Versioning and are published to npm automatically from
`main`. npm, the `v<version>` Git tags, and GitHub Releases are the release
history; the `version` in this repository stays at `0.0.0-development`. New
`ProgressEvent` types, models, and reasoning efforts ship in minor releases;
removing any of them is a major release.

## License

This project is source-available under the MIT License with the
[Commons Clause License Condition v1.0](https://commonsclause.com/). See
[LICENSE](./LICENSE) for the complete text. It is not OSI open source: the Commons
Clause restricts selling the software or a service whose value derives substantially
from it.
