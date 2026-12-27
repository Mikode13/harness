import type { Effort } from '#src/shared/domain/effort';
import type { Tokens } from '#src/shared/domain/tokens';
import type { Approver } from './approval.ts';
import type { CommitReport } from './commitReport.ts';
import type { TaskComplexity } from './complexity.ts';
import type { Inbox } from './inbox.ts';
import type { PhaseResult, Verification } from './phaseResult.ts';
import type { Asker } from './question.ts';
import type { RunRecordCallback } from './runRecord.ts';
import type { Session } from '#src/shared/domain/session';

/**
 * How a run ended when it did not fail. Every token a run spends travels with its end: here
 * when it finishes, in `RecoverableError.tokens` or `UnrecoverableError.tokens` when it fails.
 */
export interface AgentResponse {
	/** The final text. Empty when the run produced none, for example a turn that only edited files. */
	response: string;
	/**
	 * Missing when any call in the run completed without reporting usage, which is not the same
	 * as zero: a partial sum would look complete.
	 */
	tokens?: Tokens;
	/** Wall-clock seconds the consumer waited for the run, retries and every role included. */
	duration: number;
	/**
	 * The run the workspace's history recorded, when this run wrote through the harness's write
	 * tools. A run can write to several histories, through an agent it delegated to that works in
	 * another folder: this is the run of the history the agent follows, or, for one that follows
	 * none such as an orchestrator, of the first history the run reached and wrote to. Absent for
	 * a run that wrote nothing there, and from the Agent SDK engines, whose changes the history
	 * does not record.
	 */
	runId?: string;
	/**
	 * The session the run belonged to: the one `RunOptions.session` gave, or the agent's own,
	 * which the harness creates for each agent. Pass it to later runs, on this agent or one built
	 * again, to keep them in the same session. Every agent the harness builds sets it.
	 */
	session?: Session;
	/**
	 * What the committer did, from `createLLMOrchestrator`, once the reviewer approved a run that
	 * changed files and the user could be asked, or `autoCommit` is on. When it committed after
	 * each phase, every commit of the run, by repository. Absent otherwise.
	 */
	commits?: CommitReport;
	/**
	 * Each phase of the plan a run of `createLLMOrchestrator` carried out, in order, once the
	 * planner made one: approved, unfinished or not begun, each with its checks and, when the run
	 * commits after each phase, its commit. Absent from every other agent.
	 */
	phases?: PhaseResult[];
	/**
	 * The required checks of a run of `createLLMOrchestrator` for the files as the run left them:
	 * a completed run checks them after its last review, and an unfinished one as it ends. Unmet
	 * when a check did not pass, which `response` says too. The last commit's hooks run after
	 * that check: what one of them changed, `CommitReport` names in `unreviewed`. Absent with no `requiredChecks`, or
	 * when the run ended before any phase began.
	 */
	verification?: Verification;
	/**
	 * What the router of `createRouter` decided for the run: the route it ran, or why it ran
	 * none, with how confident its decider was. Absent from every other agent.
	 */
	route?: RouteChoice;
}

/**
 * The router's decision. `confidence` is the decider's probability for it, from zero to one: of
 * the route it chose, of no route for `no_route`, or of the likeliest earlier request for
 * `which_job`. It helps to debug a decision; it is not calibrated against outcomes.
 */
export type RouteChoice =
	/** It ran `route`. `asked` when it asked the user which earlier request the run continues first. */
	| {
			decision: 'route';
			route: string;
			confidence: number;
			asked: boolean;
			/** Absent when neither the decider nor the run's options said how hard the task is. */
			complexity?: RoutedComplexity;
	  }
	/**
	 * `no_route` when none is the likeliest, alone or tied. `which_job` when several earlier requests
	 * remain likely and the router cannot ask, the answer is unclear, or the decider omits
	 * continuation scores after a free-text answer.
	 */
	| { decision: 'not_applicable'; reason: 'no_route' | 'which_job'; confidence: number };

/** How hard the router took a request to be. */
export interface RoutedComplexity {
	/**
	 * The decider's probability for each complexity, as it gave them. Absent when it gave none:
	 * the complexity is then the one of the request this one continues, or the run's options'.
	 */
	estimate?: Record<TaskComplexity, number>;
	/** The complexity the route ran with. */
	effective: TaskComplexity;
}

export type Callback = (item: ProgressEvent) => void;

