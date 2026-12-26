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
	return new ConversationEffort({
		configured: reasoningEffort,
		policy,
		check,
		reached: reachedOn(client.providerDataSource, reasoningEffort, restore),
	});
}

/**
 * The effort a restored conversation reached on this provider: the one it kept or, when it ran
 * there without a policy, the configured one. Another provider has none of the conversation in
 * its cache, so there it starts at any effort.
 */
function reachedOn(
	source: string | undefined,
	configured: Effort,
	restore: RestoredConversation | undefined,
): Effort | undefined {
	if (restore?.effort) return restore.effort.source === source ? restore.effort.reached : undefined;
	return restore?.context && restore.context.source === source ? configured : undefined;
}
