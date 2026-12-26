import { z } from 'zod';
import { taskComplexities } from '#src/agent/domain/complexity';
import type { RestoredRouting } from '#src/routing/domain/router';
import { routingFormat, routingVersions } from '#src/routing/domain/routingSnapshot';
import {
	readContent,
	readEnvelope,
	readSessionName,
	type SnapshotKind,
} from './snapshotReading.ts';

const kind: SnapshotKind = {
	name: 'routing',
	of: "a router's conversation",
	format: routingFormat,
	versions: routingVersions,
};

// Strict at every level: a key the format does not have is a snapshot of something else.
const snapshotSchema = z.strictObject({
	format: z.literal(routingFormat),
	version: z.literal(1),
	session: z.strictObject({ id: z.string().trim().min(1), name: z.string().optional() }),
	exchanges: z.array(
		z.strictObject({
			request: z.string(),
			answer: z.string(),
			route: z.string().min(1),
			job: z.string().optional(),
			complexity: z.enum(taskComplexities).optional(),
		}),
	),
});

/**
 * What `value`, a snapshot taken with `RoutingAgent.snapshot()` and passed through JSON,
 * restores. Read before the router is built, so one that cannot be restored fails before any
 * request is judged or routed. A route it names need not exist any more: it is history, and only
 * the new router's routes can run.
 *
 * @throws {UnsupportedSnapshotVersionError} for a routing snapshot of another version.
 * @throws {InvalidSnapshotError} for anything else that is not a whole, valid snapshot.
 */
export function readRoutingSnapshot(value: unknown): RestoredRouting {
	readEnvelope(value, kind);
	const { session, exchanges } = readContent(value, snapshotSchema, kind);
	return { session: readSessionName(session), exchanges };
}
