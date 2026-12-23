import { z } from 'zod';
import { conversationFormat, conversationVersions } from '#src/agent/domain/snapshot';
import type { RestoredConversation } from '#src/engines/domain/model/agentSnapshot';
import { checkConversationState } from '#src/llm/domain/conversation';
import { effortOrder } from '#src/shared/domain/effort';
import type { Message, MessagePart } from '#src/llm/domain/message';
import {
	invalidSnapshot,
	readContent,
	readEnvelope,
	readSessionName,
	type SnapshotKind,
} from './snapshotReading.ts';

const kind: SnapshotKind = {
	name: 'conversation',
	of: "an agent's conversation",
	format: conversationFormat,
	versions: conversationVersions,
};

// Strict at every level: a key the format does not have is a snapshot of something else, and
// one dropped on the way through would no longer be what the provider sent.
const messageSchema: z.ZodType<Message> = z.lazy(() =>
	z.strictObject({
		role: z.enum(['user', 'assistant', 'tool']),
		content: z.array(partSchema),
	}),
);

const partSchema: z.ZodType<MessagePart> = z.lazy(() =>
	z.discriminatedUnion('type', [
		z.strictObject({ type: z.literal('text'), text: z.string() }),
		z.strictObject({ type: z.literal('reasoning'), text: z.string() }),
		z.strictObject({
			type: z.literal('toolCall'),
			id: z.string(),
			name: z.string(),
			input: z.json(),
		}),
		z.strictObject({
			type: z.literal('toolResult'),
			callId: z.string(),
			name: z.string(),
			output: z.string(),
			isError: z.boolean(),
		}),
		z.strictObject({ type: z.literal('providerData'), source: z.string(), data: z.json() }),
		z.strictObject({ type: z.literal('compaction'), source: z.string(), data: z.json() }),
		z.strictObject({
			type: z.literal('contextSummary'),
			summary: z.string(),
			kept: z.array(messageSchema),
		}),
	]),
);

const index = z.int().nonnegative();

const snapshotSchema = z.strictObject({
	format: z.literal(conversationFormat),
	version: z.literal(1),
	session: z.strictObject({ id: z.string().trim().min(1), name: z.string().optional() }),
	initial: z.array(messageSchema),
	turns: z.array(
		z.strictObject({
			parent: index.optional(),
			runId: z.string().min(1).optional(),
			messages: z.array(messageSchema).min(1),
		}),
	),
	currentTurn: index.optional(),
	seenRevision: index,
	history: z.string().min(1).optional(),
	context: z
		.strictObject({ tokens: z.int().nonnegative(), source: z.string().optional() })
		.optional(),
	effort: z
		.strictObject({ reached: z.enum(effortOrder), source: z.string().optional() })
		.optional(),
});

/**
 * What `value`, a snapshot taken with `ConversationAgent.snapshot()` and passed through JSON,
 * restores. Read before anything is built, so a snapshot that cannot be restored fails before any
 * model or tool runs.
 *
 * @throws {UnsupportedSnapshotVersionError} for a conversation snapshot of another version.
 * @throws {InvalidSnapshotError} for anything else that is not a whole, valid snapshot.
 */
export function readConversationSnapshot(value: unknown): RestoredConversation {
	readEnvelope(value, kind);
	const { session, initial, turns, currentTurn, seenRevision, history, context, effort } =
		readContent(value, snapshotSchema, kind);
	const conversation = {
		initial,
		turns,
		...(currentTurn === undefined ? {} : { current: currentTurn }),
	};
	const problem = checkConversationState(conversation);
	if (problem !== undefined) throw invalidSnapshot(kind, `Its ${problem}.`);
	return {
		conversation,
		session: readSessionName(session),
		seenRevision,
		...(history === undefined ? {} : { history }),
		...(context ? { context } : {}),
		...(effort ? { effort } : {}),
	};
}
