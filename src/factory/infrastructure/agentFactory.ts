import type { Agent } from '#src/agent/domain/agent';
import type { EffortByComplexity } from '#src/agent/domain/complexity';
import { RecordingAgent } from '#src/agent/domain/recordingAgent';
import { InvalidAgentConfigError } from '#src/shared/domain/errors';
import {
	ClaudeAgent,
	claudeModels,
	claudeReasoningEfforts,
} from '#src/engines/claude/infrastructure/model/claudeAgent';
import {
	CodexAgent,
	codexModels,
	codexReasoningEfforts,
} from '#src/engines/codex/infrastructure/model/codexAgent';
import { InstructedAgent } from '#src/orchestration/domain/model/instructedAgent';
import {
	executorInstructions,
	OrchestratorAgent,
	plannerInstructions,
	reviewerInstructions,
} from '#src/orchestration/domain/model/orchestratorAgent';
import { ReviewerDecisionValidator } from '#src/orchestration/infrastructure/model/reviewerDecisionValidator';
import { RetryingAgent } from '#src/retry/domain/model/retryingAgent';
import { isOneOf } from '#src/shared/domain/isOneOf';
import type { ILogger } from '#src/shared/domain/logger';
import { Logger } from '#src/shared/infrastructure/logger';
import {
	agentProviders,
	type AgentModel,
	type AgentProvider,
	type CreateOrchestratorOptions,
	type ReasoningEffort,
	type RoleModel,
} from './types.ts';

export function isAgentProvider(value: string): value is AgentProvider {
	return isOneOf(agentProviders, value);
}

/** The models each provider's Agent SDK accepts. */
export const agentModels = {
	anthropic: claudeModels,
	openai: codexModels,
} as const satisfies Readonly<Record<AgentProvider, readonly AgentModel[]>>;

/** The reasoning efforts each provider's Agent SDK accepts. */
export const agentReasoningEfforts = {
	anthropic: claudeReasoningEfforts,
	openai: codexReasoningEfforts,
} as const satisfies Readonly<Record<AgentProvider, readonly ReasoningEffort[]>>;

/** Narrows a model to one accepted by the selected provider's Agent SDK. */
export function isModelOf<Provider extends AgentProvider>(
	provider: Provider,
	value: string,
): value is (typeof agentModels)[Provider][number] {
	return isOneOf(agentModels[provider], value);
}

/** Narrows a reasoning effort to one accepted by the selected provider's Agent SDK. */
export function isReasoningEffortOf<Provider extends AgentProvider>(
	provider: Provider,
	value: string,
): value is (typeof agentReasoningEfforts)[Provider][number] {
	return isOneOf(agentReasoningEfforts[provider], value);
}

export interface CreateAgentOptions {
	/** Defaults to `'opus'` on Anthropic and `'gpt-5.6-sol'` on OpenAI. */
	model?: AgentModel;
	/** Defaults to `'high'`. */
	reasoningEffort?: ReasoningEffort;
	/**
	 * The reasoning effort for a task of each complexity, such as `{ trivial: 'low', very_complex:
	 * 'max' }`, for a run whose `RunOptions.complexity` says it; one left out keeps
	 * `reasoningEffort`. Inside a conversation the effort only rises, since changing it makes the
	 * provider cache the conversation again. A run without a complexity asks for
	 * `reasoningEffort`. Refused when it holds an effort the provider does not support, or lowers
	 * the effort as the complexity rises. Without it, every run has `reasoningEffort`.
	 */
	effortByComplexity?: EffortByComplexity<ReasoningEffort>;
	/** Maps to the provider's permission-bypass mode. Defaults to `false`. */
	autoApprove?: boolean;
	/**
	 * Lets the agent read files but not change them, whatever `autoApprove` says: Claude Code is
	 * offered only `Read`, `Glob` and `Grep`, and Codex runs in its read-only sandbox, where a
	 * command may still run but cannot write. Defaults to `false`.
	 *
	 * `{ root }` also holds a Claude agent to that folder, for one someone else wrote, such as a
	 * pull request's checkout. The agent works there and is refused anything whose real path is
	 * outside, and no settings, hooks, MCP servers, skills, `CLAUDE.md` or memory apply, the folder's or the
	 * user's. Everything in it can be read, `.git` included, so leave no credentials there. Refused
	 * on OpenAI, where a command may read anywhere.
	 */
	readOnly?: boolean | { root: string };
	/** Defaults to warnings on stderr. */
	logger?: ILogger;
}

const defaultModels = {
	anthropic: 'opus',
	openai: 'gpt-5.6-sol',
} as const satisfies Record<AgentProvider, AgentModel>;

/**
 * Builds the agent for a provider on its Agent SDK — Claude Code for Anthropic, Codex for
 * OpenAI — already wrapped in the harness's retry policy, and keeping the record of a run given
 * `onRecord`.
 *
 * @throws {InvalidAgentConfigError} for an unknown provider, or a model or reasoning effort
 * the provider does not support.
 * @throws {UnrecoverableError} when Codex cannot be set up, for example because its CLI binary
 * is missing.
 */
