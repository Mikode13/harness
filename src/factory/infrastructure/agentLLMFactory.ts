import { resolve } from 'node:path';
import type { Agent, AgentResponse, RunOptions } from '#src/agent/domain/agent';
import { RecordingAgent } from '#src/agent/domain/recordingAgent';
import { newSession } from '#src/agent/domain/session';
import {
	type ConversationAgent,
	type ConversationSnapshot,
	type SessionAgent,
	type SessionSnapshot,
	sessionFormat,
} from '#src/agent/domain/snapshot';
import type { Session } from '#src/shared/domain/session';
import type { Transcript, TranscriptCallback } from '#src/agent/domain/transcript';
import type { HistoryReader } from '#src/engines/domain/model/historyFollower';
import { type Compactor, recentKeptSteps } from '#src/engines/domain/model/compactor';
import { LLMAgent } from '#src/engines/domain/model/llmAgent';
import { type RestoredConversation, snapshotInRun } from '#src/engines/domain/model/agentSnapshot';
import { JevContextTriage } from '#src/llm/infrastructure/jevContextTriage';
import type { LLMClient } from '#src/llm/domain/llm';
import {
	type CacheLifetime,
	ClaudeLLMClient,
	type ClaudeLLMModel,
	claudeLLMModels,
	claudeLLMReasoningEfforts,
} from '#src/llm/infrastructure/claudeLLMClient';
import {
	OpenAILLMClient,
	type OpenAIModel,
	openAIModels,
	openAIReasoningEfforts,
} from '#src/llm/infrastructure/openAILLMClient';
import { committerInstructions } from '#src/orchestration/domain/model/commitFlow';
import {
	PhasedOrchestrator,
	phasedExecutorInstructions,
	phasedExecutorInstructionsWithoutCommands,
	phasedPlannerInstructions,
	phasedReviewerInstructions,
	phasedReviewerInstructionsWithoutCommands,
} from '#src/orchestration/domain/model/phasedOrchestrator';
import type { CommitQuestion, PhaseLimits } from '#src/orchestration/domain/model/phases';
import type { RequiredCheck, Verifier } from '#src/orchestration/domain/model/verification';
import { CommandVerifier } from '#src/orchestration/infrastructure/model/commandVerifier';
import { GitCommitter } from '#src/orchestration/infrastructure/model/gitCommitter';
import {
	phaseReportValidator,
	phaseReviewValidator,
	planValidator,
} from '#src/orchestration/infrastructure/model/phaseValidators';
import { RecordedChangeLog } from '#src/orchestration/infrastructure/model/recordedChangeLog';
import type { RecoveryStore } from '#src/recovery/domain/recoveryStore';
import { RetryingAgent } from '#src/retry/domain/model/retryingAgent';
import { InvalidAgentConfigError } from '#src/shared/domain/errors';
import { isOneOf } from '#src/shared/domain/isOneOf';
import type { ILogger } from '#src/shared/domain/logger';
import { Logger } from '#src/shared/infrastructure/logger';
import type { WorkspaceRoot } from '#src/tools/domain/accessPolicy';
import {
	type CommandRole,
	type Commands,
	commandsFor,
	type Formatter,
	validateCommands,
	validateFormatter,
} from '#src/tools/domain/commands';
import type { AgentTool } from '#src/tools/domain/preparedCall';
import type { Tool } from '#src/tools/domain/tool';
import {
	commandToolFor,
	type FileTool,
	fileToolsFor,
	type OpenedWorkspace,
	openStore,
	openWorkspace,
	stateDirectoryOf,
	type WorkspaceOptions,
} from '#src/tools/infrastructure/fileTools';
import type { DelegationTool } from '#src/tools/infrastructure/agentAsTool';
import { createCommandTool } from '#src/tools/infrastructure/commandTool';
import { createExploreTool } from '#src/tools/infrastructure/exploreTool';
import { createShowChangesTool } from '#src/tools/infrastructure/showChangesTool';
import { createRemoveWorktreeTool } from '#src/tools/infrastructure/removeWorktreeTool';
import { listWorktrees } from '#src/tools/infrastructure/worktrees';
import { readConversationSnapshot } from './conversationSnapshot.ts';
import { readSessionSnapshot } from './sessionSnapshot.ts';
import {
	createTrackedReadFile,
	createTrackedReadFiles,
} from '#src/tools/infrastructure/trackedReadFile';
import { createWorkspaceTools } from '#src/tools/infrastructure/workspaceTools';
import { isAgentProvider, orchestratorRolesFor, type Role } from './agentFactory.ts';
import {
	agentProviders,
	type AgentModel,
	type AgentProvider,
	type CreateOrchestratorOptions,
	type ReasoningEffort,
	type RoleModel,
} from './types.ts';

/** The models each provider's model API accepts. */
export const llmModels = {
	anthropic: claudeLLMModels,
	openai: openAIModels,
} as const satisfies Readonly<Record<AgentProvider, readonly AgentModel[]>>;

/** The reasoning efforts each provider's model API accepts. */
export const llmReasoningEfforts = {
	anthropic: claudeLLMReasoningEfforts,
	openai: openAIReasoningEfforts,
} as const satisfies Readonly<Record<AgentProvider, readonly ReasoningEffort[]>>;

/** Narrows a model to one accepted by the selected provider's model API. */
export function isLLMModelOf<Provider extends AgentProvider>(
	provider: Provider,
	value: string,
): value is (typeof llmModels)[Provider][number] {
	return isOneOf(llmModels[provider], value);
}

/** Narrows a reasoning effort to one accepted by the selected provider's model API. */
export function isLLMReasoningEffortOf<Provider extends AgentProvider>(
	provider: Provider,
	value: string,
): value is (typeof llmReasoningEfforts)[Provider][number] {
	return isOneOf(llmReasoningEfforts[provider], value);
}

