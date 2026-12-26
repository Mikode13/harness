import type {
	ClaudeModel,
	ClaudeReasoningEffort,
} from '#src/engines/claude/infrastructure/model/claudeAgent';
import type {
	CodexModel,
	CodexReasoningEffort,
} from '#src/engines/codex/infrastructure/model/codexAgent';
import type { OpenAIModel } from '#src/llm/infrastructure/openAILLMClient';
import type { EffortByComplexity } from '#src/agent/domain/complexity';
import type { ILogger } from '#src/shared/domain/logger';

/** Named after the company, not the product: one provider can be reached by an SDK or an API. */
export const agentProviders = ['anthropic', 'openai'] as const;
export type AgentProvider = (typeof agentProviders)[number];

/** Any provider's model. The agent the provider selects rejects one it does not support. */
export type AgentModel = ClaudeModel | CodexModel | OpenAIModel;
/** Any provider's reasoning effort. The agent the provider selects rejects one it does not support. */
export type ReasoningEffort = ClaudeReasoningEffort | CodexReasoningEffort;

/** Where a role of an orchestrator runs: its provider, its model and its reasoning effort. */
export interface RoleModel {
	provider: AgentProvider;
	model: AgentModel;
	reasoningEffort: ReasoningEffort;
	/** The effort for a task of each complexity, as `CreateLLMAgentOptions.effortByComplexity`. */
	effortByComplexity?: EffortByComplexity<ReasoningEffort>;
}

export interface CreateOrchestratorOptions {
	/**
	 * Runs every role on one provider, for example when the other one is out of quota. By
	 * default OpenAI plans and executes, and Anthropic reviews.
	 */
	provider?: AgentProvider;
	/**
	 * The provider, model and reasoning effort of each role it names, over the ones `provider`
	 * chooses, as `CreateLLMOrchestratorOptions.roles`, with the models of `createAgent`.
	 */
	roles?: Partial<Record<'planner' | 'executor' | 'reviewer', RoleModel>>;
	/** Maps to each provider's permission-bypass mode. Defaults to `false`. */
	autoApprove?: boolean;
	/**
	 * Replaces a role's instructions, word for word; a role left out keeps the harness's own. A
	 * role on a model API receives them as its system prompt, and one on an Agent SDK, which
	 * takes none, at the head of every prompt. On `createOrchestrator`, the reviewer must still
	 * answer with the JSON decision the workflow parses: `{"decision":"approved"}`, or
	 * `{"decision":"rejected","feedback":"..."}`. `createLLMOrchestrator` says how to answer in
	 * every prompt, so its roles' instructions need not.
	 */
	systemPrompts?: { planner?: string; executor?: string; reviewer?: string };
	/** Defaults to warnings on stderr. */
	logger?: ILogger;
}