/**
 * What a run needs besides its prompt. InstructedAgent passes it on whole. OrchestratorAgent
 * copies its own enumerable fields, replaces `onProgress` per role and drops `inbox`, and
 * PhasedOrchestrator also wraps `ask` and `approve` so the record knows the role that asked;
 * RetryingAgent does the same for a run with `ask`, replacing only `ask`; the agent that keeps
 * a run's record replaces `onProgress`, `ask` and `approve` and drops `onRecord`. A field must
 * therefore be an own enumerable one to reach every agent.
 */
export interface RunOptions {
	/**
	 * Cancels the run, which then rejects with the signal's reason: an `AbortError`, or a
	 * `TimeoutError` from `AbortSignal.timeout`. `isAbortError` recognizes both.
	 */
	signal: AbortSignal;
	/** Receives the run's live activity. Without it, the run is silent. */
	onProgress?: Callback | undefined;
	/**
	 * Asked before a model-backed agent runs a `destructive` tool call. Without it, such a call
	 * is denied. An agent built with `autoApprove` never asks, and the Agent SDK engines ignore
	 * it: their own permission systems decide. Agents a delegation runs at once may call it before
	 * an earlier call has its answer.
	 */
	approve?: Approver | undefined;
	/**
	 * Answers what a model-backed agent asks the user, through its `askUser` tool, when a
	 * decision is the user's to make. Without it the agent has no such tool. The Agent SDK
	 * engines ignore it. Agents a delegation runs at once may call it before an earlier call has
	 * its answer.
	 */
	ask?: Asker | undefined;
	/**
	 * Messages sent to the run while it works. A model-backed agent reads them once the step in
	 * progress ends, as a message from the user, and wakes for them while it waits for agents in
	 * the background. The Agent SDK engines, the orchestrators and the workflows ignore it, so
	 * `Inbox.close` returns everything sent to them.
	 */
	inbox?: Inbox | undefined;
	/**
	 * The session this run belongs to, such as the API's, recorded with each run that writes.
	 * Without it, the run belongs to the agent's own session, the same for each of its runs, which
	 * `AgentResponse.session` returns. An agent another agent started belongs to the outer run's.
	 */
	session?: Session | undefined;
	/**
	 * How hard the run's task is. An agent with `effortByComplexity` picks the run's reasoning
	 * effort from it, and any other keeps its configured effort. It reaches every role of an
	 * orchestrator and every stage of a workflow, but not an agent another agent's tool started,
	 * whose task is another. A router fills it in with its own estimate, when it makes one, unless
	 * it is given here.
	 */
	complexity?: TaskComplexity | undefined;
	/**
	 * Receives the run's record: every progress event, each question and approval request the run
	 * makes and the answer or decision it gets, from the run's own agent or one another agent
	 * started, and then how the run ended, completed, failed or cancelled, in the order it
	 * happened. Unlike `onProgress`, the record is complete: see `RunEntry`. It observes the run;
	 * `onProgress`, `ask` and `approve` work as they would without it, `run()` still resolves with
	 * the response or rejects with the failure, and a cancellation still rejects with the signal's
	 * reason.
	 *
	 * Each entry is a copy, taken when it happened: what the callback does to it never reaches the
	 * asker, the approver, the agent or what `run()` returns. The run waits for every entry so far
	 * to be taken before it asks, before it acts on an answer or a decision, and before it ends,
	 * so `run()` settles once its end is taken, or failed to be. A cancellation stops every one of
	 * those waits: a cancelled run rejects at once with the signal's reason, and one that
	 * completed resolves with its response, even while the callback still holds an entry, and its
	 * end is handed on once the entries before it are taken. A callback that fails, by throwing or
	 * rejecting, ends the run as an `UnrecoverableError`, which no layer retries, so no tool that
	 * already had effects runs again: a question it did not take is never asked, an approval
	 * request it did not take is never answered and its call never runs, and an answer or decision
	 * it did not take is never acted on. After such a failure it receives nothing more. A run that
	 * completed but whose end it did not take rejects with an `UnrecoverableError` too, since what
	 * it holds is not the whole run, an `UnrecoverableCommittedRunError` with what it committed
	 * when it did; a run that failed or was cancelled rejects with its own error, and the failure
	 * to take its end is logged.
	 *
	 * The records of one agent instance's runs are taken one after another, whole; across
	 * instances, such as a new agent for each run, the consumer orders them itself.
	 *
	 * Only the agents the factories return keep a record; an agent another agent started, or a
	 * role of an orchestrator, is part of the record of the run it works in.
	 */
	onRecord?: RunRecordCallback | undefined;
}

