# @mikode13/harness architecture

This document describes the current architecture of `@mikode13/harness`. Why a decision was
taken belongs in [`decisions.md`](decisions.md); cross-project policy belongs in
[`Mikode13/engineering`](https://github.com/Mikode13/engineering). Anything not implemented
yet is named as such below.

## Purpose and scope

The package is a provider-agnostic seam for driving coding agents. It owns one contract,
`Agent`, two provider adapters behind it, a model-backed agent that owns its conversation, a
retry policy, a planner → executor → reviewer workflow, the repository tools a model-backed
agent reads, changes and checks a repository with, together with the access policy they share
and the history that undoes their writes, and the classification that keeps every failure
crossing the seam legible to its consumers. It does not own terminal or network I/O, prompt
composition for a consumer's own use case, memory, or scheduling.

This document covers the published package under `src/`. The `cli/` workspace project in the
same repository is a development-only consumer and is not part of the published artifact, and so
is `evals/`, which measures the harness on tasks; see
[`evals/README.md`](../evals/README.md).

## Architectural shape

`src/` uses one folder per bounded module, each split into `domain` and `infrastructure`:

```text
src/agent/          the seam: Agent, RunOptions, ProgressEvent, the approval contract
src/diff/           line diffs in the unified format, self-contained
src/engines/*/      one provider adapter each, infrastructure only
src/engines/domain/ LLMAgent, the agent that owns its conversation and calls an LLMClient
src/llm/            the stateless model boundary: LLMClient, Message, Conversation, ToolDefinition
src/tools/          what an agent can run: Tool, defineTool, the repository tools, and the file tools that change files
src/factory/        createAgent, createOrchestrator and their model-API pair, the only public way to build agents
src/orchestration/  planner -> executor -> reviewer, in phases on a workflow or in rounds, then the commit
src/workflow/       stages of the consumer's agents, each answer validated before its transition
src/routing/        the router: which of the consumer's agents and workflows runs a request
src/recovery/       what a writing run changed, recorded outside the repository so it can be undone
src/retry/          the retry decorator
src/shared/         ports, helpers and the failure contract used across modules
```

The split is deliberately shallow. `domain` holds what does not know a provider exists — the
`Agent` contract, the error types, the classification helpers, the orchestrator and the retry
decorator. `infrastructure` holds what binds to something concrete: a provider SDK, a Zod
schema, `process.stderr`. A module has only the halves it needs, which is why each provider
engine is infrastructure only and `src/retry/` is domain only. `LLMAgent` sits in
`src/engines/domain/` because it knows no provider: it drives whatever `LLMClient` it is given.

## Responsibilities and boundaries

### `src/agent/`

`Agent`, `RunOptions`, `AgentResponse`, `ProgressEvent`, `Inbox`, the messages a consumer
sends to a run while it works, read internally through `readerOf`, `OneRunAtATime` and its
`RunInProgressError`, which let an agent instance take one run at a time,
`RecoverableCommittedRunError` and `UnrecoverableCommittedRunError`, a failure of the kind it
had, with what a run that committed after each phase had committed, `newSession` and
`sessionOf`, which give each agent a `Session` of its own, with an id such as
`smart-hawk-4821`, and read the one a run belongs to (the outer run's, then
`RunOptions.session`), the approval contract (`ToolRisk`, `Approver`, and
`rememberApprovals`, which remembers what an approver allowed); `RunContext`, what one
top-level run shares with every agent and tool inside it, carried in `RunOptions` under a
private symbol, and `Delegation`, the call that started an agent another agent's tool runs,
carried the same way (both internal); `TaskComplexity` and `EffortByComplexity`, how hard a run's
task is and the effort an agent has for it, and `ConversationEffort` (internal), which gives each
run of a conversation its effort and never lowers it; `ConversationSnapshot`, the versioned JSON of one model-API
agent's conversation, `ConversationAgent`, an `Agent` that takes one between runs,
`SessionSnapshot`, the versioned JSON of `createLLMOrchestrator`'s roles' conversations at the end
of a run, `SessionAgent`, an `Agent` that takes one, and `InvalidSnapshotError` and its
`UnsupportedSnapshotVersionError`, why one cannot be restored. The approval types live here, not in `src/tools`,
because `RunOptions` carries the approver and this module depends on nothing but
`src/shared`. The run's record lives here too: `RunEntry`, `RunRecordCallback` and
`runRecordVersion`, what `RunOptions.onRecord` receives, and `RecordingAgent` (internal), the
decorator every factory puts outermost that keeps it, with `roleAsking` and `delegatedAsking`,
which tell it who asked (see "A recorded run" below).

### `src/diff/`

`unifiedDiff`, the hunks that turn one text into another, found with Myers' algorithm. It
imports nothing, so it can move to a package of its own.

### `src/engines/`

One adapter per provider: SDK calls, session or thread continuity, and SDK events mapped to
`ProgressEvent`; `LLMAgent`, which drives an `LLMClient` and runs the tools it is given,
preparing each call before it is approved and running only what was prepared; given the
workspace's history, it first follows the moves the user made through it, taking the
conversation back with the workspace and telling the model what was undone, with a summary
from a cheap model when it has one; `Compactor`, how an `LLMAgent` keeps its context within
the model, the provider's, the recent compactor of `recentCompaction.ts`, or the same
compactor with Jev's triage of `triagedCompaction.ts` (internal); `agentSnapshot.ts`, the
`ConversationSnapshot` an `LLMAgent` gives, the `RestoredConversation` it goes on from, and
`EnclosingRuns`, the runs its turns were recorded in that have not ended (internal).

### `src/llm/`

`LLMClient`, the stateless model port; `Message` and its parts, including opaque
`providerData`; `Conversation`, a tree of turns whose context is the path to one of them,
each turn tied to the history run it belongs to, which gives its `ConversationState` as plain
data and goes on from one (`fromState`), once `checkConversationState` found it whole; the `ToolDefinition` a client describes to
the model, and the internal mark (`asNative`, `nativeOf`) that declares one as a provider's
native tool, `applyPatch` or `textEditor`, which a client declares its provider's way when
it `supportsNative` it: `OpenAILLMClient` maps OpenAI's `apply_patch` calls and outputs to
tool calls and results, and `ClaudeLLMClient` declares Claude's text editor;
`ContextSummaryPart`, the harness's own summary of the context before it, and
`compactedContext`, the context from the latest one on; `ContextTriage`, the port that
scores which tool results an agent still needs word for word, and `JevContextTriage`,
TypeSafe's Jev behind it (internal); `MaxContextError`; `OpenAILLMClient`;
`ClaudeLLMClient`.

### `src/tools/`

What an agent can run.

Tools and their lifecycle:

- `Tool`, a `ToolDefinition` plus the `execute` the agent runs.
- `defineTool`, which builds one from a Zod schema and rejects a schema strict mode would
  refuse (an optional field, a numeric or length bound, an object open to any key).
- `PreparingTool` and `prepareCall`, which bring a harness-built tool and a consumer's
  `Tool` into one lifecycle.
- A harness tool's `prepare` receives a `ToolCallContext`: the run's context, shared by
  every role, the reads of the conversation that made the call, the call's id, the run's
  narration and usage, which never throw, for a call that works on the model itself, the
  run's `approve` and `ask`, how many delegations deep the calling agent runs, the folders
  it may write in when an agent that delegated to it set a limit (`writeCeiling`), and the
  calling agent's own `write` roots (`agentWriteRoots`), which `writeCeiling.ts` narrows
  into the limit of an agent the call starts, and who its changes are recorded as made by
  (`author`). `PhasedOrchestrator` sets each role's in its run options under a private
  symbol, `withAuthor` in `runContext.ts`, `LLMAgent` hands it to each call, an agent a call
  starts writes as `role › name`, and the harness's own required checks and commit capture
  write as `harness`.

Reading:

- `Workspace`, the read-only port to the folder an agent works on, and
  `createWorkspaceTools`, the `listFiles`, `searchText`, `readFile` and `readFiles` tools
  over it, `readFiles` reading up to 10 files or ranges and reporting one it cannot read in
  its place.
- `createWorkspace`, which picks `RipgrepWorkspace` or falls back to `GitWorkspace`, both
  enforcing the boundary through `BoundedWorkspace`.
- `PolicyWorkspace`, the read `Workspace` of the file tools: it lists and searches through a
  `BoundedWorkspace` built with `hidden` (`chooseWorkspace`), which leaves out what the
  access policy `hidesFromReading` by name before it counts or stores a match, so a secret
  `.gitignore` lets through stays closed, and it reads only what the whole policy allows.

Access and writing:

- `AccessPolicy`, the one decision on whether a tool may read or write a path, implemented
  by `RootsAccessPolicy` over declared `read` and `write` roots, git's protected files, the
  default secrets list and `.gitignore` (internal; the file tools and `runCommand` decide
  through it).
- `FileEditor`, which prepares a create, replace or delete and applies it under that policy
  and the run's recovery journal, and `WriteSession`, everything one top-level run writes,
  which makes each change and each command alone (`exclusive`), so agents of one run working
  at once never write together.
- `WorkspaceWrites`, which gives each run one `WriteSession` per history on disk
  (`RecoveryStore.workspaceId`, from the real paths of the root and the state directory),
  shared by every set of file tools over that history, each under its own policy, and
  refuses a set that may write outside the folders of the set that started it, which are all
  the run claims.
- `ReadRegistry`, what one conversation has seen of each file, and `prepareTrackedEdit`,
  which makes an edit only from that version (`READ_REQUIRED`, `STALE_FILE`) and returns the
  lines around it, and those the formatter rewrote, with `createTrackedReadFile` and
  `createTrackedReadFiles`, the `readFile` and `readFiles` that record it.
- The native edit formats on that core (`editFormats.ts`): `createApplyPatchTool` for
  OpenAI's V4A patches, applied by our own `applyUpdate` in `v4aPatch.ts`, and
  `createTextEditorTool` and `createDeleteFileTool` for Claude.
- `FileFormatter`, which runs the consumer's `Formatter` on each file an edit creates or
  changes, capturing only that file the same way, and which `WorkspaceWrites` holds for
  `prepareTrackedEdit`.

The planner, the reviewer and delegation:

- `createShowChangesTool`, the current run's changes for the planner and the reviewer, as
  far as each may read them.
- `createExploreTool`, the `explore` of the planner and the reviewer, which sends one new
  read-only explorer per question, all at once, each answering with its report.
- `agentAsTool`, which offers a consumer's agent to another agent as a tool, the public
  `DelegationTool`: a new agent per call, given the task the calling model wrote, in the
  caller's run, one delegation deeper (`maxDepth`, 2 by default), with the run's `approve`
  and `ask`, its usage counted in the run's, and a failure of those callbacks inside it
  ending the run (`RunEndingToolError`).
- Both are `DelegatingTool`s, built with `defineDelegatingTool`, whose `delegate` checks a
  call and returns a `PreparedDelegation`: once approved, its `start` sends the agents, each
  a `Delegated` whose `answer` the calling agent watches in the background, and both start
  their agents through `subagentOptions`.

Commands:

- The configured commands: `Commands`, each a `CommandDefinition` with typed
  `CommandParameter`s (`paths`, `choice`, `text`), checked by `validateCommands` and turned
  into arguments by `buildArguments`.
- `runCommandProcess`, which runs one in a process group of its own and stops the whole
  group, confirming it gone.
- `CommandCheckpoint`, which captures the covered files before a command and records what
  changed after it, as changes `observedBy` that command.
- Around each command, `runCommand` also reads the branch checked out in its folder
  (`readTip`) and records the commits new on it after (`commitsBetween`), counted only when
  the branch stayed the same and moved forward, and tells the model when git could not tell,
  logging it once what the command changed is recorded, where a logger that fails ends the
  run.
- `createCommandTool`, the `runCommand` tool over them.

Worktrees:

- `worktrees.ts`, which lists a repository's worktrees and, as the public `createWorktree`,
  adds one on a new branch, beside the main folder unless told where.
- `createRemoveWorktreeTool`, the `removeWorktree` a consumer asks for with
  `removeWorktree: true`, which removes a worktree of the first root's repository but never
  its branch, is `destructive`, names what is lost in the request's `worktree`
  (`WorktreeRemoval`), refuses the main folder, a worktree holding or inside one of the
  agent's roots, and a locked one, and, once approved, claims the worktree's folder
  (`FolderClaims`) and checks again that nothing it rests on changed before it removes it.

Wiring:

- `fileTools.ts`, which opens a workspace (`WorkspaceOptions`) and gives each provider its
  file tools, the public `FileTool`, plus `runCommand` with commands (all internal but
  `FileTool`, `WorkspaceOptions`, the command types and `Formatter`).

It depends on `src/recovery/` for the journal, on `src/diff/` for the lines an edit returns,
on `src/llm/` for the definition and on `src/agent/` for `ToolRisk`, and for the `Agent` an
explorer is. `src/llm/` does not know it exists.

### `src/factory/`

Provider selection, default model and reasoning effort per role, and composition with the
retry decorator and, outermost, the agent that keeps a run's record. `SnapshotAgent` (internal) is
the retried agent, whose `snapshot()` is its `LLMAgent`'s, refused while a run works on it;
`createLLMAgent` returns it inside `RecordingConversationAgent` (internal), the `RecordingAgent`
that still offers that `snapshot()`. `readConversationSnapshot` checks a snapshot with Zod, its
version first, and gives the `RestoredConversation` an `LLMAgent` goes on from. `SessionSnapshotAgent` (internal)
is the `PhasedOrchestrator`, whose `snapshot()` holds its session and each role's
`ConversationAgent.snapshot()`, refused while one of its runs works; `createLLMOrchestrator`
returns it inside `RecordingSessionAgent` (internal), which still offers that `snapshot()`.
`readSessionSnapshot` checks a session snapshot, then each role's with `readConversationSnapshot`.

### `src/orchestration/`

Each role's default instructions and the data each round sends, `InstructedAgent`, the attempt
loop, per-run usage totals, and the validated reviewer decision. The `Committer` port commits
what an approved run changed; `GitCommitter`, its infrastructure, takes the run's changes from
the recovery store and commits them with git, inside the run's `WriteSession`. The `Verifier`
port tells where each of a run's required checks stands, `passed`, `failed`, `stale`, `missing`
or `unknown`, from real command results, with the pure `assessCheck` deciding one from the run's
command runs and what its changed files hold now. `CommandVerifier`, its infrastructure, reads
the runs the `WriteSession` recorded, from the model or the harness, and runs a missing, stale
or unknown check itself through the same `runCommand` tool, and again, in up to 3 passes, one
its own later check made stale, so the harness's run is captured, recorded and attributed as the
model's. `PhasedOrchestrator` takes one as its barrier before each review, after the review
before a commit or the end of the run, and as an unfinished run ends; `createLLMOrchestrator`
builds one when `requiredChecks` names any, over a `runCommand` of its own. The result types the
barrier returns, `Verification` and `CheckResult`, live in `src/agent/domain/phaseResult.ts`
with `PhaseResult`, since `AgentResponse` carries them. `PhasedOrchestrator` is the phased flow
of `createLLMOrchestrator`, built as a workflow of its own stages: the planner's, the executor's
and the reviewer's, each answering JSON its `Validator` checks (`planValidator`,
`phaseReportValidator`, `phaseReviewValidator`, in infrastructure), and code stages that ask the
user to approve the plan, begin a phase, run the barrier and read the phase's diff, and commit.
The `ChangeLog` port gives that diff; `RecordedChangeLog`, its infrastructure, reads it from the
run's record in the recovery store, from a mark on: the run's start for the first phase, or,
inside another agent's run, where the record stood when the plan was approved, and, for a later
one, when the previous phase's diff was read, so what a command of the reviewer's or the barrier
after the review changed is in the next phase's diff, under the note of who changed it.
`CommitFlow` freezes, asks unless told not to, has the committer write each message and commits.
`OrchestratorAgent`, the round-based flow, remains for `createOrchestrator` on the Agent SDKs,
whose changes the history does not record, so it neither commits nor verifies.