export interface CreateLLMAgentOptions {
	/**
	 * Defaults to `'sonnet'` on Anthropic and `'gpt-6-luna'` on OpenAI. The provider's client
	 * rejects a model it does not support.
	 */
	model?: AgentModel;
	/** Defaults to `'high'`. The provider's client rejects an effort it does not support. */
	reasoningEffort?: ReasoningEffort;
	/**
	 * How long Anthropic keeps the agent's cached prompt after the last call that read it: `'5m'`,
	 * the default, or `'1h'`, for an agent whose next call may come more than five minutes later,
	 * such as one that waits for its user. An hour-long write costs twice the input price, and a
	 * five-minute one 1.25 times. Only on Anthropic: an agent on OpenAI given one is refused.
	 */
	cacheLifetime?: CacheLifetime;
	/** Sent as the model's instructions on every call. */
	systemPrompt: string;
	/**
	 * The tools the model may call: the consumer's own, those of `createFileTools`, and agents
	 * offered with `agentAsTool`. Defaults to none.
	 */
	tools?: (Tool | FileTool | DelegationTool)[];
	/**
	 * The folders the agent works on, the same as given to `createFileTools`. With it, the agent
	 * follows the workspace's history: after the user undoes runs, its next run starts from the
	 * conversation as it was, and is told what was undone. The system prompt is followed by the
	 * roots and how to name a file in them. It gives no tools: pass those of `createFileTools`
	 * in `tools`, and an agent given a workspace and no tools is refused.
	 */
	workspace?: WorkspaceOptions;
	/**
	 * With `workspace`, a summary of what was undone, from the provider's cheap model, in place
	 * of the undone prompts. That is Claude Haiku 5.5 or `gpt-6-luna`, at high effort, and the
	 * call is billed with the run's tokens. Defaults to `true`.
	 */
	summarizeUndone?: boolean;
	/**
	 * How many calls to the model one run may make before it fails. Defaults to 65, with no upper
	 * bound. A run that asks for exactly the same tool calls 5 times in a row fails before that.
	 */
	maxSteps?: number;
	/**
	 * The tokens of context at which the provider compacts it on its side: it replaces every turn
	 * before that call with its own summary, which only its model reads back. The conversation
	 * keeps every original turn. Defaults to the model's threshold: 450,000 for Claude Opus,
	 * Fable and Sonnet and GPT astra, sol and terra, 250,000 for `gpt-6.2-sol`, below the 272,000
	 * tokens of prompt past which it costs more, and 125,000 for Claude Haiku and GPT luna.
	 * `false` turns compaction off. Either way, a context that no longer fits the model is
	 * compacted once, and the call tried again. At least 50,000 on Anthropic.
	 */
	compactAt?: number | false;
	/**
	 * Who compacts the context once it passes `compactAt`. `provider`, the default, has the
	 * model's provider compact it on its side. `recent` has the agent's own model summarize it
	 * before the next call, from its provider's cache, and keeps the run's prompt and the run's
	 * last 10 answers, each with its tool results, word for word after the summary, without
	 * their signed reasoning. Earlier runs are always summarized. `jev` summarizes the same way,
	 * but TypeSafe's Jev chooses what is kept: the run's prompt, the model's last answer with its
	 * tool results, and each earlier tool result Jev judges the agent still needs word for word,
	 * with its call. Jev is sent the run's prompt, the model's last answer and each of those tool
	 * results, so what the tools read leaves for TypeSafe. It reads the key from `TYPESAFE_API_KEY`; without it, or when Jev fails, the
	 * `recent` choice is made instead, and logged.
	 */
	compaction?: CompactionMode;
	/**
	 * Runs every tool call without asking, `destructive` ones included, for CI where no one can
	 * answer. Without it, a `destructive` call goes to the run's `approve`, or is denied.
	 */
	autoApprove?: boolean;
	/** Defaults to warnings on stderr. */
	logger?: ILogger;
	/**
	 * Receives what the model saw in each run once the run ended, completed, failed or
	 * cancelled, for debugging. See `Transcript`. Without it, nothing is kept.
	 */
	onTranscript?: TranscriptCallback;
	/**
	 * A snapshot an agent's `snapshot()` took, parsed from the JSON it was stored as, to go on
	 * from: the new agent continues its conversation, in its session, following the workspace's
	 * history from where it last looked. The system prompt, the tools, the model and every other
	 * option are this call's, not the snapshot's, and the agent reads a file again before it
	 * changes it. It may be another provider's: each client sends back only its own opaque data.
	 * Checked whole before the agent is built.
	 */
	restore?: ConversationSnapshot;
}

/** Who compacts an agent's context; see `CreateLLMAgentOptions.compaction`. */
export type CompactionMode = 'provider' | 'recent' | 'jev';

const compactionModes = ['provider', 'recent', 'jev'] as const satisfies readonly CompactionMode[];

/** A limit per role of `createLLMOrchestrator`; a role left out keeps its default. */
export type RoleSteps = Partial<Record<OrchestratorRole, number>>;

/** A number of tokens per role of `createLLMOrchestrator`; a role left out keeps its default. */
export type RoleTokens = Partial<Record<OrchestratorRole, number>>;

/**
 * The provider, model and reasoning effort of each role of `createLLMOrchestrator` that `roles`
 * names; a role left out keeps the one its `provider` chooses.
 */
export type RoleModels = Partial<Record<OrchestratorRole, RoleModel>>;

export type { CacheLifetime };

/** The cache lifetime of each role of `createLLMOrchestrator` that it names, on Anthropic. */
export type RoleCacheLifetimes = Partial<Record<OrchestratorRole, CacheLifetime>>;

/** The consumer's agents, from `agentAsTool`, that each role of `createLLMOrchestrator` may call. */
export type RoleAgents = Partial<Record<OrchestratorRole, DelegationTool[]>>;

// The same three roles a command can be given to.
type OrchestratorRole = CommandRole;

// The executor reads, edits and checks, so it needs more calls than the roles that only read.
const defaultRoleSteps: Record<OrchestratorRole, number> = {
	planner: 65,
	executor: 80,
	reviewer: 65,
};

// Each role compacts at its model's threshold unless told otherwise.
const defaultRoleCompaction: Record<OrchestratorRole, number | undefined> = {
	planner: undefined,
	executor: undefined,
	reviewer: undefined,
};

/**
 * Each role's value of the option `name`, from one number for all of them or a number per role.
 * Each number is checked by whatever takes it.
 *
 * @throws {InvalidAgentConfigError} for a value that is neither, and for a role that does not
 * exist, which is a typo that would otherwise leave that role on its default without a word.
 */
function perRole<T extends number | undefined>(
	name: string,
	value: unknown,
	defaults: Record<OrchestratorRole, T>,
	{ unit, example }: { unit: string; example: string },
): Record<OrchestratorRole, T | number> {
	if (value === undefined) return defaults;
	if (typeof value === 'number') return { planner: value, executor: value, reviewer: value };
	// Untyped input, such as the CLI's configuration file, can hold `null` or a list here.
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		throw new InvalidAgentConfigError(
			`${name} must be a number or an object of ${unit} per role, such as ${example}`,
		);
	}
	// Own keys only: `in` would take an inherited name, such as `toString`, for a role.
	const unknown = Object.keys(value).filter(role => !Object.hasOwn(defaults, role));
	if (unknown.length > 0) {
		throw new InvalidAgentConfigError(
			`${name} names roles that do not exist: ${unknown.join(', ')}; expected planner, executor or reviewer`,
		);
	}
	// A role given as `undefined`, which untyped input can do, keeps its default.
	const given = Object.entries(value as Record<string, unknown>).filter(
		([, each]) => each !== undefined,
	);
	return { ...defaults, ...Object.fromEntries(given) };
}

/**
 * `base` with each role `given` names in its place. The model and the effort are checked by the
 * role's client, which refuses one its provider does not support.
 *
 * @throws {InvalidAgentConfigError} for a value that is not an object of roles, a role that does
 * not exist, or one without a known provider, a model and an effort.
 */
function withRoleModels(
	base: Record<OrchestratorRole, Role>,
	given: unknown,
): Record<OrchestratorRole, Role> {
	if (given === undefined) return base;
	const example =
		'{ "reviewer": { "provider": "anthropic", "model": "sonnet", "reasoningEffort": "high" } }';
	// Untyped input, such as a configuration file, can hold anything here.
	if (typeof given !== 'object' || given === null || Array.isArray(given)) {
		throw new InvalidAgentConfigError(`roles must be an object of roles, such as ${example}`);
	}
	const chosen = { ...base };
	for (const [role, value] of Object.entries(given as Record<string, unknown>)) {
		// `in` would accept names every object inherits, such as `constructor`.
		if (!Object.hasOwn(base, role)) {
			throw new InvalidAgentConfigError(
				`roles names a role that does not exist: ${role}; expected planner, executor or reviewer`,
			);
		}
		// A role given as `undefined`, which untyped input can do, keeps its own.
		if (value === undefined) continue;
		const { provider, model, reasoningEffort } = (
			typeof value === 'object' && value !== null ? value : {}
		) as Record<string, unknown>;
		if (
			typeof provider !== 'string' ||
			!isAgentProvider(provider) ||
			typeof model !== 'string' ||
			typeof reasoningEffort !== 'string'
		) {
			throw new InvalidAgentConfigError(
				`roles.${role} needs a provider, anthropic or openai, a model and a reasoningEffort, such as ${example}`,
			);
		}
		chosen[role as OrchestratorRole] = {
			provider,
			model: model as AgentModel,
			reasoningEffort: reasoningEffort as ReasoningEffort,
		};
	}
	return chosen;
}