/** The `onProgress` of a run that gave none. */
export const ignoreProgress: Callback = () => undefined;

/**
 * Live activity during a run, for narration only: the result travels in `AgentResponse`, and
 * what a consumer needs to be correct in order with the narration, in the run's record
 * (`RunOptions.onRecord`). New event types can arrive in a minor release, so render the types
 * you know and ignore the rest instead of switching over them exhaustively with a `never` check.
 */
export type ProgressEvent =
	| { type: 'command'; command: string; exitCode?: number; agent?: ProgressAgent }
	| { type: 'reasoning'; message: string; agent?: ProgressAgent }
	| { type: 'search'; query: string; agent?: ProgressAgent }
	| {
			type: 'fileChange';
			changes: { path: string; kind: 'add' | 'update' | 'delete' }[];
			agent?: ProgressAgent;
	  }
	| { type: 'mcpTool'; server: string; tool: string; status: string; agent?: ProgressAgent }
	| { type: 'agentMessage'; message: string; agent?: ProgressAgent }
	/** `id` pairs a call's end with its start when one step calls the same tool more than once. */
	| {
			type: 'tool';
			id: string;
			name: string;
			agent?: ProgressAgent;
			/** A short, tool-owned description of the call. Narration only. */
			summary?: string;
			/** The exit code of a configured command that ended with an error. Narration only. */
			exitCode?: number;
			/**
			 * On `error`, for an agent on the model APIs: what the model was told went wrong, such
			 * as a patch that did not apply or a failed command's output. Narration only.
			 */
			error?: string;
			/**
			 * `in_progress` only once the call is about to run, after any approval. `denied` when
			 * it never ran because no one allowed it, with no `in_progress` before it. `sent` when
			 * it sent subagents to work in the background, such as an `explore` call: they go on
			 * after it, as `subagent` events, until a `subagentEnded` for each. The Agent SDK engines
			 * narrate only the end of a call.
			 */
			status: 'in_progress' | 'completed' | 'error' | 'denied' | 'sent';
			/**
			 * On `completed`, for a call that changed a file through the harness's write tools: the
			 * change as a unified diff, for the person watching. Narration only; the run's whole
			 * record is the history's `changes`.
			 */
			diff?: string;
			/**
			 * On `completed`, for a `Read` of the Claude Agent SDK engine: the absolute path of the
			 * file it read, whole or in part, for a caller that needs to know what a run covered.
			 */
			file?: string;
	  }
	| { type: 'todoList'; items: { text: string; completed: boolean }[]; agent?: ProgressAgent }
	/**
	 * The reasoning effort an agent uses in this run, as it starts, for a run given a `complexity`:
	 * the one its `effortByComplexity` chose, or its configured one.
	 */
	| { type: 'effort'; effort: Effort; complexity: TaskComplexity; agent?: ProgressAgent }
	| { type: 'turnStarted'; agent?: ProgressAgent }
	| { type: 'turnEnded'; agent?: ProgressAgent }
	/**
	 * One billed call to the model by an agent on the model APIs, including one the model
	 * stopped early or the client turned into an error: what the call sent and what it cost.
	 * Narration only: the run's total is `AgentResponse.tokens`, or the failure's `tokens`.
	 */
	| {
			type: 'step';
			/** 1 for the first call of the run. */
			step: number;
			/** Missing when the provider did not report this call's usage. */
			tokens?: Tokens;
			context: StepContext;
			agent?: ProgressAgent;
	  }
	/**
	 * The context an agent on the model APIs, or on the Claude Agent SDK, sends was compacted:
	 * summarized from some point back, while its conversation keeps every part. `by` is who
	 * compacted it, the model's provider or the harness. `reason` is `threshold` when the context passed the agent's `compactAt`, and
	 * `maxContext` when it no longer fit the model, which compacts it even with compaction off.
	 * `contextTokens` is how many tokens of context were compacted, when known. The provider's
	 * compaction follows the `step` event of the call that compacted, whose tokens include the
	 * compaction's. Claude Code, which compacts by itself on the Agent SDK, counts as the provider,
	 * and its engine has no `step`. The harness's is narrated once its summary is written, before
	 * the next call's `step`: the summary call has no `step` of its own, and its tokens are only in
	 * the run's.
	 */
	| {
			type: 'compaction';
			by: 'provider' | 'harness';
			reason: 'threshold' | 'maxContext';
			contextTokens?: number;
			agent?: ProgressAgent;
	  }
	/**
	 * A workflow's stage asks its agent for an answer; `attempt` is 2 or more when the previous
	 * answer was invalid. Stages run one at a time, so the events that follow, until the next
	 * workflow event, are this stage's agent's.
	 */
	| { type: 'workflowStage'; stage: string; attempt: number; agent?: ProgressAgent }
	/** The transition a stage's valid answer selected, and the stage it leads to. */
	| {
			type: 'workflowTransition';
			stage: string;
			transition: 'go' | 'stop' | 'complete';
			/** Absent after `stop` or `complete`. */
			nextStage?: string;
			agent?: ProgressAgent;
	  }
	/**
	 * An event of a subagent that a tool call started: one of the explorers an `explore` call
	 * sends, or the agent a tool from `agentAsTool` delegates to. `callId` is the `id` of that
	 * call's `tool` events, and `subagent` numbers its subagents from 1, so the events of agents
	 * running in parallel stay apart. Subagents work in the background: the call's own `tool`
	 * event ends with `status: 'sent'`, and each subagent's events keep arriving after it, until
	 * its `subagentEnded`, whether it answered, failed or was stopped. A subagent's own subagents
	 * arrive as `subagent` events inside this one's `event`.
	 */
	| {
			type: 'subagent';
			callId: string;
			subagent: number;
			/** Which agent it is: `explorer`, or the name of the tool that delegates to it. */
			name: string;
			/** What the subagent was asked. */
			task: string;
			event: ProgressEvent;
			agent?: ProgressAgent;
	  }
	/**
	 * A subagent that a call with `status: 'sent'` sent has ended: it `answered`, it `failed` and
	 * its answer says why, or it was `stopped` because the run ended. `callId`, `subagent` and
	 * `name` are those of its `subagent` events. Narration only: its answer reaches the model that
	 * sent it, not the consumer.
	 */
	| {
			type: 'subagentEnded';
			callId: string;
			subagent: number;
			name: string;
			outcome: 'answered' | 'failed' | 'stopped';
			agent?: ProgressAgent;
	  };