### `src/workflow/`

`WorkflowTransition`, whose `go` is typed against the workflow's map of stage inputs;
`WorkflowStage` and `defineWorkflowStages`, which binds stages to that map, and its `code`,
which binds a `WorkflowCodeStage` that runs code with the run's options instead of an agent;
`WorkflowResult`; `workflowAsAgent`, which runs a workflow as an `Agent`, its input built from
the request and its result rendered as the answer, so a router can route to it; and
`WorkflowRunner` (internal), which runs one stage at a time with an
agent each stage creates once per run, asks again when an answer is not JSON or its
`Validator` rejects it, runs a code stage once, and passes only the transition's `input` to
the next stage.

### `src/routing/`

`Route`, an agent or workflow the router may run with its name and description; `RouteDecider`,
the port that judges a request against the routes, returning `RouteJudgement`, a probability for
each route and for `none`, and, with earlier exchanges, for each one the request continues, and,
when the decider estimates it, for each complexity;
`RouterAgent` (internal), which runs the route the judgement makes likeliest, or none, and keeps
the requests it routed with their answers; `RoutingSnapshot`, that conversation as plain JSON,
which a `RoutingAgent`, what `createRouter` returns, gives between runs; and `decide`, the policy it applies, which the evals
run without running a route. `JevRouteDecider` (internal), in `infrastructure`, asks Jev every
question in one call, how hard the request is included unless `estimateComplexity` is `false`, through `classifyProviderFailure`. `createRouter` in `src/factory/` puts a
`RecordingAgent` outermost and defaults the decider to Jev. `createDefaultRouter`, beside it, builds the routes
every conversation starts from, `chat` and `coding`, on the model APIs or on the Agent SDKs, from
the consumer's execution settings, and hands them with the consumer's to the same `RouterAgent`.
Its `configure` rebuilds the default routes whose settings change, carrying a model-API route's
conversation over by its snapshot, and swaps them in through `RouterAgent.replaceRoutes`, which
keeps the router's exchanges and takes the router's one-run lock while it builds. It moves the
routes only to an access the consumer listed in `accesses`, fixed with the router.

### `src/recovery/`

The recovery store: `RecoveryStore`, the `RunJournal` of one writing run, and
`FileRecoveryStore`, which keeps them in a private directory per workspace under the
platform's state directory, outside the repository. A run records the `Session` it belongs
to. A change is recorded as prepared, with the content it replaces, before it is made. One
run writes to a workspace at a time. Runs form a tree: each records the run the workspace
was at when it started, and the store records the run it is at now. A run whose process died
is listed as `interrupted`, and the next run settles the changes it left prepared.

The journal also records an observation around something that changes files outside it, such as
a command: it names a stored manifest of the files before, and the changes found after are
recorded as its own entries, each `observedBy` it; each entry also names its `authors`, the tool
call's author when it had one, and the observation keeps it for the entries it settles later,
and retention keeps every author of the changes it chains; an observation a dead run left open
is settled from its manifest. A run that finishes with an observation open, such as a command
whose files could not be compared after it ran, keeps its status, is marked `unsettled` and is
settled from the manifest at once, or by the next run or move if that fails; until then, cleanup
keeps the manifest and the contents it names. A path the history cannot copy before or after a
change, such as a file over 64 MB, is recorded as `unrecorded`, and a move over its run leaves
it as it is and reports it as a conflict.

`goTo`, `undo` and `redo` move the workspace through that tree, one run at a time, writing
each file only if it holds the state the history expects; a file that does not is left as it
is and the move is reported as partial. Each move is recorded as a `Revision`, with the
reason the host gave, and a move the process did not finish is finished by the next move or
run.

The journal also records the commits a command made (`RecordedCommits`): a run that made one
stays in the history even if it changed no file, and `History.list` gives them in its
`HistoryRun.commits`, per branch of each repository, so a host can show them before a move. A
move takes care of those commits before it moves the files, per branch, in `gitCommits.ts`, on
the branch and the index only, never the files: undoing keeps them, reverts them or resets the
branch to before them, as `MoveOptions.commits` says, and redoing puts back what an earlier move
took back, forward to the same commits after a reset when the branch has not moved,
cherry-picked otherwise; where each commit is now is read from the moves recorded so far
(`commitStates`). When git cannot follow, the branch is left as it was. The move reports it in
its `git`, one `BranchMove` per branch and action, and records in the move in progress how far
git got, branch by branch, and the move of a branch before git makes it. A move whose process
stopped goes on from there: a finished branch is not moved again, the one git was moving is
reported as moved when it is where git was taking it, and left otherwise, and those after it are
moved as usual. An agent following the workspace is told what git did (`commitsNote`).