/**
 * Each role's cache lifetime, `undefined` for one left out. The lifetime itself is checked by
 * the role's client, and a role on OpenAI given one is refused when it is built.
 *
 * @throws {InvalidAgentConfigError} for a value that is not an object of roles, or a role that
 * does not exist.
 */
function roleCacheLifetimes(given: unknown): Record<OrchestratorRole, CacheLifetime | undefined> {
	const none = { planner: undefined, executor: undefined, reviewer: undefined };
	if (given === undefined) return none;
	// Untyped input, such as a configuration file, can hold anything here.
	if (typeof given !== 'object' || given === null || Array.isArray(given)) {
		throw new InvalidAgentConfigError(
			'cacheLifetime must be an object of lifetimes per role, such as { "reviewer": "1h" }',
		);
	}
	const unknown = Object.keys(given).filter(role => !Object.hasOwn(none, role));
	if (unknown.length > 0) {
		throw new InvalidAgentConfigError(
			`cacheLifetime names roles that do not exist: ${unknown.join(', ')}; expected planner, executor or reviewer`,
		);
	}
	return { ...none, ...(given as Partial<Record<OrchestratorRole, CacheLifetime>>) };
}

export interface CreateLLMOrchestratorOptions extends CreateOrchestratorOptions {
	/**
	 * The folders the agents work on. The executor changes files only in a `write` root, every
	 * change recorded in the workspace's history. Defaults to the current working directory,
	 * read only.
	 */
	workspace?: WorkspaceOptions;
	/**
	 * The provider, model and reasoning effort of each role it names, over the ones `provider`
	 * chooses: `{ reviewer: { provider: 'anthropic', model: 'opus', reasoningEffort: 'high' } }`
	 * keeps the planner and the executor of `provider` and reviews on Opus. The explorers a role
	 * sends follow its provider, and the committer the executor's, on that provider's cheaper
	 * model, as they do by default; the summary of what the user undid comes from the planner's
	 * provider for every role. A model or effort the provider does not support is refused when
	 * the role is built.
	 */
	roles?: RoleModels;
	/**
	 * How long Anthropic keeps the cached prompt of each role it names, as
	 * `CreateLLMAgentOptions.cacheLifetime`: `{ reviewer: '1h' }` keeps the reviewer's for an hour,
	 * across the time it waits for the executor. A role left out, the explorers and the committer
	 * keep five minutes. A role on OpenAI given one is refused.
	 */
	cacheLifetime?: RoleCacheLifetimes;
	/**
	 * How many calls to the model one run of each role may make: one number for every role, or a
	 * number per role. Defaults to 80 for the executor and 65 for the planner and the reviewer,
	 * with no upper bound. A run that asks for exactly the same tool calls 5 times in a row fails
	 * before its limit.
	 */
	maxSteps?: number | RoleSteps;
	/**
	 * The tokens of context at which each role's provider compacts it, as
	 * `CreateLLMAgentOptions.compactAt`: one number for every role, or a number per role. A role
	 * left out compacts at its model's threshold, as do the explorers. `false` turns compaction
	 * off for every role.
	 */
	compactAt?: number | false | RoleTokens;
	/** Who compacts every agent's context, as `CreateLLMAgentOptions.compaction`. */
	compaction?: CompactionMode;
	/**
	 * Commands the roles may run, such as the project's tests, through `runCommand`. Each goes to
	 * the roles its `roles` names, the executor by default. See `createFileTools`. Each needs a
	 * `write` root to run in.
	 */
	commands?: Commands;
	/**
	 * A program the executor's edits run on each file they create or change, such as the
	 * project's formatter. See `createFileTools`. It needs a `write` root to run in.
	 */
	formatter?: Formatter;
	/**
	 * A summary of what the user undid, from the planner's provider's cheap model, for every
	 * role. See `CreateLLMAgentOptions.summarizeUndone`. Defaults to `true`.
	 */
	summarizeUndone?: boolean;
	/**
	 * Receives what the model saw in each run of each role and each explorer, once the run
	 * ended, for debugging. Each transcript names its role. See `Transcript`.
	 */
	onTranscript?: TranscriptCallback;
	/**
	 * Gives the executor `removeWorktree`, which removes a worktree of the repository the first
	 * root is in when the user asks. See `createFileTools`.
	 */
	removeWorktree?: boolean;
	/**
	 * The consumer's agents, from `agentAsTool`, that each role may hand a task to, beside its own
	 * tools: the planner and the reviewer keep their explorers. An agent never writes more than
	 * the role that calls it, so only the executor's may write, within the `write` roots.
	 */
	agents?: RoleAgents;
	/**
	 * Commits what an approved run changed without asking. Without it, the run asks the user
	 * through its `ask`, when `commitQuestion` says, and a run with no `ask` commits nothing. The
	 * harness makes the commit with `git commit --only`, so what else is staged stays staged and
	 * git's hooks run, and the committer, on the executor's provider's cheaper model, writes its
	 * message. See `AgentResponse.commits`. Not supported on Windows yet. Defaults to `false`.
	 */
	autoCommit?: boolean;
	/**
	 * When the user is asked about committing: once the last phase is approved, after each
	 * phase, or with the plan, where the user chooses how. See `CommitQuestion`. Defaults to
	 * `'end'`, one commit with everything.
	 */
	commitQuestion?: CommitQuestion;
	/**
	 * The configured commands each phase must pass, such as `[{ command: 'test' }]`, each with the
	 * values of its parameters; a parameter left out is not given. Before each review, and again
	 * after the review before a commit or the end of the run, and as an unfinished run ends, the
	 * harness itself runs, with no model, each one that never ran or ran on
	 * files that changed since, and a phase whose checks do not pass goes back to the executor
	 * with their output, as a rejection. Each names one of `commands`, and they run in a `write`
	 * root. The harness's runs ask no approver, whatever `autoApprove` says: listing a command
	 * here approves its runs. See `AgentResponse.verification`.
	 */
	requiredChecks?: RequiredCheck[];
	/**
	 * How far a run goes before it ends unfinished, each a positive integer: rejections of a phase
	 * in a row before it goes to the planner (2), times a phase may go to the planner (2), phases
	 * a plan may hold (50), and the user's corrections of the plan (3).
	 */
	limits?: Partial<PhaseLimits>;
	/**
	 * A snapshot the orchestrator's `snapshot()` took once a run ended, parsed from the JSON it
	 * was stored as, to go on from: each role continues its conversation, in the orchestrator's
	 * session, following the workspace's history from where it last looked, as `createLLMAgent`'s
	 * `restore` does for one agent. Every option, the roles' prompts, models and tools, is this
	 * call's. Checked whole before the workspace is opened or any agent is built.
	 */
	restore?: SessionSnapshot;
}