export function createAgent(
	provider: AgentProvider,
	{
		model,
		reasoningEffort,
		effortByComplexity,
		autoApprove,
		readOnly,
		logger = new Logger(),
	}: CreateAgentOptions = {},
): Agent {
	let engine: Agent;

	switch (provider) {
		case 'anthropic':
			engine = new ClaudeAgent({
				model: model ?? defaultModels.anthropic,
				reasoningEffort,
				effortByComplexity,
				autoApprove,
				readOnly,
				logger,
			});
			break;
		case 'openai':
			if (typeof readOnly === 'object') {
				throw new InvalidAgentConfigError(
					'Codex cannot be held to `readOnly.root`: its read-only sandbox lets a command read anywhere',
				);
			}
			engine = new CodexAgent({
				model: model ?? defaultModels.openai,
				reasoningEffort,
				effortByComplexity,
				autoApprove,
				readOnly,
				logger,
			});
			break;
		default: {
			// Reachable from untyped input that skipped `isAgentProvider`.
			const unknownProvider: never = provider;
			throw new InvalidAgentConfigError(
				`"${String(unknownProvider)}" is not an agent provider; expected one of: ${agentProviders.join(', ')}`,
			);
		}
	}

	return new RecordingAgent({ inner: new RetryingAgent({ inner: engine, logger }), logger });
}

export type Role = RoleModel;

// A stronger model plans and reviews; a cheaper one executes the plan. Every model and effort
// here is one both the Agent SDKs and the model APIs accept, so either path can run a role.
const orchestratorRoles = {
	default: {
		planner: { provider: 'openai', model: 'gpt-5.6-sol', reasoningEffort: 'high' },
		executor: { provider: 'openai', model: 'gpt-5.6-luna', reasoningEffort: 'xhigh' },
		reviewer: { provider: 'anthropic', model: 'opus', reasoningEffort: 'high' },
	},
	anthropic: {
		planner: { provider: 'anthropic', model: 'opus', reasoningEffort: 'high' },
		executor: { provider: 'anthropic', model: 'haiku', reasoningEffort: 'xhigh' },
		reviewer: { provider: 'anthropic', model: 'opus', reasoningEffort: 'high' },
	},
	openai: {
		planner: { provider: 'openai', model: 'gpt-5.6-sol', reasoningEffort: 'high' },
		executor: { provider: 'openai', model: 'gpt-5.6-luna', reasoningEffort: 'xhigh' },
		reviewer: { provider: 'openai', model: 'gpt-5.6-sol', reasoningEffort: 'high' },
	},
} as const satisfies Record<
	AgentProvider | 'default',
	Record<'planner' | 'executor' | 'reviewer', Role>
>;

/**
 * The roles for `provider`, or the default mix without one.
 *
 * @throws {InvalidAgentConfigError} for an unknown provider.
 */
export function orchestratorRolesFor(
	provider: AgentProvider | undefined,
): Record<'planner' | 'executor' | 'reviewer', Role> {
	if (provider !== undefined && !isAgentProvider(provider)) {
		throw new InvalidAgentConfigError(
			`"${String(provider)}" is not an agent provider; expected one of: ${agentProviders.join(', ')}`,
		);
	}

	return orchestratorRoles[provider ?? 'default'];
}

/**
 * `base` with each role `given` names in its place. The model and the effort are checked by the
 * role's client, which refuses one its provider does not support.
 *
 * @throws {InvalidAgentConfigError} for a value that is not an object of roles, a role that does
 * not exist, or one without a known provider, a model and an effort.
 */
export function withRoleModels(
	base: Record<'planner' | 'executor' | 'reviewer', Role>,
	given: unknown,
): Record<'planner' | 'executor' | 'reviewer', Role> {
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
		const { provider, model, reasoningEffort, effortByComplexity } = (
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
		chosen[role as 'planner' | 'executor' | 'reviewer'] = {
			provider,
			model: model as AgentModel,
			reasoningEffort: reasoningEffort as ReasoningEffort,
			...(effortByComplexity === undefined
				? {}
				: { effortByComplexity: effortByComplexity as RoleModel['effortByComplexity'] }),
		};
	}
	return chosen;
}

/**
 * Builds the planner → executor → reviewer workflow, each role an agent from `createAgent`.
 *
 * @throws {InvalidAgentConfigError} for an unknown provider, a `roles` that names a role that
 * does not exist or one without a known provider, a model and an effort, or a model or effort
 * a role's provider does not support.
 * @throws {UnrecoverableError} when an OpenAI role cannot be set up, for example because the
 * Codex CLI binary is missing.
 */
export function createOrchestrator({
	provider,
	roles: roleModels,
	autoApprove,
	systemPrompts = {},
	logger = new Logger(),
}: CreateOrchestratorOptions = {}): Agent {
	const roles = withRoleModels(orchestratorRolesFor(provider), roleModels);
	const agentFor = ({ provider, ...role }: Role, instructions: string) =>
		new InstructedAgent({
			inner: createAgent(provider, { ...role, autoApprove, logger }),
			instructions,
		});

	const orchestrator = new OrchestratorAgent({
		plannerAgent: agentFor(roles.planner, systemPrompts.planner ?? plannerInstructions),
		executorAgent: agentFor(roles.executor, systemPrompts.executor ?? executorInstructions),
		reviewerAgent: agentFor(roles.reviewer, systemPrompts.reviewer ?? reviewerInstructions),
		reviewerDecisionValidator: new ReviewerDecisionValidator(),
		logger,
	});
	return new RecordingAgent({ inner: orchestrator, logger });
}