Moves and runs share the workspace lock. While it holds that lock, a run or a move also
claims the folders it may write, its first root and the other `write` roots it was opened
with, in `FolderClaims`, the state directory's `claims/` shared by every history; a move
also claims each file its steps write outside those folders, and each repository its runs
made commits in, read from the journal, since a history opened by its first root alone does
not know a run's other roots; a worktree's removal claims the worktree, and whichever finds
the other's live claim on an overlapping folder gives way. A claim that cannot be read,
other than one gone meanwhile, refuses the claim being made.

A run that changed nothing, because it prepared no change or abandoned every one, is
discarded when it finishes, and the workspace goes back to its parent. That is read from its
journal: a dead run that changed nothing is hidden at once, and the next run or move removes
it. Retention keeps 25 runs per workspace, the new one included: before a run starts,
abandoned branches are removed whole, then the oldest run on the current line is chained
into the next, so the start of the history always stays reachable; contents no kept run
refers to are freed.

`showChanges` renders a run's recorded effects as a git-style diff per file. `History` is
the public view of all this, built by `createHistory` over its own `FileRecoveryStore` and
implemented by `StoreHistory`: it lists the runs with the files each changed and who changed
each, as far as the entries name it, shows a run's
diff, and moves the workspace, with paths relative to the root; the store, the journal and
`Revision` stay internal. It depends on Node, on git through `runProcess` in `src/shared/`,
and on `src/diff/`.

### `src/retry/`

The decision to call an inner agent again, and the prompt that carries the previous failure
into the next call.

### `src/shared/`

`ILogger` and its stderr implementation, `runProcess`, which runs a program with its arguments
as an array and never through a shell, on POSIX as the leader of a process group of its own that
each of its stops signals whole, in a session of its own and so with no controlling terminal,
keeping only the first megabyte of its error output,
`inheritedEnvironment`, the few variables a program of
the repository's gets, and `gitEnvironment`, those and what git needs to find its configuration,
sign and name the author, never a secret, since git runs the repository's hooks, filters and
drivers, nor the `GIT_` variables that would point it at another repository, `isAbortError`,
`isOneOf`, `Tokens`, `Session`, which the agents answer with and the history records,
`Validator`, the error types and the functions that classify a failure. The failure contract
lives here because the model clients use it as much as the agents do.

The factory also owns the provider-indexed model and reasoning-effort catalogs and their
path-specific narrowers: `agentModels` and `agentReasoningEfforts` for the Agent SDKs, and
`llmModels` and `llmReasoningEfforts` for the model APIs. The catalogs are derived from the
provider adapters and preserve their literal tuples.

Two boundaries carry most of the design:

**Everything is an `Agent`.** `ClaudeAgent`, `CodexAgent`, `LLMAgent`, `RetryingAgent`,
`RecordingAgent`, `OrchestratorAgent` and `PhasedOrchestrator` all implement `run(prompt, options)`, where
`options` holds the run's `signal`, its optional `onProgress`, its optional `approve`, asked
before a model-backed agent runs a `destructive` tool call, and its optional `ask`, which
answers what a model-backed agent asks its user. A decorator and a whole multi-agent workflow
are therefore substitutable for a bare engine anywhere, and a consumer's loop cannot tell which
it is driving. A decorator such as `InstructedAgent` passes `options` on whole, never rebuilt,
so a field added to it reaches every agent without each decorator learning about it. Three copy
it instead, all with object spread, so a field must be an own enumerable one to survive them:
`RetryingAgent`, for a run with `ask`, replaces only `ask` with one that remembers the answers
across attempts, and each orchestrator, `OrchestratorAgent` and `PhasedOrchestrator`, makes one
shallow copy per role with object spread, carrying the own enumerable string- and symbol-keyed
fields, including the internal `RunContext`, and replaces only `onProgress` with a wrapper that
makes the role attribution authoritative; `PhasedOrchestrator` also wraps `ask` and `approve`,
which still reach the same callbacks, so the record knows the role that asked; and
`RecordingAgent`, the outermost layer of every factory's agent, for a run with `onRecord`, replaces `onProgress`, `ask` and `approve` with ones that record
before they hand on, and drops `onRecord`, so no agent inside keeps a second record. The same
context therefore reaches every agent the run reaches, and no consumer can see or set it.

**Nothing escapes an `Agent` unclassified.** Every consumer branches on `RecoverableError`
versus `UnrecoverableError`, so an unclassified error bypasses that decision entirely: it is
retried when it should be fatal, or it ends a run a retry would have recovered. The
classifiers in `src/shared/domain/providerFailure.ts` are the only way a failure crosses the
seam:

| Helper                     | Applies to                             | Produces                                |
| -------------------------- | -------------------------------------- | --------------------------------------- |
| `classifyProviderFailure`  | One call into a provider SDK           | `RecoverableError` by default           |
| `classifiedProviderStream` | The async iteration of an SDK stream   | `RecoverableError` by default           |
| `classifyHostFailure`      | A logger or consumer callback          | `UnrecoverableError`                    |
| `classifyLocalFailure`     | The engine's own event mapping         | `UnrecoverableError`                    |
| `treatErrors`              | Wrapping host code in one of the above | Whatever the chosen classifier produces |

A provider failure defaults to recoverable because unclassified failures at that boundary are
transport-shaped, and `RetryingAgent` converts a persistent one into an `UnrecoverableError`
on exhaustion. A host failure cannot be replayed safely, because the provider turn it
interrupted may already have written files or run commands.

One host callback is absorbed instead: `onTranscript`, which receives what the model saw once a
run of `LLMAgent` ended. It runs after the run's outcome is decided, and a failure in it is
logged through `ILogger.warn`, since a debugging aid must not change the run it observes. A
`Transcript`'s `outcome`, `agent` and `delegation`, the call that started a delegated agent, are
contract; its `content` is plain JSON with no stable shape.

The provider and host boundaries stay narrow on purpose. Item mapping, logging and the
consumer callback sit outside `classifyProviderFailure` and outside the `for await` of
`classifiedProviderStream`; a host failure caught inside either would be reported as a
retryable provider failure.

Cancellation is the single deliberate exception. An `AbortError`, or the `TimeoutError` of
`AbortSignal.timeout`, propagates unchanged through every layer, because a deliberate stop is
not a failure and every consumer checks for it before either error type.

## Dependencies and contracts

Dependencies point inward. `src/engines/` and `src/factory/` depend on `src/agent/`;
`src/agent/` depends on nothing but `src/shared/`. `src/llm/` depends only on `src/shared/`, for
the failure contract and `Tokens`; only its `infrastructure` imports an SDK. `LLMAgent` depends
on `src/llm/`, and `src/llm/` knows nothing about agents. `ClaudeAgent` imports `claudeModelIds`
from `src/llm/infrastructure/`, the one table of the model each Claude alias names, so both
Claude paths run the same model for the same name, and `unrecoverableClaudeStatuses`, the HTTP
statuses a retry cannot fix, so both classify the same rejection the same way. `LLMAgent` also reads the workspace's history
through the `src/recovery/` domain; the conversation itself knows only an opaque run id.
`PhasedOrchestrator` knows only the `Committer` port; `GitCommitter`, in
`src/orchestration/infrastructure/`, depends on the `src/recovery/` store and git, and on the
write session and command checkpoint of `src/tools/infrastructure/`, and only `src/factory/`
builds it. `src/workflow/` depends only on `src/agent/` and `src/shared/`: a stage creates an
`Agent`, whatever builds it. `src/orchestration/` depends on `src/workflow/`'s domain, whose
`WorkflowRunner` runs `PhasedOrchestrator`'s stages. `src/routing/` depends only on `src/agent/`
and `src/shared/`: a route is an `Agent`, whatever builds it, and only its infrastructure,
`JevRouteDecider`, imports `@typesafe-ai/sdk`. No module imports `src/factory/`, which is
why it is the only place that knows every provider.