const defaultLLMAgentModels = {
	anthropic: 'sonnet',
	openai: 'gpt-6-luna',
} as const satisfies Record<AgentProvider, AgentModel>;

// The tokens of context at which each model compacts by default, the small ones sooner. The
// margins are wide on purpose: compacting at 64k cleared file reads the executor then read again.
const compactionThresholds: Record<ClaudeLLMModel | OpenAIModel, number> = {
	opus: 450_000,
	fable: 450_000,
	sonnet: 450_000,
	haiku: 125_000,
	// Below its long-prompt price, 2 times the input and 1.5 times the output past 272,000 tokens
	// of prompt, with room for the call that passes it.
	'gpt-6.2-sol': 250_000,
	// As GPT-5.6 Luna's, so an executor moved to it compacts as before and the two compare.
	'gpt-6-luna': 125_000,
	'gpt-6-astra': 450_000,
	'gpt-5.6-sol': 450_000,
	'gpt-5.6-terra': 450_000,
	'gpt-5.6-luna': 125_000,
};

/**
 * The compactor `mode` names for an agent on `model`: at `compactAt`, at the model's threshold
 * without it, or off with `false`, when only a context that no longer fits is compacted.
 *
 * @throws {InvalidAgentConfigError} for a mode that does not exist, from untyped input.
 */
function compactorFor(
	model: AgentModel,
	compactAt: number | false | undefined,
	mode: CompactionMode = 'provider',
): Compactor {
	// Checked whatever it is, as untyped input can hold anything here.
	if (typeof mode !== 'string' || !isOneOf(compactionModes, mode)) {
		throw new InvalidAgentConfigError(
			`compaction must be one of: ${compactionModes.join(', ')}; got ${String(mode)}`,
		);
	}
	// A model with no threshold was already refused by its client.
	const at =
		compactAt === false
			? undefined
			: (compactAt ?? (compactionThresholds as Partial<Record<string, number>>)[model]);
	switch (mode) {
		case 'provider':
			return { by: 'provider', at };
		case 'recent':
			return { by: 'harness', at, keptSteps: recentKeptSteps };
		case 'jev':
			return { by: 'harness', at, keptSteps: recentKeptSteps, triage: new JevContextTriage() };
	}
}

function defaultModelOf(provider: AgentProvider): AgentModel {
	switch (provider) {
		case 'anthropic':
		case 'openai':
			return defaultLLMAgentModels[provider];
		default:
			// Reachable from untyped input.
			throw unknownProvider(provider);
	}
}

function unknownProvider(provider: never): InvalidAgentConfigError {
	return new InvalidAgentConfigError(
		`"${String(provider)}" is not an agent provider; expected one of: ${agentProviders.join(', ')}`,
	);
}

function llmClientFor(
	provider: AgentProvider,
	{
		model,
		reasoningEffort,
		cacheLifetime,
		systemPrompt,
		logger,
	}: {
		model: AgentModel;
		reasoningEffort?: ReasoningEffort;
		cacheLifetime?: CacheLifetime | undefined;
		systemPrompt: string;
		logger: ILogger;
	},
): LLMClient {
	switch (provider) {
		case 'anthropic':
			return new ClaudeLLMClient({
				model,
				reasoningEffort,
				...(cacheLifetime === undefined ? {} : { cacheLifetime }),
				systemPrompt,
				logger,
			});
		case 'openai':
			// What OpenAI offers for a longer retention is not settled; see #185.
			if (cacheLifetime !== undefined) {
				throw new InvalidAgentConfigError(
					'cacheLifetime is only for Anthropic: OpenAI keeps its cache as it chooses',
				);
			}
			return new OpenAILLMClient({
				model,
				reasoningEffort,
				systemPrompt,
				logger,
			});
		default:
			// Reachable from untyped input.
			throw unknownProvider(provider);
	}
}

/**
 * The roles of `createLLMOrchestrator` without a provider: GPT-6.2 Sol plans, GPT-6 Luna executes
 * and Claude Sonnet 5.5 reviews. The Agent SDKs run neither OpenAI model, so the SDK orchestrator
 * keeps its own default mix. On the evals, GPT-6.2 Sol planning and Sonnet reviewing cost 41% to
 * 70% less than the earlier mix (GPT-5.6 Sol, GPT-5.6 Luna and Opus) on every task, and kept its
 * quality once the roles were told to fix the defect a failing check points at; GPT-6 Luna in
 * place of GPT-5.6 Luna changed neither the quality nor, but on `complex`, the cost.
 */
const llmDefaultRoles = {
	planner: { provider: 'openai', model: 'gpt-6.2-sol', reasoningEffort: 'high' },
	executor: { provider: 'openai', model: 'gpt-6-luna', reasoningEffort: 'xhigh' },
	reviewer: { provider: 'anthropic', model: 'sonnet', reasoningEffort: 'high' },
} as const satisfies Record<'planner' | 'executor' | 'reviewer', Role>;

/**
 * The roles of `createLLMOrchestrator` for `provider`, or its own default mix without one.
 *
 * @throws {InvalidAgentConfigError} for an unknown provider.
 */
export function llmOrchestratorRolesFor(
	provider: AgentProvider | undefined,
): Record<'planner' | 'executor' | 'reviewer', Role> {
	return provider === undefined ? llmDefaultRoles : orchestratorRolesFor(provider);
}

/** The provider's cheap model, for the summary of what was undone. */
function summarizerFor(provider: AgentProvider, logger: ILogger): LLMClient {
	return provider === 'anthropic'
		? new ClaudeLLMClient({ model: 'haiku', reasoningEffort: 'high', systemPrompt: '', logger })
		: new OpenAILLMClient({
				model: 'gpt-6-luna',
				reasoningEffort: 'high',
				systemPrompt: '',
				logger,
			});
}

/**
 * The workspace's history, opened on first use, so a factory that builds an agent stays
 * synchronous. Every agent and every file tool of one workspace reads the same files on disk.
 */
function historyOf(workspace: WorkspaceOptions, logger: ILogger): HistoryReader {
	// Checked now: an agent with no root to follow is a setup error, not a first-run one.
	if (workspace.roots.length === 0) {
		throw new InvalidAgentConfigError('A workspace needs at least one root');
	}
	let store: Promise<RecoveryStore> | undefined;
	const open = () => {
		store ??= stateDirectoryOf(workspace)
			.then(directory => openStore(workspace, directory, logger))
			.catch((error: unknown) => {
				// Not kept: the next run tries again, as one whose disk was full for a moment.
				store = undefined;
				throw error;
			});
		return store;
	};
	return {
		listRuns: async () => (await open()).listRuns(),
		listRevisions: async () => (await open()).listRevisions(),
		readRun: async runId => (await open()).readRun(runId),
		get workspaceId() {
			return open().then(store => store.workspaceId);
		},
	};
}

/**
 * What the model is told about the workspace after its instructions: the roots, which it may
 * change, and how to name a file. A host path in an error sends the model looking for it, so
 * the real root is given here once.
 */
