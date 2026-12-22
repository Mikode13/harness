import { z } from 'zod';
import type { ConversationSnapshot, SessionSnapshot } from '#src/agent/domain/snapshot';
import type { RestoredRouting } from '#src/routing/domain/router';
import type { RoutingSnapshot } from '#src/routing/domain/routingSnapshot';
import { readConversationSnapshot } from './conversationSnapshot.ts';
import { readRoutingSnapshot } from './routingSnapshot.ts';
import { readSessionSnapshot } from './sessionSnapshot.ts';
import { readContent, readEnvelope, readPart, type SnapshotKind } from './snapshotReading.ts';

/** The `format` of a `RoutedConversationSnapshot`. */
export const routedConversationFormat = 'mikode-harness/routed-conversation';

/** The versions of `RoutedConversationSnapshot` this release restores. */
const routedConversationVersions = [1] as const;

/**
 * What a router of `createDefaultRouter` needs to go on, as plain JSON, taken between its runs
 * with `RoutedConversation.snapshot()`: `JSON.stringify` it to store it, and give it back,
 * parsed, to `createDefaultRouter`'s `restore`.
 *
 * It holds the routing context and the conversations of the default routes, each a snapshot of
 * its own with all that one holds: contents of files and output of commands among them. It holds
 * no settings, and nothing the agents of the consumer's own routes keep.
 */
export interface RoutedConversationSnapshot {
	format: typeof routedConversationFormat;
	version: 1;
	/** The requests the router routed. */
	routing: RoutingSnapshot;
	/**
	 * The conversation of each default route the router had on the model API: chat's agent's, and
	 * those of coding's roles. One on the Agent SDKs is not kept.
	 */
	routes: { chat?: ConversationSnapshot; coding?: SessionSnapshot };
}

/** What a `RoutedConversationSnapshot` restores, every part of it checked. */
export interface RestoredRoutedConversation {
	routing: RestoredRouting;
	routes: RoutedConversationSnapshot['routes'];
}

const kind: SnapshotKind = {
	name: 'routed conversation',
	of: "a default router's conversation",
	format: routedConversationFormat,
	versions: routedConversationVersions,
};

// Its own keys alone: each part is checked whole by the reader of its format.
const snapshotSchema = z.strictObject({
	format: z.literal(routedConversationFormat),
	version: z.literal(1),
	routing: z.json(),
	routes: z.strictObject({ chat: z.json().optional(), coding: z.json().optional() }),
});

/**
 * What `value`, a snapshot taken with `RoutedConversation.snapshot()` and passed through JSON,
 * restores. Every part is checked, one the router will leave behind too, before any route is
 * built.
 *
 * @throws {UnsupportedSnapshotVersionError} for a snapshot, or a part, of another version.
 * @throws {InvalidSnapshotError} for anything else that is not a whole, valid snapshot.
 */
export function readRoutedConversationSnapshot(value: unknown): RestoredRoutedConversation {
	readEnvelope(value, kind);
	const { routing, routes } = readContent(value, snapshotSchema, kind);
	const { chat, coding } = routes;
	if (chat !== undefined) readPart("The chat route's part", () => readConversationSnapshot(chat));
	if (coding !== undefined) readPart("The coding route's part", () => readSessionSnapshot(coding));
	return {
		routing: readPart('The routing part', () => readRoutingSnapshot(routing)),
		// Checked above; the route's factory reads what it restores from the snapshot itself.
		routes: routes as RoutedConversationSnapshot['routes'],
	};
}