`src/index.ts` is the public API: `createAgent`, `createOrchestrator`, `createLLMAgent`,
`createLLMOrchestrator`, `workflowAsAgent` with its `WorkflowAsAgentOptions`, `createRouter` with its `CreateRouterOptions`, `createDefaultRouter` with its
`CreateDefaultRouterOptions`, `ExecutionSettings`, `RoutedConversation` and `RoutedConversationSnapshot`, `defaultRouteNames`, `defaultRouteRoles`,
`DefaultRouteRole` and `DefaultRouteRoles`, `routeAccesses` and `RouteAccess`, `noRouteAnswer`, `RoutingAgent` and `RoutingSnapshot`, the `Route`,
`RouteDecider`, `RouteQuestion`, `RouteJudgement` and `RoutedExchange` types, the `RouteChoice`
type of `AgentResponse.route` and its `RoutedComplexity`, `taskComplexities`, `TaskComplexity` and `EffortByComplexity`, the `Agent`, `RunOptions`, `AgentResponse`, `Callback`,
`ProgressEvent`, `ProgressAgent`, `StepContext`, `Session` and `Tokens` types, the
`CommitReport`, `RepositoryCommit` and `MadeCommit` types of `AgentResponse.commits`, the
`PhaseResult`, `Verification`, `CheckResult` and `CheckStatus` types of `AgentResponse.phases`
and `verification`, the `CommitQuestion`, `RequiredCheck` and `PhaseLimits` types of
`createLLMOrchestrator`'s options, the `Transcript` and `TranscriptCallback` types of
`onTranscript`, the `Asker`, `UserQuestion` and `QuestionOption` types of `RunOptions.ask`,
`Inbox`, what `RunOptions.inbox` takes, `runRecordVersion` and the `RunEntry`,
`RunRecordCallback`, `RecordedOrigin`, `RecordedDelegation` and `RecordedFailure` types of
`RunOptions.onRecord`, `RunInProgressError`, the `UnrecoverableError` a run rejects with while
another works on the same agent, and a snapshot is refused with, the `ConversationAgent`
`createLLMAgent` returns and the `ConversationSnapshot` it takes and restores, the `SessionAgent`
`createLLMOrchestrator` returns and its `SessionSnapshot`, with
`InvalidSnapshotError` and `UnsupportedSnapshotVersionError`, `RecoverableCommittedRunError`,
`UnrecoverableCommittedRunError` and the `CommittedRun` type they carry, what a run of
`createLLMOrchestrator` that fails after a commit had committed, the approval contract
(`rememberApprovals` and the `Approver`, `ApprovalRequest`, `ApprovalDecision`,
`RememberableDecision`, `ToolRisk`, `CommandLine` and `WorktreeRemoval` types), the three
failure types an agent rejects with, `isAbortError`, `isAgentProvider`, `agentProviders`, the
provider-indexed `agentModels` and `agentReasoningEfforts` catalogs with their `isModelOf` and
`isReasoningEffortOf` narrowers, and the model-API `llmModels` and `llmReasoningEfforts`
catalogs with `isLLMModelOf` and `isLLMReasoningEffortOf`. It also exports the option and model
types. For the model-backed agent's tools it also exports the `Tool`, `ToolSummarizer`,
`ToolDefinition`, `JSONSchema`, `Workspace` and `TextMatch` types, `defineTool`,
`createWorkspace` and `createWorkspaceTools`, and, for an agent offered to another as a tool,
`agentAsTool` and the `AgentAsToolOptions` and `DelegationTool` types. For agents that change
files it exports `createFileTools` and the `FileTool`, `WorkspaceOptions`, `WorkspaceRoot`,
`SecretRules`, `CreateLLMOrchestratorOptions`, `RoleSteps`, `RoleTokens`, `RoleAgents`,
`RoleModels`, `RoleModel`, `RoleCacheLifetimes`, `CacheLifetime` and
`CompactionMode` types, and for the commands they run the `Commands`, `CommandDefinition`,
`CommandArgument`, `CommandParameter` and `CommandRole` types, and `Formatter` for the formatter
their edits run. For the history of what those runs wrote it exports `createHistory`, the
`History`, `HistoryRun`, `Move`, `BranchMove`, `MovedCommit`, `MoveOptions` and `RunStatus`
types, `historyStart`, and the `WorkspaceBusyError`, `WorkspaceMovedError`,
`NothingToMoveError`, `UnknownRunError` and `HistoryExpiredError` errors; `AgentResponse.runId`
names the run a writing run recorded, and `AgentResponse.session` and `HistoryRun.session` the
session it belongs to. For runs that write apart it exports `createWorktree`. For workflows it
exports `createWorkflow`, `defineWorkflowStages`, the `Workflow`, `WorkflowStage`,
`WorkflowStageDefinition`, `WorkflowCodeStage`, `WorkflowCodeStageDefinition`,
`WorkflowStageBinder`, `WorkflowStageName`, `WorkflowTransition`, `WorkflowResult`,
`WorkflowStageReport` and `CreateWorkflowOptions` types, and `Validator`. `defineTool` takes a
Zod 4 schema, so Zod's major version is part of the contract, and `zod` is a peer dependency, so
the consumer's schemas and the harness share one copy. `RecordingAgent`, `RetryingAgent`,
`OrchestratorAgent`, `PhasedOrchestrator`, `WorkflowRunner`, `LLMAgent` and both engines are
internal — the factories apply the record, retry and the role defaults so a consumer never
composes them, and a class that is not
exported can change shape without a major release.

Five contracts have rules of their own:

- **`Tokens` is split into the categories providers bill separately.** `inputTokens`,
  `readCacheTokens`, `writtenCacheTokens` and `outputTokens` never overlap. They are counts,
  not a cost: pricing is out of scope, because a run's tokens are not attributed to the
  model that spent them. Providers disagree on whether cached tokens are part of
  their input count, so each engine converts to this meaning: Codex subtracts both cache
  counters from its `input_tokens`, while Claude already reports them apart.
- **Every token a run spends travels with its end.** `run()` always resolves to an
  `AgentResponse`, whose `response` is empty when the run produced no text, or rejects with a
  `RecoverableError` or `UnrecoverableError` whose `tokens` hold what the run spent before
  failing. `RetryingAgent` adds failed attempts to whichever ends the run, and
  `OrchestratorAgent`, and the workflow under `PhasedOrchestrator`, add every earlier role, and
  `PhasedOrchestrator` adds its committer's. `tokens` is missing, not zero, when any response
  in the run came without usage: its call was billed, so a partial sum would look complete.
  A failure tells the two cases apart. The engine sets `usageUnreported` when the provider
  answered without usage before the run failed, which makes every total that includes it
  unknown. A failure that never got an answer, such as a connection lost before the provider
  responded, adds nothing. A Claude stream that breaks off once the provider began to answer
  sets `usageUnreported`, because part of the answer may be billed and its count never
  arrives. A cancellation carries no tokens: the signal's reason must propagate unchanged, an
  `AbortError` or the `TimeoutError` of `AbortSignal.timeout`, both of which `isAbortError`
  recognizes. `duration` is each layer's own wall clock, so a retried run or a whole workflow
  reports what the consumer waited.