function workspaceGuidance(roots: WorkspaceRoot[]): string {
	const [first, ...others] = roots.map(root => ({ ...root, path: resolve(root.path) }));
	if (!first) return '';
	const described = [first, ...others].map(
		({ path, access }) => `- ${path}${access === 'write' ? '' : ' (read only)'}`,
	);
	return [
		'The workspace:',
		...described,
		`Name a file by its path relative to ${first.path}, such as src/index.ts, and a file in another folder of the workspace by its full path. Read a file before you change it.`,
	].join('\n');
}

function withGuidance(systemPrompt: string, guidance: string): string {
	return guidance === '' ? systemPrompt : `${systemPrompt}\n\n${guidance}`;
}

/** An `LLMAgent` on `provider`, wrapped in the harness's retry policy. */
function buildLLMAgent(
	provider: AgentProvider,
	{
		model,
		reasoningEffort,
		cacheLifetime,
		systemPrompt,
		tools,
		history,
		summarizer,
		maxSteps,
		compactAt,
		compaction,
		autoApprove,
		logger,
		onTranscript,
		writeRoots,
		restore,
	}: {
		model?: AgentModel;
		reasoningEffort?: ReasoningEffort;
		cacheLifetime?: CacheLifetime | undefined;
		systemPrompt: string;
		tools: AgentTool[];
		history?: HistoryReader;
		summarizer?: LLMClient;
		maxSteps?: number;
		/** See `CreateLLMAgentOptions.compactAt`. */
		compactAt?: number | false | undefined;
		compaction?: CompactionMode | undefined;
		autoApprove?: boolean;
		logger: ILogger;
		onTranscript?: TranscriptCallback | undefined;
		/** See `LLMAgent`: where an agent it delegates to may write. */
		writeRoots?: readonly string[];
		/** What a snapshot held, already read and checked. */
		restore?: RestoredConversation;
	},
): ConversationAgent {
	const chosen = model ?? defaultModelOf(provider);
	const llmClient = llmClientFor(provider, {
		model: chosen,
		reasoningEffort,
		cacheLifetime,
		systemPrompt,
		logger,
	});
	const inner = new LLMAgent({
		llmClient,
		tools,
		autoApprove,
		logger,
		...(history ? { history } : {}),
		...(summarizer ? { summarizer } : {}),
		...(maxSteps === undefined ? {} : { maxSteps }),
		...(onTranscript ? { onTranscript } : {}),
		...(writeRoots ? { writeRoots } : {}),
		...(restore ? { restore } : {}),
		compactor: compactorFor(chosen, compactAt, compaction),
	});
	// LLMAgent records nothing from a failed call, so the original prompt is the whole story.
	return new SnapshotAgent(new RetryingAgent({ inner, logger, noteFailures: false }), inner);
}

/**
 * An agent wrapped in retry, whose snapshot is its engine's. Taken only while no run works on
 * it: between two attempts of one run the engine is idle, but the run is not over.
 */
class SnapshotAgent implements ConversationAgent {
	private readonly outer: RetryingAgent;
	private readonly inner: LLMAgent;
	private running = 0;

	constructor(outer: RetryingAgent, inner: LLMAgent) {
		this.outer = outer;
		this.inner = inner;
	}

	async run(prompt: string, options: RunOptions): Promise<AgentResponse> {
		this.running++;
		try {
			return await this.outer.run(prompt, options);
		} finally {
			this.running--;
		}
	}

	snapshot(): ConversationSnapshot {
		if (this.running > 0) throw snapshotInRun();
		return this.inner.snapshot();
	}
}

/**
 * Builds an agent whose conversation MiKode owns, on a provider's model API, already wrapped in
 * the harness's retry policy, and keeping the record of a run given `onRecord`. It needs the provider's API key and bills per token, where
 * `createAgent` uses the Agent SDK's login. Each tool judges the risk of each call; a
 * `destructive` one runs only when the run's `approve` allows it, or with `autoApprove`.
 *
 * The agent it returns can take a snapshot of its conversation between runs, which `restore`
 * goes on from in a fresh agent; see `ConversationSnapshot`.
 *
 * @throws {InvalidAgentConfigError} for an unknown provider, a model or reasoning effort its
 * client does not support, two tools that share a name, or a workspace given with no tools.
 * @throws {InvalidSnapshotError} for a `restore` that is not a whole, valid snapshot, and
 * `UnsupportedSnapshotVersionError`, one of them, for a version this release cannot restore.
 * @throws {UnrecoverableError} when the client cannot be set up, for example because
 * `OPENAI_API_KEY` is missing. The Anthropic SDK resolves credentials lazily, so a missing
 * `ANTHROPIC_API_KEY` fails the first run instead, with an `UnrecoverableError`.
 */
export function createLLMAgent(
	provider: AgentProvider,
	{
		model,
		reasoningEffort,
		cacheLifetime,
		systemPrompt,
		tools = [],
		workspace,
		summarizeUndone = true,
		maxSteps,
		compactAt,
		compaction,
		autoApprove,
		logger = new Logger(),
		onTranscript,
		restore,
	}: CreateLLMAgentOptions,
): ConversationAgent {
	// First, so a snapshot that cannot be restored fails before anything is built.
	const restored = restore === undefined ? undefined : readConversationSnapshot(restore);
	// Told where to work with nothing to work with, the model would only pretend: it writes its
	// tool calls as text, and the run returns them as its answer.
	if (workspace && tools.length === 0) {
		throw new InvalidAgentConfigError(
			'An agent given a workspace needs tools to work on it: pass those of createFileTools in `tools`',
		);
	}
	const agent = buildLLMAgent(provider, {
		model,
		reasoningEffort,
		cacheLifetime,
		systemPrompt: workspace
			? withGuidance(systemPrompt, workspaceGuidance(workspace.roots))
			: systemPrompt,
		// A file tool or a delegation tool is a harness tool under its public name.
		tools: tools as AgentTool[],
		...(workspace ? { history: historyOf(workspace, logger) } : {}),
		...(workspace && summarizeUndone ? { summarizer: summarizerFor(provider, logger) } : {}),
		maxSteps,
		compactAt,
		compaction,
		autoApprove,
		logger,
		onTranscript,
		// An agent it delegates to writes only where its workspace lets it.
		...(workspace ? { writeRoots: writeRootsOf(workspace.roots) } : {}),
		...(restored ? { restore: restored } : {}),
	});
	return new RecordingConversationAgent(agent, logger);
}

/**
 * The agent that keeps a run's record, around one that takes snapshots: the snapshot is still
 * the conversation's, and is refused while a run works on it, as the agent inside refuses it.
 */
class RecordingConversationAgent extends RecordingAgent implements ConversationAgent {
	private readonly conversation: ConversationAgent;

	constructor(conversation: ConversationAgent, logger: ILogger) {
		super({ inner: conversation, logger });
		this.conversation = conversation;
	}

	snapshot(): ConversationSnapshot {
		return this.conversation.snapshot();
	}
}

/**
 * The agent that keeps a run's record, around the orchestrator that takes a session's snapshot:
 * the snapshot is still the session's, and is refused while a run works on it.
 */
class RecordingSessionAgent extends RecordingAgent implements SessionAgent {
	private readonly sessionAgent: SessionSnapshotAgent;

	constructor(sessionAgent: SessionSnapshotAgent, logger: ILogger) {
		super({ inner: sessionAgent, logger });
		this.sessionAgent = sessionAgent;
	}

	snapshot(): SessionSnapshot {
		return this.sessionAgent.snapshot();
	}