/**
 * What one call to the model sent, in characters by where it came from: an estimate of size
 * for finding what fills a context, not a token count.
 */
export interface StepContext {
	/** The system prompt. */
	instructions: number;
	/** The tool definitions. */
	tools: number;
	/**
	 * The text of the user's prompts and the model's answers, and the provider's summary of the
	 * turns before it once it has compacted them: only what the call sent.
	 */
	messages: number;
	/** Reasoning the model produced earlier and is sent back: its provider's own signed or encrypted blocks. */
	reasoning: number;
	/** The input of every tool call so far. */
	toolCalls: number;
	/** Every tool result so far, by tool, largest first. */
	toolResults: { tool: string; characters: number; calls: number }[];
	/** The largest single results, each with its call's summary when the tool gives one. */
	largestResults: { tool: string; characters: number; summary?: string }[];
}

/**
 * A role in the fixed planner → executor → reviewer workflow, or the committer that writes the
 * message of the commit `createLLMOrchestrator` makes once the reviewer approves.
 */
export type ProgressAgent = 'planner' | 'executor' | 'reviewer' | 'committer';

/**
 * The contract every engine (CodexAgent, ClaudeAgent, future providers) and every
 * decorator (RetryingAgent, OrchestratorAgent) is built against.
 *
 * Implementers MUST only ever reject with `RecoverableError` or `UnrecoverableError`
 * (see src/shared/domain/errors.ts) — never a raw SDK error, a plain `Error`, or anything else leaked
 * unclassified. Every consumer of `Agent` (RetryingAgent's retry decision,
 * OrchestratorAgent's failure handling) `instanceof`-checks against those two types to
 * decide what to do next; a leaked, unclassified error bypasses that decision
 * entirely — it gets retried when it shouldn't be, or crashes a run that a retry
 * would have recovered. Wrap every call into the underlying SDK so nothing escapes
 * unclassified, including failures the SDK itself doesn't model as a domain error
 * (network errors, malformed responses, etc.); `classifyProviderFailure` does this.
 *
 * Cancellation is the one exception: an `AbortError`, or the `TimeoutError` of
 * `AbortSignal.timeout`, must propagate unchanged, because
 * consumers check for it before either error type.
 */
export interface Agent {
	run(prompt: string, options: RunOptions): Promise<AgentResponse>;
}