- **`ProgressEvent` grows in minor releases.** Consumers are told to render the types they
  know and ignore the rest, so a new type must never carry information a consumer needs to be
  correct. The result of a run travels in `AgentResponse`, and what a consumer needs in order
  with the narration in the run's record; progress is narration. Existing event
  shapes remain valid because `agent` is optional on every event and `summary`, `exitCode`,
  `error` and `file` are optional on `tool` events. Each orchestrator supplies
  `agent: 'planner' | 'executor' | 'reviewer' | 'committer'` for every event received from a role,
  `'committer'` only from `PhasedOrchestrator`, including
  retries and later rounds, and overwrites an inner value rather than trusting it. A
  `tool.summary` is owned by the tool and is only a short description of the model-supplied call;
  `tool.exitCode` narrates the exit code of a configured command that failed, and `tool.error`
  what the model was told about a call that failed. The Claude engine emits a `tool` event for each
  `Read`, `Glob` and `Grep` only when it ends, with no `in_progress` before it, and `tool.file` is
  the path of a completed `Read`. None of them replaces the tool result, diff
  or `AgentResponse`. A workflow emits `workflowStage` before each answer it
  asks for and `workflowTransition` after each transition, and passes its agents' events on
  unchanged. Stages run one at a time, so the events between two workflow events are one stage's;
  a workflow that ran stages at once would need an origin on every event. The stages, their
  transitions and their usage travel in `WorkflowResult`. The subagents a tool call starts,
  the explorers of an `explore` call or the agent of a `DelegationTool`, have each event
  wrapped in a `subagent` event, with the call's id, the subagent's number, its `name`
  (`explorer`, or the delegation tool's) and its task, so the events of agents working at once
  stay apart; a subagent's own subagents arrive wrapped again inside it. They work in the
  background: the call's `tool` event ends with `status: 'sent'` before they start, their
  events keep arriving after it, and a `subagentEnded` event, with the same call id, number and
  `name`, says when each ended and whether it `answered`, `failed` or was `stopped` when the run
  ended. It is narration: the answer reaches only the model that sent the agent.
  Each orchestrator stamps the outer wrapper with the role that made the call. An agent on
  the model APIs emits `compaction` when its context was compacted, with who compacted it, why,
  and, when known, how many tokens of context it compacted. The provider's follows the `step`
  of the call that compacted, whose tokens it includes; the harness's comes once its summary is
  written, before the next call's `step`, and the summary call has no `step` of its own: its
  tokens are only in the run's total. A Claude agent on the Agent SDK emits it too, as the
  provider's, when Claude Code compacts by itself, and that engine has no `step`.
- **A run's record is complete and versioned.** `RunOptions.onRecord` receives `RunEntry`s:
  each progress event wrapped in a `progress` entry, `question` and `answer`, `approvalRequest`
  and `approvalDecision`, numbered together per run so each pair shares an `id`, and one `end`,
  the last, `completed` with the `AgentResponse`, `failed` with a description of the error, or
  `cancelled`, by an abort or a timeout. A consumer needs every entry type, so a new type, or a
  change an older reader would read wrongly, is a new `runRecordVersion` and a major release,
  and every entry carries its `version`; a field no reader needs may be added in a minor one.
  The event of a `progress` entry keeps `ProgressEvent`'s rule. Entries are plain JSON, so a
  consumer stores them as they are. A question or an approval request carries what the asker or
  approver receives, and its `origin`: the role of `createLLMOrchestrator` and the delegations
  that led to the agent that asked.
- **`Tool` narration stays outside the provider definition.** A tool may provide
  `summarize(input)`, but `ToolDefinition` sent to an `LLMClient` contains only `name`,
  `description` and `inputSchema`. `defineTool` validates the model input and passes that
  validated value to `summarize`; `LLMAgent` calls it once, before preparation or effects, and
  reuses the value on the `in_progress`, `completed`, `error`, `denied` or `sent` events. A missing
  summarizer emits no summary. A consumer summarizer that throws is host code and becomes an
  `UnrecoverableError`, before a call can prepare or run; schema rejection remains an error
  result the model can correct.
- **A model or reasoning effort is the engine or client's to accept.** The factory publishes
  provider-indexed catalogs and path-specific narrowers: `agentModels` and
  `agentReasoningEfforts` for the Agent SDKs, and `llmModels` and `llmReasoningEfforts` for the
  model APIs. Each engine or client constructor still rejects what its provider does not support
  with `InvalidAgentConfigError`, while the agent is being built. The catalogs do not encode
  model-specific constraints, so constructor validation remains the final boundary and the
  factory does not otherwise validate the values. An agent's `effortByComplexity` is checked at
  the same moment and against the same list, each effort through the engine or `LLMClient.checkEffort`,
  so no run meets an effort its provider refuses. Of the roles the factories define, only those of
  the model APIs' default mix, `llmDefaultRoles`, have one.
- **A conversation's effort only rises.** `ConversationEffort` holds the highest effort a
  conversation reached, and each engine asks it for the effort of a run from `RunOptions.complexity`.
  `LLMAgent` sends it with every call of the run, its own context summary included, and keeps it once
  the run is recorded, so a run the conversation drops raises nothing; its `ConversationSnapshot`
  holds it as `effort`, for the provider whose cache it is about. `ClaudeAgent` gives it to each
  `query()`, and `CodexAgent` opens its thread again with `resumeThread` when it changes; both keep it
  as the run starts, since the provider's session holds a failed turn too. A run given a complexity
  narrates an `effort` event before its first call. Subagents a tool starts are given no
  complexity: their task is another.

External integrations are `@anthropic-ai/claude-agent-sdk` and `@openai/codex-sdk`, each reached
only from its own engine, `openai` and `@anthropic-ai/sdk`, each reached only from its own
`LLMClient`, `@typesafe-ai/sdk`, reached only from `JevContextTriage`, in the `jev` compaction
mode, which sends it the tool results it judges, and from `JevRouteDecider`, the router's default
decider, which sends it each request with the latest eight the router routed and their answers,
and `zod`, used by
`ReviewerDecisionValidator` behind the `Validator<T>` interface of `src/shared/`, by
`defineTool`, by `readConversationSnapshot`, and by a consumer's own workflow validators. `ILogger` is the one outbound port:
the factories default it to a stderr logger, and nothing in `src/` writes to stdout, which
belongs to the consumer.

A read-only Claude agent given a `root` (`readRoot.ts` in the Claude engine) works in that folder with
no settings file, no memory and no MCP server, and a hook of the SDK refuses each call whose real path is
outside of it.

Conversation continuity is each agent's own responsibility and is not modelled at the `Agent`
seam. `CodexAgent` keeps one SDK `Thread` across turns; `ClaudeAgent` captures a `session_id`
from the first turn and resumes with it. Neither sets a turn limit: a run is bounded by the
caller's `signal`. A Claude result the SDK reports as `success` with `is_error` set is a failure,
never an answer: unrecoverable when its `api_error_status` is one a retry cannot fix, and
recoverable otherwise. Either way the provider keeps the context server-side.
`LLMAgent` is the exception: it keeps its own `Conversation` in process and sends the whole
context on every call, so the model behind it holds no state. Its adapters are
`OpenAILLMClient`, on the OpenAI Responses API with `store: false`, and `ClaudeLLMClient`, on
the Anthropic Messages API. `createLLMAgent` builds one of them and the agent together for a
provider, wrapped in retry like every other agent, with the tools it is given, and refuses a
`workspace` given with none. With a `workspace` it also follows the workspace's history, with a
summary of what was undone from the provider's cheap model, and its system prompt is followed by
the roots. `createFileTools` builds the file tools of a provider over a workspace
(`openWorkspace`, then `fileToolsFor`): one access policy, one recovery store and one record of
writes. `createLLMOrchestrator` runs all three roles on the model APIs over one opened
workspace, each with its role's instructions, or the caller's, then the workspace, as the system
prompt. The planner and reviewer read, with `showChanges` and `explore`, whose explorers are new
agents on their provider's cheaper model with only `listFiles`, `searchText`, `readFile` and
`readFiles`, in the role's run, their usage counted in it. An explorer reports where the answer
is, and the role reads it. A consumer's agent offered with `agentAsTool` runs the same way,
inside the run of the agent that called it: in one `RunContext`, its writes join the caller's
run of the history through the shared `WriteSession`, under its own tools' policy and its own
reads, and never writes more than the agent that called it: `delegateCeiling` narrows the call's
`writeCeiling` to that agent's `write` roots, the delegation carries it, and
`WorkspaceWrites.checkCeiling` refuses, when an edit or a command is prepared, a set of tools
that may write outside it. The planner and the reviewer have no `write` roots, so their agents
only read; each role gets the consumer's agents `agents` names for it beside its own tools.
Explorers and such agents work in the background while the agent that sent them goes on, and the
session makes every change and command of the run one at a time. The executor gets
`fileToolsFor` its provider. Each role gets `runCommand` with the `commands` whose `roles` name
it, the executor by default. `PhasedOrchestrator` runs a whole run as one workflow, whose
`RunContext` makes every phase's writes one run of the history, and names it in its response. It
sends each role only the phase's data; an agent without a system prompt gets its instructions at
the head of every prompt from `InstructedAgent`. The Agent SDK path stays the default:
`createAgent` and `createOrchestrator` use the provider's own login, while the model API path
needs `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` and bills per token. Both paths name a provider by
its company, `'anthropic'` or `'openai'`, and take mostly the same model and effort names, but
support is path-specific: for example, the Agent SDK's OpenAI catalog accepts `ultra` while the
OpenAI model API's catalog does not. Each path has its own catalogs and narrowers.

## Important flows

**A single turn.** `createAgent` returns a `RecordingAgent` around a `RetryingAgent` wrapping
the engine; the first only acts for a run given `onRecord` (see "A recorded run"). The engine
calls its SDK inside `classifyProviderFailure`, then iterates the response stream through
`classifiedProviderStream`, mapping each SDK event to a `ProgressEvent` and handing it to the
consumer's `onProgress`. On a `RecoverableError` the decorator calls the engine again, with the
previous failure appended to the original prompt — an attempt that failed before the provider
registered the turn left no session that remembers it. On exhaustion it throws
`UnrecoverableError`.

**A routed turn.** `createRouter` returns a `RecordingAgent` around a `RouterAgent`. Its run
asks its `RouteDecider` once, with the request, the latest eight requests it routed and their
answers, and the routes' names and descriptions. Each judgement must score exactly those routes
and `none`. Each distribution, including any continuation scores with `fresh`, must contain
probabilities in [0, 1] that sum to one within 0.005 per probability, the most that rounding
each to two decimals moves the total. A malformed judgement raises
`UnrecoverableError` before a route runs.

When two earlier requests are both likely and neither is clearly ahead, the router asks which
through `RunOptions.ask` and records the question like any other. It asks the decider again with
the selected request alone or, for a free-text answer, with the requests it offered. If it
cannot ask or the answer leaves the job ambiguous, it returns `not_applicable` with `which_job`.
If the decider omits `continues` after a free-text answer, the router returns `which_job` with
the original confidence. Selecting an option identifies the earlier request directly.

If no route beats `none`, the router returns `not_applicable` with `no_route` and `noRouteAnswer`
as its response. Among routes that
beat `none` and score within 0.075 of the best, the first in `createRouter` runs. It receives
the run's options, session (the one the options name or the router's own) and `complexity`: the one
the options give or, from the decider's estimate, the hardest within 0.075 of the likeliest, raised
to that of the request it continues. The estimate never decides the route. The router
keeps `onRecord` for its own record and returns the route's response with `route` and the whole run's
`duration`. A request that continues an earlier one reaches the route with that exchange's
request and its answer, cut to 2,000 characters and quoted as context, so a route that keeps no
conversation, such as a workflow, has what the request builds on. The router keeps the request
with the one that started its job, without the answer, not with the whole chain, so continuing
one job neither grows the prompt nor hides the job. A decider's failure ends the run before any route runs; one a consumer's decider
throws unclassified is an `UnrecoverableError`. A route's classified failure ends the run as it
is, and the router keeps the request, answered with the failure's message and cause, so the
next request can continue it; a cancelled run is not kept. No other route runs in its place.

**Saving and restoring a routing context.** `RouterAgent.snapshot()`, refused with
`RunInProgressError` while a run works or its routes are being replaced, gives a `RoutingSnapshot`:
`format` `mikode-harness/routing`, `version` 1, the router's own `Session`, and `exchanges`, the
latest eight requests it routed, each with its answer, its route, its `complexity` when known and,
for a continuation, the request its job started with (`job`). `RecordingRoutingAgent` (internal) still offers it outside the
record. `createRouter` with `restore` calls `readRoutingSnapshot` before it builds anything, and the `RouterAgent` starts with those exchanges and that session. It names no route of the new
router's: an exchange's `route` is history, and `decide` chooses only among the routes given. The
readers of the snapshot formats share `snapshotReading.ts`: the format, then the version, then
the content as JSON gives it back.

`RoutedConversation.snapshot()`, of `createDefaultRouter`, composes them in a
`RoutedConversationSnapshot`: `format` `mikode-harness/routed-conversation`, `version` 1, `routing`,
the `RoutingSnapshot`, and `routes`, chat's `ConversationSnapshot` and coding's `SessionSnapshot`,
each only while that route runs on the model API. It takes the router's first, which refuses while a
run works or `configure` builds. `readRoutedConversationSnapshot` checks every part with the reader of its
format, naming the part that fails, before any route is built; `defaultRoutes` then gives each route's
snapshot to the factory that builds it, as it does for a route `configure` builds anew.

**A workflow turn.** On `createOrchestrator`, `OrchestratorAgent.run` loops up to `maxAttempts`
rounds of planner → executor → reviewer; `createLLMOrchestrator`'s phased turn follows. The
reviewer is asked for JSON and its answer goes through `ReviewerDecisionValidator`, so a
decision is `{ decision: 'approved' }` or `{ decision: 'rejected', feedback }` and never free
text. An unusable reviewer answer retries only the reviewer call, with the parse failure fed
back — a malformed decision is not evidence that the plan or the implementation were wrong. A
rejection starts another round with the feedback carried into the planner prompt. Each role
receives its own shallow copy of the run options, carrying the own enumerable fields such as
`signal`, `approve` and the shared `RunContext`; only `onProgress` is replaced with the role's
authoritative wrapper. The shared signal therefore lets one cancellation stop the whole
workflow, and every wrapper forwards progress to the consumer through one stream.