	/** The roles, as the factory built them. */
	get roles(): Readonly<Record<OrchestratorRole, Agent>> {
		return this.sessionAgent.roles;
	}
}

/**
 * The planner, executor and reviewer of an orchestrator `createLLMOrchestrator` built, each as it
 * built it: its model, its instructions and its tools. Not public API: `evals/` runs one role
 * alone with it, exactly as a run would.
 *
 * @throws {InvalidAgentConfigError} for an agent `createLLMOrchestrator` did not build.
 */
export function orchestratorRolesOf(
	orchestrator: SessionAgent,
): Readonly<Record<OrchestratorRole, Agent>> {
	if (!(orchestrator instanceof RecordingSessionAgent)) {
		throw new InvalidAgentConfigError(
			'Only an orchestrator of createLLMOrchestrator has its roles',
		);
	}
	return orchestrator.roles;
}

function writeRootsOf(roots: readonly WorkspaceRoot[]): string[] {
	return roots.filter(({ access }) => access === 'write').map(({ path }) => path);
}

/**
 * The file tools for an agent from `createLLMAgent` on `provider`, over `workspace`, in the
 * provider's own format:
 *
 * - OpenAI: `listFiles`, `searchText`, `readFile`, `readFiles` and its native `apply_patch`;
 * - Anthropic: `listFiles`, `searchText`, its native text editor, whose `view` reads, and
 *   `delete_file`.
 *
 * Every one goes through the workspace's access policy: a path outside the roots, a secret,
 * a file `.gitignore` excludes or the harness protects is refused. A change is made only in a
 * `write` root, only from a version the agent read, and is recorded in the workspace's history,
 * so it can be undone. Without a `write` root the tools only read. Give the agent the same
 * `workspace`, so it follows what the history undoes.
 *
 * With `commands`, they include `runCommand`, which runs one of them by name, with only the
 * parameters it declares and never through a shell. Each run asks the approver, showing the
 * program exactly as it will run, and gets a small environment without the provider keys. The
 * files of the `write` roots are captured before it and compared after, so what it changed is
 * in the history too. It is trusted execution, not a sandbox: a command can reach whatever
 * this user can. Not supported on Windows yet.
 *
 * With `formatter`, every file an edit creates or changes is formatted right after, its path
 * the formatter's last argument. The edit shows the lines the formatter rewrote, and the model
 * reads a file it rewrote again before editing it. Like a command it runs without a shell, in a small environment, and what it changes in that file is
 * in the history. When it fails, the file stays as the edit wrote it, and the model is told
 * why. Not supported on Windows yet.
 *
 * With `removeWorktree`, they include `removeWorktree`, which removes a git worktree of the
 * repository the first root is in, when the user asks: its folder and every file in it, never
 * its branch. Each call asks the approver, whose request's `worktree` says what is lost:
 * changes no commit has, and the commits only a detached HEAD holds. It refuses the main folder
 * and a worktree the agent works in. See `createWorktree`.
 *
 * @throws {InvalidAgentConfigError} for an unknown provider, a workspace with no root, or an
 * invalid command or formatter, including one whose `cwd` is not in a `write` root, or any on
 * Windows, or `removeWorktree` with a first root in no git repository.
 * @throws {UnrecoverableError} when no program can read the first root.
 */
export async function createFileTools(
	provider: AgentProvider,
	workspace: WorkspaceOptions,
	{
		logger = new Logger(),
		commands,
		formatter,
		removeWorktree = false,
	}: {
		logger?: ILogger;
		commands?: Commands;
		formatter?: Formatter;
		removeWorktree?: boolean;
	} = {},
): Promise<FileTool[]> {
	// Reachable from untyped input.
	if (!isAgentProvider(provider)) throw unknownProvider(provider);
	if (commands !== undefined) validateCommands(commands);
	if (formatter !== undefined) validateFormatter(formatter);
	const opened = await openWorkspace(workspace, logger, formatter ? { formatter } : {});
	return (await executorTools(provider, opened, commands, removeWorktree)) as unknown as FileTool[];
}

/** The executor's file tools, `runCommand` when there are commands, and `removeWorktree`. */
async function executorTools(
	provider: AgentProvider,
	workspace: OpenedWorkspace,
	commands: Commands | undefined,
	removeWorktree: boolean,
): Promise<AgentTool[]> {
	const tools = fileToolsFor(provider, workspace);
	if (removeWorktree) tools.push(await removeWorktreeToolFor(workspace));
	// Every command may belong to other roles, leaving none for this one.
	if (commands === undefined || Object.keys(commands).length === 0) return tools;
	return [...tools, await commandToolFor(workspace, commands)];
}

/** `removeWorktree` over the repository of the first root, which must be in one. */
async function removeWorktreeToolFor({
	base,
	roots,
	stateDirectory,
}: OpenedWorkspace): Promise<AgentTool> {
	// Checked now: a tool that could never work is a setup error, not a first-call one.
	await listWorktrees(base).catch((error: unknown) => {
		throw new InvalidAgentConfigError(
			`removeWorktree needs a first root in a git repository, and git 2.36 or later; with ${base}, ${error instanceof Error ? error.message : String(error)}`,
		);
	});
	return createRemoveWorktreeTool({ base, roots, stateDirectory });
}

/**
 * Each role's agents from `agentAsTool`, as the harness's tools.
 *
 * @throws {InvalidAgentConfigError} for a role that does not exist, or a role's agents that are
 * not a list.
 */
function roleAgents(agents: unknown): Record<OrchestratorRole, AgentTool[]> {
	// Untyped input, such as the CLI's configuration file, can hold anything here.
	if (typeof agents !== 'object' || agents === null || Array.isArray(agents)) {
		throw new InvalidAgentConfigError(
			'agents must be an object of agentAsTool tools per role, such as { executor: [committer] }',
		);
	}
	const byRole: Record<OrchestratorRole, AgentTool[]> = { planner: [], executor: [], reviewer: [] };
	for (const [role, tools] of Object.entries(agents)) {
		if (!Object.hasOwn(byRole, role)) {
			throw new InvalidAgentConfigError(
				`agents names "${role}", which is not a role; expected one of: ${Object.keys(byRole).join(', ')}`,
			);
		}
		if (tools === undefined) continue;
		if (!Array.isArray(tools)) {
			throw new InvalidAgentConfigError(`agents.${role} must be a list of agentAsTool tools`);
		}
		// A delegation tool is a harness tool under its public name.
		byRole[role as OrchestratorRole] = tools as AgentTool[];
	}
	return byRole;
}

/** What an explorer finds and reads with: no edits, no changes, no commands. */
function explorerTools({ read, policy }: OpenedWorkspace): AgentTool[] {
	const finding = createWorkspaceTools(read).filter(
		tool => tool.name !== 'readFile' && tool.name !== 'readFiles',
	);
	return [...finding, createTrackedReadFile(policy), createTrackedReadFiles(policy)];
}

/**
 * What the planner and the reviewer read with: no edits, the current task's changes, `explore`
 * with `explorer`, and the commands given to their role.
 */
async function readingTools(
	workspace: OpenedWorkspace,
	role: CommandRole,
	commands: Commands | undefined,
	explorer: () => Agent,
): Promise<AgentTool[]> {
	const { policy, store } = workspace;
	const tools = [
		...explorerTools(workspace),
		createShowChangesTool({ store, policy }),
		createExploreTool(explorer),
	];
	const own = commands && commandsFor(commands, role);
	if (!own || Object.keys(own).length === 0) return tools;
	return [...tools, await commandToolFor(workspace, own)];
}

