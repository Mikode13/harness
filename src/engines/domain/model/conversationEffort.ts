import { ConversationEffort, type EffortByComplexity } from '#src/agent/domain/complexity';
import type { LLMClient } from '#src/llm/domain/llm';
import type { Effort } from '#src/shared/domain/effort';
import { InvalidAgentConfigError } from '#src/shared/domain/errors';
import type { RestoredConversation } from './agentSnapshot.ts';

/**
 * The effort of the conversation's runs, or nothing for a client that takes none.
 *
 * @throws {InvalidAgentConfigError} for a policy the client cannot follow.
 */
export function effortOf(
	client: LLMClient,
	policy: EffortByComplexity | undefined,
	restore: RestoredConversation | undefined,
): ConversationEffort<Effort> | undefined {
	const { reasoningEffort } = client;
	const check = client.checkEffort?.bind(client);
	if (reasoningEffort === undefined || !check) {
		if (policy === undefined) return undefined;
		throw new InvalidAgentConfigError(
			'This model client takes no reasoning effort; leave effortByComplexity out',
		);
	}
	// Another provider has none of the conversation in its cache, so it starts at any effort.
	const kept = restore?.effort?.source === client.providerDataSource ? restore?.effort : undefined;
	return new ConversationEffort({
		configured: reasoningEffort,
		policy,
		check,
		reached: kept?.reached,
	});
}