**A phased turn.** `createLLMOrchestrator`'s `PhasedOrchestrator.run` builds the run's stages
and runs them on a `WorkflowRunner`, with the orchestrator's own session when the options name
none. Each stage returns the role agent the orchestrator holds, so each role goes on with its
conversation across phases and across the orchestrator's runs, and every role's events carry its
name. The planner's plan, at most `limits.phases` phases, goes to the `approve` code stage: with
no `ask` it begins at once; with one, `Approve` begins, `Stop` ends the run stopped, and any
other answer goes back to the planner as a correction; past `limits.corrections` corrections,
such an answer ends the run stopped before any phase, logged as a warning, so an asker that
never approves cannot keep the planner planning; either stop says when, in a run of its own, a
command of the planner's changed files, which stay. `begin` records how far the run got, and the
executor gets the plan with the phase in progress and any feedback, never the request. Its
`done` goes to `verify`: the `Verifier`, when there is one, must find every required check
passed, or the phase goes back to the executor with the checks' results, as a rejection; then
the `ChangeLog` reads the phase's diff since its mark: where the run began for the first phase
of a run of its own, where the plan was approved inside another agent's, and where the previous
diff was read for a later one, or, for a phase that went back to the executor after a review,
where that review read it; and before a review a commit follows, `CommitFlow` freezes what that
commit would hold. The reviewer gets the request, the plan, the phase, the executor's summary,
the checks' results and the diff. It keeps its conversation, so a later review in the same run
is sent the request and the plan again only once the plan changed, and the review that follows a
rejection, the changes since the rejected one. Its approval goes to the `commit` code stage when a
commit follows it, or when it is the last phase and the run has a `Verifier`: the barrier runs
again, since a command of the reviewer's may have changed what the checks saw, and a check that
no longer passes sends the phase back to the executor as a rejection; otherwise `CommitFlow`
commits, when a commit follows. Then the next phase begins, or the run completes. Whether a
commit follows is decided at `approve`, for a run of its own that may commit: after the last
phase or after each, as `commitQuestion` says, asked before each commit unless `autoCommit` is
set; with `plan`, the user's answer to the plan chooses after the last, after each, or none, and
nothing is asked again. A rejection goes back to the executor, and once `limits.rejections` in a
row are reached, to the planner's `replan` stage, as an executor's or a reviewer's `replan`
does; the planner's phases replace the plan from the phase in progress on, and the phase keeps
its mark. A first plan past the limit is asked again, as any invalid answer is; a replan's
answer is not held to it, and a plan it grows past the limit ends the run. A phase that has gone
to the planner `limits.replans` times, or a replan that grows the plan past `limits.phases`,
goes to the `unfinished` code stage, which runs the barrier once more and stops the run with a
response that says what is unfinished and which required checks do not pass for the files as
they are, logged as a warning: what the phases changed stays on disk, and nothing more is
committed. Every result carries `phases`, each approved, unfinished or pending, and the
`verification` of the files as the run left them; the commits of a run that commits each phase
report as one. A failure that ends a run after a commit, which the workflow throws, is rethrown
as `RecoverableCommittedRunError` or `UnrecoverableCommittedRunError`, of its own kind, with the
commits, the phases of the plan as the run last held it and its `runId`, which the orchestrator
keeps as each phase begins, the planner replans and a commit is made. Every prompt ends with the
JSON its answer takes, so a role's own instructions need not describe it.

**Committing an approved run.** `createLLMOrchestrator` gives its orchestrator a `GitCommitter`
over a writable workspace, and a committer agent on the executor's provider's cheaper model,
with no tools, a new one for each message. The stage runs only when the run has `ask` or
`autoCommit` is set. Before each review a commit follows, `freeze` reads the run's changes from
its journal, groups them by repository, and keeps those it may commit: the file holds what the
run left, by the history's hash, and held what the run's start held, by git's own normalization
(`hash-object --path`) and its modes, which follow `core.fileMode`, against the parent of the
run's first commit there, or `HEAD`. Every other path is left out with a reason; a repository
without a branch, or where `notReady` finds an operation in progress or a sparse checkout, is
refused whole. A file a commit of the run already holds, as `HEAD` does, is not frozen again, so
a later phase's commit holds only what changed since. A file the run put back as it found it is
frozen only where a commit of the run holds it otherwise, so a phase that undoes what an earlier
phase committed commits that too. Once the reviewer approves, the orchestrator asks through
`ask`, unless the user or `autoCommit` already said yes, then runs the committer agent once per
repository with the request, the plan, the bounded diff from `HEAD` of what it would commit, and
the branch's recent subjects. `commit` takes the session's write lock (`exclusive`), leaves a
repository where the run's history recorded a change since the freeze, such as a reviewer's
command made, opens a `CommandCheckpoint` named for the committer, and then checks that the tip,
every frozen file and its index entry are as they were, so nothing changed while the checkpoint
captured the files reaches the commit. It adds the new files the index lacks and runs
`git commit --only` with each path `:(literal)`, so hooks run, with their own patterns, and the
rest of the index stays. Every git call runs in a process group of its own, as a command does,
so a filter it starts stops with it. The commits it made go into the journal as the run's, and
the move policies of `src/recovery/` apply to them. A hook's rejection unstages what it added
and is reported, not thrown; a git state the committer cannot read is an `UnrecoverableError`.
The result travels in `AgentResponse.commits`.

**A workflow of the consumer's stages.** The consumer declares a map from each stage's name to
what it receives. `defineWorkflowStages` binds stages to that map, so a `go` to a stage that does
not exist, or with an input that stage does not take, does not compile, and `createWorkflow`
requires every stage under its own name; it checks the same at runtime for JavaScript callers.
`WorkflowRunner.run` creates a stage's agent, with an empty context, the first time the stage runs
in that run, and keeps it for the run: a stage the run comes back to goes on with its conversation,
and the next run, or one running at the same time, creates its own. It builds the stage's prompt
from its input alone, runs the agent with the run's own options, and parses the answer as JSON,
stripping a code fence. The stage's `Validator` turns it into the stage's output, or `undefined`;
an answer that is not JSON or not valid is asked for again with the reason appended, as the
orchestrator does for the reviewer, up to the stage's `maxAttempts`. The valid output and the
stage's input go to `transition`. Only its `input` reaches the next stage, and only `stop` and
`complete` end the run, `stop` with status `'stopped'`; a failure always rejects.
`maxTransitions` ends a loop of stages. `WorkflowResult.stages` records each stage run's input,
output, attempts, usage and transition. Every stage shares one `RunContext`, and the runner checks
the signal before each stage and answer and after each agent call, so a cancellation or timeout
stops the work after it. An agent's classified failure propagates with the usage of every earlier
answer added; an unclassified one, a throwing agent factory, prompt, validator, transition,
progress callback or logger, an invalid transition or an unknown stage is an `UnrecoverableError`.
A code stage, bound with `stage.code`, has no agent: the runner checks the signal, emits its
`workflowStage` event, checks the signal again, and calls its `run` with the stage's input and
the run's options, which carry the shared `RunContext`. Its transition is checked as an agent
stage's, and it reports one attempt, an `undefined` output and no usage. A cancellation while
it runs does not discard its transition, since what it did, such as a commit, stays done: a
`complete` or `stop` ends the run with its result, and a `go` meets the cancellation as the
next stage begins. A cancellation, a `RecoverableError` or an
`UnrecoverableError` it throws propagates as it is; anything else becomes an `UnrecoverableError`.

**A model-backed turn.** `LLMAgent.run` sends the stored context, the new prompt and the
definitions of its tools to its `LLMClient`, inside `classifyProviderFailure`; the client never
receives a tool's `execute`. When the answer calls tools, the agent runs them one at a time, in
order; then it calls the model again with the calls and a `tool` message holding their results.
A call of a `DelegatingTool` answers as soon as it sent its agents, which work in the background
under the run's `BackgroundAgents`: each one's answer waits there, in the order they finish, and
goes to the model at its next step, in a `user` message of its own after the tool results, that
says it comes from the harness. The run ends when an answer calls no tool and no agent is
working, nor has answered unread. An answer that calls no tool while agents work is a wait: the
agent makes no call to the model until the next one answers, then goes on with it. What the
consumer sends to the run's `Inbox` meanwhile is read once the step in progress ends, after that
step's tool results and agents' answers, in a `user` message that says the user sent it while
the agent worked; it also ends a wait, and an answer given before the model read it is a step,
not the end. The last step reads nothing, and a run that ends before it is kept gives back what
it read, for a retried attempt or for `Inbox.close`. A failure inside an agent that ends the
run, such as the run's approver failing there, stops every agent at once, and the run at its
next boundary: after a model call or a tool, or while it waits. However the run ends, it stops
the agents still working and waits for each to stop, so what they changed and spent is the
run's; one stopped before it reported its usage leaves the run's unknown. After `maxSteps` calls
to the model, 65 by default (80 for the orchestrator's executor), it fails with
`UnrecoverableError` instead, without running the last step's calls, because no call is left to
send their results to, or because it is still waiting. `CommandLoops` keeps every ending of each
configured command in the run, by its input: how it ended, a hash of all it printed, which
`commandOutput.ts` takes line by line without colors or the times a known runner prints, and
`RunJournal.contentState`, a hash of what the files the run changed hold. A failure is alike an
earlier one whatever changed; a pass only with the same state, and with no consumer `Tool` that
is not `safe`, nor a command that changed what the history cannot copy, run between. The third
ending alike adds a warning to its result. The fifth asks the user through `ask`, after its
result is narrated: another attempt goes on once, with the command's count started again; a
stop, or no `ask`, ends the run with `UnrecoverableError`, the result that stopped it saying
why, the later calls of that answer each given a result saying they did not run, and the run
kept in the conversation. Five answers in a row that ask for exactly the same calls, by tool and
input, ask the same way before the fifth set runs, and share the one extension; a stop gives
each of those calls a result saying it did not run. The agent's `Compactor` (internal) keeps its
context within the model, at a threshold that defaults to the model's from the factory's table,
or none with compaction off. The provider's gives its threshold to every call as `compactAt`; a
call that fails with `MaxContextError` is followed by one sent with `compactAt: 'now'`, even
with compaction off. The recent compactor (`recentCompaction.ts`) leaves the provider's off:
once the last call's context passed the threshold, before the next call, the agent's own model
is sent that context again, with the same tools, and asked for a summary; after a
`MaxContextError`, or when that request no longer fits, it reads a transcript of what is
summarized instead. The summary goes into the run as a `ContextSummaryPart`, with copies of what
it keeps word for word: the run's prompt and the run's last answers, each with its tool results,
so what is kept starts at the prompt and an earlier summary of the run is summarized again,
without the signed reasoning of any but the last. With a `ContextTriage` (Jev's,
`JevContextTriage`), the same compactor first asks it to score each tool result before the
model's last answer, one request each, and keeps instead the run's prompt, each call scored
`keptScore` or more with its result, and the last answer with its results, in their order
(`triagedCompaction.ts`); a triage that fails is logged and the recent cut is made. Every call
sends `compactedContext`, the context from the latest summary on; the conversation keeps every
part. A summary the model failed to write, or one the provider failed in passing
(`RecoverableError`), is logged and not asked for again in that run; any other failure ends it.
The size it measures is the last kept run's, so a run that is not kept leaves it as it was. A
second `MaxContextError` in a row ends the run. A call sent with `compactAt` has its provider
compact the context inside the call that passes it; the summary is a `compaction` part of the
answer, unless the compaction failed and Claude returned no summary, which the client leaves out
with a warning. That client sends the context from its latest compaction on, while the
conversation keeps every turn and any other client sends them all. A missing tool, or a tool
that throws, becomes an error result the model can correct itself from; only a cancellation
escapes, whatever error the tool turned it into, and a cancelled run neither starts nor
announces another tool. A call is announced as `in_progress` only once it is about to run, after
its approval, so a call to a missing tool, a call whose risk could not be judged, or a denied
call is reported only by how it ended. Before a call runs, its tool judges its risk. Unless the
agent was built with `autoApprove`, a `destructive` call goes to the run's `approve`, or is
denied when the run has none. A denial is an error result, narrated with `status: 'denied'`, and
the run carries on; a throwing approver ends the run, as any host callback does. A run given
`ask` also offers the agent's own `askUser` tool, which skips preparation and approval: its
questions are checked, invalid ones go back to the model, and the rest go to `ask`, whose
answers the model reads; an asker that throws or answers wrongly ends the run as host code.
`RetryingAgent` wraps `ask` with `rememberAnswers` for the whole run, so a retry tells the model
what the user already answered and never asks the same question twice. A `refused` or
`truncated` stop ends the run with `UnrecoverableError`. Claude may write 128,000 output tokens
in one answer. Each client maps the parts to its provider's shapes and back: Claude's `tool_use`
and `tool_result`, with every result in one user turn, and OpenAI's `function_call` and
`function_call_output`, paired by `call_id`, where a failed result is marked in the text sent,
since OpenAI has no error flag.

Nothing is recorded until the run completes. Then the prompt, every answer and every tool result
enter the conversation together, so a failed run leaves it untouched, no tool call is kept
without its result, and a retry of the same prompt cannot appear twice. Two failed runs are
recorded, with their reads, so the next run can take them up: one cut by the output limit, whose
cut answer keeps its text and reasoning without its tool calls or provider data, and one stopped
on a command that keeps ending alike. Before either is recorded, the agents it sent stop, and a
last harness message says what became of each: its answer, or that it was stopped before it
answered. Once a call has reached an existing tool, a recoverable failure becomes
`UnrecoverableError`: `RetryingAgent` would run the prompt again and repeat the tool's effects.
A call to a missing tool, or a denied one, does not count, because nothing ran. Text and
reasoning are narrated as each answer arrives, as `agentMessage` and `reasoning`; `providerData`
is never narrated. A tool call is narrated as a `tool` event only when it starts, and again when
it ends, so a call the run never starts is never shown as running. All of it goes through
`classifyHostFailure`; the response carries the text of the final answer alone. Tokens are
summed over every call of the run: one call without usage leaves the total unknown, and a
failure carries what the earlier calls spent. The agent emits no `turnStarted` or `turnEnded`:
like the other engines, it leaves turn boundaries to the consumer. The tool-to-consumer
narration path is `Tool.summarize` → `LLMAgent`'s optional `tool.summary` events → the
orchestrator's authoritative role label, from `OrchestratorAgent` or `PhasedOrchestrator` → the
consumer's progress callback. No stage makes the summary part of the model context or the run
result. After each call to the model, once its tokens are counted, `LLMAgent` emits a `step`
event: the call's tokens and a `StepContext`, the characters it sent by origin (system prompt,
tool definitions, text, reasoning, tool calls, each tool's results, and the five largest results
named by the summary their call got when it ran). `measureContext` in
`src/engines/domain/model/stepContext.ts` computes it; it is an estimate for finding what fills
a context, not a token count, and never calls a summarizer again.