const batching =
	'When you know you need several files, or several searches, ask for all of them in one answer rather than one at a time: each answer is a step, and steps are limited.';

// For the roles that have `readFiles`, which the executor on Claude does not.
const batchingReads =
	'When you know you need several files, or several ranges, read them in one readFiles call, and ask for several searches in one answer, rather than one at a time: each answer is a step, and steps are limited.';

// The explorers find and the role reads, as a reader asks a librarian where a book is and then
// reads it: their reports are where to look, not a summary to work from.
const exploring =
	'To find where something is in the repository, ask explorers instead of searching yourself: send `explore` the independent questions you have in one call. They work in the background while you go on, and each one answers, once it finishes, with the files and line ranges that hold what you asked. Then read those ranges yourself, all of them in one readFiles call.';

// Each provider's cheaper model, which only finds and reads.
const explorerRoles = {
	anthropic: { model: 'haiku', reasoningEffort: 'medium' },
	openai: { model: 'gpt-6-luna', reasoningEffort: 'medium' },
} as const satisfies Record<AgentProvider, { model: AgentModel; reasoningEffort: ReasoningEffort }>;

const explorerSteps = 30;

// It answers with a message and calls no tool: one step, and room for a retry.
const committerSteps = 3;

const explorerInstructions = `You find things in a repository for another agent, which is planning or reviewing a change and asked you one question, as a reader asks a librarian where a book is. Find where the answer is with listFiles, searchText, readFile and readFiles, reading only what you need to be sure. Answer with where it is: each file and the line ranges that matter, and in a sentence what each range holds and why it answers the question. The other agent reads those ranges itself, so do not copy code beyond a line that marks a place. Say what you looked for and could not find. Do not propose changes or a plan. ${batchingReads}`;

// How each role finds its way, sent after the workspace's roots, so it stays short. Only the
// planner learns the repository; the executor and the reviewer work from its plan, so a plan
// that leaves them guessing is the planner's to fix, not theirs to make up for.
const repositoryGuidance: Record<CommandRole, string> = {
	planner: `Start with AGENTS.md, which says where the architecture and the decisions are, and read only the parts your task needs. Name in the plan every file to change and what to change in it, so the executor needs nothing else. ${exploring} ${batchingReads}`,
	executor: `Work from the plan: read the files it names, and only what you need to change them. Do not study the repository's architecture or decisions; the plan already applied them. ${batching}`,
	reviewer: `Work from the plan and the changes: read what they touch, and only what you need to judge them. ${exploring} ${batchingReads}`,
};

/**
 * Builds the planner → executor → reviewer workflow in phases, with every role on the model
 * APIs, each holding its role's instructions, or `systemPrompts`, as its system prompt, followed
 * by the workspace's roots.
 *
 * - The planner plans the task in phases, at most 50, which the user approves through `ask`
 *   when the run has one: `Approve` carries them out, `Stop` ends the run with nothing done, and
 *   any other answer is a correction the planner plans again with, up to 3, after which such an
 *   answer ends the run with nothing done. With `commitQuestion: 'plan'`, the approval also
 *   says when to commit.
 * - Each phase goes to the executor, which gets the plan, never the request, then through the
 *   `requiredChecks`, then to the reviewer, with the phase's own diff. A rejection, or a check
 *   that does not pass, goes back to the executor with its feedback, and the second in a row to
 *   the planner, which replaces what is left of the plan, as it does when the executor or the
 *   reviewer says the plan is wrong. A phase that went to the planner twice ends the run
 *   unfinished: it returns and says why. The `limits` change these numbers.
 * - Once the reviewer approves the last phase, or one a commit follows, the checks run again,
 *   and what the reviewer approved is committed at the end, or after each phase; see
 *   `autoCommit` and `commitQuestion`.
 * - Every prompt says how to answer, in JSON, so a role's own `systemPrompts` need not.
 * - The `AgentResponse` reports each phase, the last checks and every commit, in `phases`,
 *   `verification` and `commits`.
 *
 * - The planner and the reviewer read: `listFiles`, `searchText`, `readFile`, `readFiles`, `showChanges`,
 *   the current task's changes as far as each may read them, and `explore`, which sends up to 4
 *   read-only explorers at once on the role's provider's cheaper model, each a new agent that
 *   starts from its question and works in the background while the role goes on.
 * - The executor gets its provider's file tools (see `createFileTools`), and changes files only
 *   in a `write` root; `autoApprove` reaches only it.
 * - Each role has its own step limit: `maxSteps`, 80 for the executor and 65 for the others by
 *   default.
 * - Each role gets `runCommand` with the `commands` whose `roles` name it, the executor by
 *   default. A command asks the approver in any role, and its files are captured around it.
 * - When the executor has a command, it is told to finish only once the tests and checks pass,
 *   or to say which fail, and the reviewer takes from its response whether they pass. Without
 *   one, both are told the tests were not run, and the reviewer judges from the code whether
 *   they would pass.
 *
 * One run of the orchestrator is one run of the workspace's history, every phase and retry
 * included, and its `AgentResponse` names it. Each role keeps its agent, and its conversation,
 * across the orchestrator's runs. Every role follows what the user undoes.
 * Asynchronous because opening the workspace is.
 *
 * @throws {InvalidAgentConfigError} for an unknown provider, a workspace with no root, an
 * invalid `limits` or `commitQuestion`, `commitQuestion: 'plan'` with `autoCommit`, or
 * `requiredChecks` with no `commands`.
 * @throws {UnrecoverableError} when a role cannot be set up, for example because
 * `OPENAI_API_KEY` is missing, or when no program can read the repository.
 */
