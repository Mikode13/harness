import type { Agent } from '#src/agent/domain/agent';
import type { TaskComplexity } from '#src/agent/domain/complexity';
import type { Session } from '#src/shared/domain/session';

/** The `format` of a `RoutingSnapshot`. */
export const routingFormat = 'mikode-harness/routing';

/** The versions of `RoutingSnapshot` this release restores. */
export const routingVersions = [1] as const;

/**
 * What a router knows of its conversation, as plain JSON, taken between its runs with
 * `RoutingAgent.snapshot()`: `JSON.stringify` it to store it, and give it back, parsed, to
 * `createRouter`'s or `createDefaultRouter`'s `restore`, so a fresh router decides the next
 * request as this one would.
 *
 * It holds the requests and what each run answered, word for word, and an answer can quote the
 * repository or a command's output: store it as you would those. It holds no route, no agent, no
 * settings and no credential, which come from the router that restores it, and not the
 * conversation an agent of a route keeps, which is that agent's own snapshot.
 */
export interface RoutingSnapshot {
	format: typeof routingFormat;
	version: 1;
	/** The session the router's runs belonged to when their options named none. */
	session: Session;
	/** The latest requests it routed, the ones its decider judges, oldest first. */
	exchanges: {
		/** The request as the decider reads it, with the one its job started with, if another. */
		request: string;
		/** What the run answered, or what stopped it. */
		answer: string;
		/** The route that ran it, which the router that restores it may not have. */
		route: string;
		/** The request its job started with, for one that continued an earlier request. */
		job?: string;
		/** How hard it was taken to be, which a request that continues it is at least. */
		complexity?: TaskComplexity;
	}[];
}

/** An agent that routes its requests, whose routing context can be taken between its runs. */
export interface RoutingAgent extends Agent {
	/**
	 * A copy of the routing context. A request is in it once its run completed or failed; a
	 * cancelled one, or one no route ran, is not.
	 *
	 * @throws {RunInProgressError} while a run works on the router: take it once `run()` settles.
	 */
	snapshot(): RoutingSnapshot;
}