**A configured command.** `runCommand` is prepared like any harness tool: the command's
parameters are checked, each path through the access policy, and the program, its arguments and
its `cwd` are fixed as a `CommandLine`, which the approver sees in `ApprovalRequest.command`.
Every call is `destructive`. Once allowed, the run's `WriteSession` starts its journal, and
`CommandCheckpoint` stores every covered file and a manifest of them, then records the
observation; if that fails, the command does not run. `runCommandProcess` starts it without a
shell, in its own process group and with a small environment, and returns once the group is
confirmed gone: after it ends, after a timeout, or after a cancellation. The checkpoint then
records each covered file that changed as a change `observedBy` the command, and closes the
observation. A path it could copy only before or only after, such as a file over 64 MB the
command replaced with a small one, is recorded as `unrecorded`: undo and redo leave it as it is
and report it in the move's `conflicts`. A non-zero exit code is an error result for the model,
but the command's output and recorded changes are retained; its progress event may carry that
`exitCode`. A timeout fails the call and a cancellation ends the run, both after the changes are
recorded. A group that cannot be confirmed gone, or a comparison that fails, leaves the
observation open and stops writing for the run; when the run finishes, the store settles the
observation from its manifest. See "The executor runs configured commands by name" and
"Configured commands are trusted, not sandboxed" in [`decisions.md`](decisions.md).

**An edit with a formatter.** When the workspace was opened with a `Formatter`, a create or a
change applies the model's content first. Then `FileFormatter` captures that one file, runs the
formatter on it as `runCommandProcess` runs a command, with the path as its last argument, and
records what changed as a change `observedBy` the formatter. The edit reads the file again
and returns its lines. A file the formatter left as written stays the conversation's version,
so the next edit needs no read. One it rewrote is forgotten: the result adds the lines the
formatter rewrote and says to read the file, and the next edit to it is `READ_REQUIRED` until
the model does. A formatter that fails leaves the file as written and adds why to the result;
one whose changes cannot be recorded, or that cannot be confirmed stopped, fails the edit and
stops writing for the run. See "The edits run the consumer's formatter on each file they write"
and "An edit shows the lines the formatter rewrote, and has the file read again" in
[`decisions.md`](decisions.md).

**Saving and restoring a conversation.** `snapshot()` on the agent `createLLMAgent` returns is
refused with `RunInProgressError` while a run works on it, between the attempts of a retried run
too, since `SnapshotAgent` counts the runs in progress and not only the engine's. `LLMAgent` also
refuses it while a `RunContext` one of its turns was recorded in has not `finished`, such as the
run of a workflow it is a stage of: the turn's `TurnRun` is that context's, which learns its
history run on the run's first write and loses it if the run changed nothing. Otherwise
`LLMAgent.snapshot()` gives a `ConversationSnapshot`, `format` `mikode-harness/conversation`,
`version` 1: the conversation's `ConversationState`, its initial messages and every turn with its
messages, the turn it followed and the run id it wrote in, then the current turn, with the agent's
default `Session`, the latest revision of the history it followed (`seenRevision`) and that
history's `workspaceId` (`history`), and the tokens
of context its model was last sent, labelled with its client's `providerDataSource`. It is a deep
copy, plain JSON. `createLLMAgent` with `restore` calls `readConversationSnapshot` before it
builds anything: a value that is not an object of the format, or whose version is not a whole
number of 1 or more, is an `InvalidSnapshotError`, a version this release does not restore an
`UnsupportedSnapshotVersionError`; it is read as JSON gives it back, so a key left `undefined` is
gone, and a value JSON cannot hold is an `InvalidSnapshotError`; and the rest is checked by a strict Zod
schema of every message part, then by `checkConversationState`: each turn follows an earlier one
and starts with a prompt, every tool call has its result in the next message and nothing else
does, in the initial messages and in what a summary keeps too, and a conversation with turns has a current turn, which exists. What restores is that JSON,
not Zod's copy, so the providers' data keeps its keys in their order. The `LLMAgent` built from it starts its
`Conversation` with `fromState`, keeps the session, `seenRevision`, and the context's size only
when its client has the same `providerDataSource`, and starts its `ReadRegistry` empty. The system
prompt, the tools and every other option are the new agent's.

An agent restored over another history than the snapshot's takes every move of that one as seen,
on its first look, and so does one whose history's latest revision is behind `seenRevision`: the
same folders' history, rebuilt, which numbers its revisions from 1 again. Following the history then resolves the run each turn names. A run the history lists, or one that
retention chained into a run it lists (`absorbed`), is that run. For any other, `followHistory`
asks `readRun` once per agent (`UnlistedRuns`): `HistoryExpiredError`, retention removed it, so it
is off every line as before; `UnknownRunError`, or a record the list hides, such as a dead run that
changed nothing, means the history does not know it, and its turns count as turns that wrote
nothing, of the run of the turn before them. `undoNote` names no file for either.

**Saving and restoring a composed session.** The agent `createLLMOrchestrator` returns counts its
runs in progress and refuses `snapshot()` with `RunInProgressError` during one, since its roles are
idle between two stages. Otherwise it gives a `SessionSnapshot`: `format`
`mikode-harness/session`, `version` 1, `flow` `llm-orchestrator`, `boundary` `completed`, the
`Session` the factory gave the `PhasedOrchestrator`, and `roles`, the `ConversationSnapshot` of the
planner, the executor and the reviewer, the agents `PhasedOrchestrator` keeps across runs. Nothing
else outlives a run: explorers, committers, delegated agents and a workflow's stage agents are
created inside it, and what they handed over is in the conversation of the role that received it.
`createLLMOrchestrator` with `restore` calls `readSessionSnapshot` before it opens the workspace: the
format, then the version, then exactly these keys, the flow, the boundary, the session, exactly
these three roles, and each role's conversation, whose failure keeps its class and names the role.
Each role is then built with its `RestoredConversation`, and the orchestrator with the session.
A run the process did not finish is in no snapshot; its history run is `interrupted`, settled by
the next run as any other, and restoring replays none of it.