export async function createLLMOrchestrator({
	provider,
	autoApprove,
	systemPrompts = {},
	workspace = { roots: [{ path: process.cwd(), access: 'read' }] },
	maxSteps,
	compactAt,
	compaction: compactionMode,
	commands,
	formatter,
	summarizeUndone = true,
	logger = new Logger(),
	onTranscript,
	removeWorktree = false,
	agents = {},
	autoCommit = false,
	commitQuestion,
	requiredChecks,
	limits,
	restore,
	roles: roleModels,
	cacheLifetime,
}: CreateLLMOrchestratorOptions = {}): Promise<SessionAgent> {
	// First, so a snapshot that cannot be restored fails before anything is opened or built.
	const restored = restore === undefined ? undefined : readSessionSnapshot(restore);
	// Its commit stops the hooks it runs as a command is stopped, which Windows cannot do.
	const canCommit = process.platform !== 'win32';
	if (autoCommit && !canCommit) {
		throw new InvalidAgentConfigError('autoCommit is not supported on Windows yet');
	}
	const roles = withRoleModels(llmOrchestratorRolesFor(provider), roleModels);
	const lifetimes = roleCacheLifetimes(cacheLifetime);
	const agentsOf = roleAgents(agents);
	const steps = perRole('maxSteps', maxSteps, defaultRoleSteps, {
		unit: 'steps',
		example: '{ "executor": 120 }',
	});
	const compaction: Record<OrchestratorRole, number | false | undefined> =
		compactAt === false
			? { planner: false, executor: false, reviewer: false }
			: perRole('compactAt', compactAt, defaultRoleCompaction, {
					unit: 'tokens',
					example: '{ "executor": 200000 }',
				});
	if (formatter !== undefined) validateFormatter(formatter);
	const opened = await openWorkspace(workspace, logger, formatter ? { formatter } : {});
	const guidance = workspaceGuidance(workspace.roots);
	const summarizer = summarizeUndone ? summarizerFor(roles.planner.provider, logger) : undefined;
	const shared = {
		history: opened.store,
		...(summarizer ? { summarizer } : {}),
		compaction: compactionMode,
		logger,
	};
	// A caller's own prompt replaces our instructions and guidance, not the workspace: the model
	// needs the roots to name a file, as `createLLMAgent` gives them.
	const prompt = (role: CommandRole, own: string | undefined, instructions: string) =>
		own === undefined
			? withGuidance(instructions, `${guidance}\n${repositoryGuidance[role]}`)
			: withGuidance(own, guidance);
	// Each transcript names the agent it is of.
	const transcriptsOf = (agent: Transcript['agent']) =>
		onTranscript && ((transcript: Transcript) => onTranscript({ ...transcript, agent }));
	// Every command, checked once, before any role takes its share.
	if (commands !== undefined) validateCommands(commands);
	// A new explorer for each question, on the role's provider: it starts from the question alone.
	const explorerToolset = explorerTools(opened);
	const explorer = (provider: AgentProvider) => () =>
		buildLLMAgent(provider, {
			...explorerRoles[provider],
			systemPrompt: withGuidance(explorerInstructions, guidance),
			tools: explorerToolset,
			maxSteps: explorerSteps,
			compaction: compactionMode,
			logger,
			onTranscript: transcriptsOf('explorer'),
		});
	const reader = async (
		{ provider, model, reasoningEffort }: Role,
		role: CommandRole,
		systemPrompt: string,
	) =>
		buildLLMAgent(provider, {
			...(restored ? { restore: restored.roles[role] } : {}),
			model,
			reasoningEffort,
			cacheLifetime: lifetimes[role],
			systemPrompt,
			tools: [
				...(await readingTools(opened, role, commands, explorer(provider))),
				...agentsOf[role],
			],
			maxSteps: steps[role],
			compactAt: compaction[role],
			onTranscript: transcriptsOf(role),
			// It only reads, so the agents it calls only read too.
			writeRoots: [],
			...shared,
		});
	const { executor } = roles;
	const executorToolset = await executorTools(
		executor.provider,
		opened,
		commands && commandsFor(commands, 'executor'),
		removeWorktree,
	);
	// The executor and the reviewer are told whether the tests were run, which only an executor
	// with a command can do.
	const executorRuns = executorToolset.some(tool => tool.name === 'runCommand');
	const verifier = await verifierOf(requiredChecks, commands, opened);
	const session = restored?.session ?? newSession();
	const kept = {
		planner: await reader(
			roles.planner,
			'planner',
			prompt('planner', systemPrompts.planner, phasedPlannerInstructions),
		),
		executor: buildLLMAgent(executor.provider, {
			...(restored ? { restore: restored.roles.executor } : {}),
			model: executor.model,
			reasoningEffort: executor.reasoningEffort,
			cacheLifetime: lifetimes.executor,
			systemPrompt: prompt(
				'executor',
				systemPrompts.executor,
				executorRuns ? phasedExecutorInstructions : phasedExecutorInstructionsWithoutCommands,
			),
			tools: [...executorToolset, ...agentsOf.executor],
			maxSteps: steps.executor,
			compactAt: compaction.executor,
			autoApprove,
			onTranscript: transcriptsOf('executor'),
			writeRoots: writeRootsOf(workspace.roots),
			...shared,
		}),
		reviewer: await reader(
			roles.reviewer,
			'reviewer',
			prompt(
				'reviewer',
				systemPrompts.reviewer,
				executorRuns ? phasedReviewerInstructions : phasedReviewerInstructionsWithoutCommands,
			),
		),
	};

	const orchestrator = new PhasedOrchestrator({
		...kept,
		session,
		validators: {
			plan: planValidator,
			report: phaseReportValidator,
			review: phaseReviewValidator,
		},
		changes: new RecordedChangeLog({ store: opened.store, policy: opened.policy }),
		...(verifier ? { verifier } : {}),
		autoCommit,
		...(commitQuestion === undefined ? {} : { commitQuestion }),
		...(limits === undefined ? {} : { limits }),
		logger,
		// Only a workspace it may write can hold a run's changes to commit.
		...(opened.writable && canCommit
			? {
					committer: new GitCommitter({
						store: opened.store,
						writes: opened.writes,
						covered: opened.covered,
						policy: opened.policy,
						logger,
					}),
					createCommitter: () =>
						buildLLMAgent(executor.provider, {
							...explorerRoles[executor.provider],
							systemPrompt: committerInstructions,
							tools: [],
							maxSteps: committerSteps,
							compaction: compactionMode,
							logger,
							onTranscript: transcriptsOf('committer'),
						}),
				}
			: {}),
	});
	return new RecordingSessionAgent(new SessionSnapshotAgent(orchestrator, session, kept), logger);
}

/**
 * The orchestrator, whose snapshot is its roles' conversations at the end of a run. Its roles are
 * idle between two stages of a run, so it counts its own runs in progress.
 */
class SessionSnapshotAgent implements SessionAgent {
	private readonly orchestrator: Agent;
	private readonly session: Session;
	/** Its roles' agents, which keep their conversations across runs. */
	readonly roles: SessionSnapshotRoles;
	private running = 0;

	constructor(orchestrator: Agent, session: Session, roles: SessionSnapshotRoles) {
		this.orchestrator = orchestrator;
		this.session = { ...session };
		this.roles = roles;
	}

	async run(prompt: string, options: RunOptions): Promise<AgentResponse> {
		this.running++;
		try {
			return await this.orchestrator.run(prompt, options);
		} finally {
			this.running--;
		}
	}

	snapshot(): SessionSnapshot {
		if (this.running > 0) throw snapshotInRun();
		return {
			format: sessionFormat,
			version: 1,
			flow: 'llm-orchestrator',
			boundary: 'completed',
			session: { ...this.session },
			roles: {
				planner: this.roles.planner.snapshot(),
				executor: this.roles.executor.snapshot(),
				reviewer: this.roles.reviewer.snapshot(),
			},
		};
	}
}

type SessionSnapshotRoles = Record<OrchestratorRole, ConversationAgent>;

/**
 * What verifies the required checks, through a `runCommand` of its own over every command, so its
 * runs are recorded as a model's are; none for no check. The commands already have a `write`
 * root to run in, or opening the executor's tools refused them.
 *
 * @throws {InvalidAgentConfigError} for checks with no commands, or a check that names no command
 * or a value that does not fit it.
 */
async function verifierOf(
	checks: RequiredCheck[] | undefined,
	commands: Commands | undefined,
	opened: OpenedWorkspace,
): Promise<Verifier | undefined> {
	if (checks === undefined || checks.length === 0) return undefined;
	if (commands === undefined) {
		throw new InvalidAgentConfigError(
			'requiredChecks name commands, and no commands are configured',
		);
	}
	const { policy, writes, covered, base } = opened;
	const tool = await createCommandTool({
		commands,
		policy,
		writes,
		covered,
		base,
		logger: opened.logger,
	});
	return new CommandVerifier({ checks, commands, tool, writes });
}