**A recorded run.** Each factory returns its agent wrapped in a `RecordingAgent`, which does
nothing for a run without `onRecord`. With one, it creates a `RunRecorder` for the run and gives
the agent inside options whose `onProgress` hands each event to the consumer's, then to the
record; whose `ask` records the question, waits until every entry so far is taken, asks, and
records the answer before it returns it; and whose `approve` does the same with the request and
the decision. An answer the agent would refuse, of the wrong shape or after a cancellation, is
returned unrecorded, and the agent ends the run as before. Once the agent inside settles, it
records the end and waits for it, however the run ended, unless the run is cancelled: a
cancellation stops every wait, so a cancelled run rejects at once, and one that completed
resolves with its response, while the recorder goes on
handing on the entries it holds, the end last, and logs a failure to take them. The recorder
hands the callback a `structuredClone` of each entry, taken when it is pushed, so the callback
and the run never share a value, and an entry that cannot be copied is a failure to take it. Each `RecordingAgent` keeps a promise of its latest run's record, and a new run's recorder hands
nothing on until it settles, so the records of one agent's runs are taken one after another,
whole, whatever callback each run gives. A run refused because another of the agent is working
records its end behind that run's, in the background, without waiting for it. The recorder hands entries to the callback one at a time: a
promise holds the entries after it until it settles. A callback that fails, at once or later,
stops the record; every later entry, and every wait, throws an `UnrecoverableError`, which the
callers classify as a host failure, so the run ends without being retried, and a question,
approval or answer behind it is never acted on. A completed run whose end was not taken rejects
with an `UnrecoverableError` carrying its tokens, and, through `withCommittedRun`, what it
committed; a failed or cancelled one rejects with its own
error, and the failure is logged. `RecordingAgent` sits outside `RetryingAgent`, so a question
`rememberAnswers` answers on a retry is not asked again and not recorded again. Who asked travels
in an `AsyncLocalStorage`, because the asker and approver receive nothing but the questions or
the request: `subagentOptions` wraps a delegated agent's `ask` and `approve` with
`delegatedAsking`, and `PhasedOrchestrator`'s `roleOptions` with `roleAsking`, each adding its
part as the call goes out through it, and the recorded asker reads it when it is called. A
delegated agent's end is narration, its `subagentEnded`; the record's one `end` comes only once
the run stopped every such agent. The Agent SDK engines call neither callback, so their record
holds progress and the end. A workflow keeps no record of its own and passes `onRecord` on to its
stages' agents. See "A run's record is a second, complete channel beside the narration" in
[`decisions.md`](decisions.md).

**Usage accounting belongs to a `run()`, not to an instance.** The totals are created inside
`run()` and passed down. A consumer that keeps one orchestrator for a whole session would
otherwise see every previous run's tokens reported again.

**An agent instance takes one run at a time.** It continues one conversation, or one provider
session or thread, so `LLMAgent`, both Agent SDK engines, `OrchestratorAgent` and
`PhasedOrchestrator` reject a run
that starts while another works on them with `RunInProgressError` (`OneRunAtATime`), before it
sends anything. The orchestrator checks before any role starts. A consumer queues what arrives
meanwhile, or sends it to the run in progress through its `Inbox`. See "An agent takes one run
at a time, and reads what the user sends meanwhile" in [`decisions.md`](decisions.md).

## Constraints and trade-offs

- **Retry wraps an agent, not a workflow.** A transient failure in one role is absorbed where
  it happened, without redoing another role's successful work. The cost is that a workflow has
  no single retry budget: each role carries its own.
- **Each role's instructions are a default a caller can replace.** The harness's own live in
  `src/orchestration/domain/model/orchestratorAgent.ts` for `createOrchestrator` and in
  `phasedOrchestrator.ts` for `createLLMOrchestrator`, apart from the data each round or phase
  sends. Both orchestrator factories take `systemPrompts`, per role, and use a replacement word
  for word; a role left out keeps the default. On `createOrchestrator`, the reviewer's JSON
  decision is the one part the workflow depends on, so a replaced reviewer prompt must still ask
  for it; `createLLMOrchestrator` says how to answer in every prompt, so its replacements need
  not.
- **The mandatory test suite never contacts a provider.** Both engines and `LLMAgent` with both
  `LLMClient`s are exercised through offline fakes of their SDK surfaces. Provider-boundary
  correctness — authentication, request shape, model availability — is not covered by an
  automated suite and surfaces through real usage instead. `pnpm run dev` is how that boundary
  gets exercised before a release.
- **`cli/` is the repository's own consumer, not a published one.** It exists so a change to
  the seam can be driven against real providers by hand, which the offline suite cannot do. It
  stays out of `src/` deliberately: it encodes a blocking, turn-by-turn loop, and a REST or
  WebSocket consumer would call `Agent.run()` per request and want none of it. It stays out of
  the tarball too — `files` lists `dist` only, and `scripts/pack-check.mjs` fails on anything
  else reaching it.
- **`evals/` measures the harness from outside it.** It runs the factories on tasks that each
  bring their own repository, reads cost and teamwork from each run's record, and has two judges
  grade quality through the providers' SDKs, never through the harness, so a change to `src/`
  cannot change how its result is graded. It reaches into `src/` past the public API for seven
  things, which a change to them must keep working for it: `llmOrchestratorRolesFor`, the models
  of each profile's roles, the model APIs' default mix among them, to price their steps; `orchestratorRolesOf`, the roles an orchestrator
  built, so its reviewer eval runs the reviewer exactly as a run builds it; and `reviewerPrompt`,
  so that eval sends a known change exactly as a run's review would; `recordedFailureOf`, so it
  records a reviewer that failed as a recording agent would; `ConversationEffort`, so an
  `--effort-policy` is refused before anything is paid for, for what would refuse it when its role
  is built; and the router's `decide`
  and `JevRouteDecider`, so `evals:router` decides each case with the policy and the decider a
  router runs, without running the route. It stays out of the tarball,
  as `cli/` does, and its tasks' repositories stay out of the repository's lint and formatting,
  since one breaks the rules on purpose. Each run keeps the workspace's history beside its
  temporary workspace, and removes both. A run on its `agent` path builds one agent with
  `createLLMAgent` and `createFileTools`, the public API, and its `--model` and `--role` reach
  the roles through `createLLMOrchestrator`'s `roles`. `evals/router/` holds the router's golden
  cases as data, checked offline and decided by `evals:router`.
- **Only the executor edits files, and only a destructive call is held back.**
  `createLLMOrchestrator` gives its planner and reviewer reading tools only, so they edit nothing
  through a file tool; the executor changes files only in a `write` root, each change recorded
  before it is made. A command given to the planner's or the reviewer's role can still change
  files, like any command: its checkpoint captures them into the run's history, and every call
  asks the approver. Each tool judges each call `safe`, `mutating` or
  `destructive`; `LLMAgent` asks the run's `approve` only about a `destructive` one, and denies
  it when there is none. A `mutating` call runs unasked, because git can undo it, so a tool
  that changes something git does not track must count as `destructive`.
- **The committer writes a message; the harness commits.** The committer agent has no tools,
  so it cannot run git or change what was reviewed, and the commit holds exactly the frozen
  paths. The cost is that a commit that needs judgment, such as splitting a change, is the
  user's. A hook that changes the commit can still add what the reviewer did not read, which
  the report names as `unreviewed`. It does not run on Windows, where the commit path is not
  tested.
- **An API key in the environment can move an Agent SDK Claude agent off the subscription.**
  The Claude Agent SDK authenticates with `ANTHROPIC_API_KEY` when it is set, and the harness
  does not remove it from the environment it inherits, so a Claude agent from `createAgent` or
  `createOrchestrator` bills that key instead of the subscription. `createLLMOrchestrator`
  needs the key anyway: all three of its roles, the executor included, are `LLMAgent`s on the
  model APIs and bill per token.
- **An agent reads only what `.gitignore` does not ignore, inside its roots.** For
  `createWorkspaceTools`, ignored files, tracked files `.gitignore` names, `.git`, files
  ripgrep's own `.ignore` would un-ignore, symlinks and paths outside its one root do not exist.
  The file tools of `createFileTools` and `createLLMOrchestrator` take several roots and also
  decide through `RootsAccessPolicy`, which follows a symlink and judges it by where it leads:
  one inside the roots, such as `CLAUDE.md → AGENTS.md`, works, and one out of them is refused.
  Either way, a secret that is not ignored is visible. A line reaches the model cut past 300
  characters, or past 5,000 in a prose file (`.md`, `.markdown`, `.mdx`, `.txt`), where a cut
  line could not be copied into an edit; the result says so. One read or one search returns at
  most 16 KB, whole lines only, and says where to continue or to narrow the search. The bound is
  per read, so one `readFiles` call, up to 10 reads, can return up to 160 KB. The scope a model
  asks for is applied to the output of a search over the whole root as it arrives, before
  anything is stored, and never passed to ripgrep, which stops honouring `.gitignore` for a path
  it is given explicitly. ripgrep ships with the package (`@vscode/ripgrep`); git is the
  fallback, and with neither the workspace cannot be built. Every operation stops after 30
  seconds with an error that asks the model for a narrower query; it is not a cancellation of
  the run.
- **Tool schemas must fit strict mode.** Both clients offer every tool with `strict: true`, so
  the model's input always parses and matches the schema. The price is the providers' subset
  of JSON Schema: `additionalProperties: false` on every object, every property in
  `required` (an optional one is a union with `null`), no numeric or length bounds, and at
  most 20 tools per request on Claude. A schema outside it fails every request with a 400,
  which is `UnrecoverableError`.
- **Tools run one at a time; delegated agents work in the background.** Independent calls in
  one answer would finish sooner in parallel, but running them in order keeps their effects and
  narration deterministic. Agents sent by `explore` and `agentAsTool` work in the background
  while the agent that sent them goes on, and only their answers reach its model: their
  narration interleaves with its own, each event tagged with its call, and they may ask the
  run's `approve` and `ask` at the same time, so a consumer with one person to ask, such as the
  CLI, queues them. Their changes and commands are made one at a time, so the history stays
  exact, but each agent can see the others' unfinished work, and a long command holds the
  others' writes until it ends.
- **The seam has no memory.** The router of `createRouter` chooses among the routes its consumer
  gives it, and keeps the requests it routed only in memory, unless the consumer takes a snapshot
  of them and restores it. MCP, long-term memory, graph execution and
  file-based agent registries are deliberately absent; each waits for a real consumer.
  `LLMAgent`'s `Conversation` lives as long as the agent, unless the consumer takes a snapshot
  of it and restores it; where a snapshot is stored is the consumer's. `createLLMOrchestrator`'s
  is taken at the end of a run; a checkpoint inside a run is not supported yet (#136), and a
  workflow of `createWorkflow` keeps no conversation past a run.
- **Reasoning is replayed only to the provider that produced it.** Each client keeps its
  signed or encrypted reasoning as a `providerData` part labelled with its own `source`, and
  sends back only its own. A conversation handed to the other provider keeps its text, tool
  calls and results, and loses the private reasoning.
- **`LLMClient` does not stream.** A call returns the whole answer, so an `LLMAgent` narrates it
  only once it is complete. The Claude client streams its request inside the call, only so a
  long answer is not bound by the SDK's timeout. The CLI shows a spinner and then the message,
  which is all it needs; streaming would be a separate method when a consumer needs text as it
  is generated.
