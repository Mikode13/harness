import { RecordingAgent } from '#src/agent/domain/recordingAgent';
import { InvalidAgentConfigError } from '#src/shared/domain/errors';
import type { ILogger } from '#src/shared/domain/logger';
import { Logger } from '#src/shared/infrastructure/logger';
import {
	RouterAgent,
	type RestoredRouting,
	type Route,
	type RouteDecider,
} from '#src/routing/domain/router';
import type { RoutingAgent, RoutingSnapshot } from '#src/routing/domain/routingSnapshot';
import { JevRouteDecider } from '#src/routing/infrastructure/jevRouteDecider';
import { readRoutingSnapshot } from './routingSnapshot.ts';

export interface CreateRouterOptions {
	/**
	 * The agents and workflows the router chooses among, at least one, each with a unique name
	 * other than `none` and a description. Pass only the ones this environment and its user can
	 * run: the router never checks credentials.
	 */
	routes: Route[];
	/**
	 * Judges each request. Defaults to Jev, which reads `TYPESAFE_API_KEY` on the first run and is
	 * sent, for each decision, the request and the latest eight requests the router routed with
	 * what each run answered, each cut short: what a route answered can quote the repository or a
	 * command's output. A decider of the consumer's own keeps them in.
	 */
	decider?: RouteDecider;
	/**
	 * Has the default decider, Jev, also estimate how hard each request is, in the same call. The
	 * route then runs with that `RunOptions.complexity`, which an agent with `effortByComplexity`
	 * picks its reasoning effort from, and `AgentResponse.route` says it. A request that continues
	 * an earlier one is at least as hard as that one was. Defaults to `true`; `false` leaves every
	 * agent at its configured effort, unless a run's options give a complexity. `true` is refused
	 * beside a `decider`, which gives an estimate, or not, by itself.
	 */
	estimateComplexity?: boolean;
	/**
	 * A snapshot a router's `snapshot()` took, parsed from the JSON it was stored as, to go on
	 * from: the new router judges its next request against the same earlier ones, in the same
	 * session. Without it, the router starts an empty conversation, whatever session its runs
	 * name. The routes, the decider and their settings are this call's: an earlier request ran on
	 * a route this router may not have, and nothing of it runs again. The agents of the routes
	 * keep their own conversations, which it does not hold. Checked whole before the router is
	 * built.
	 */
	restore?: RoutingSnapshot;
	logger?: ILogger;
}

/**
 * Builds a router: an `Agent` that chooses, for each request, the route that runs it, and runs
 * it. `AgentResponse.route` says what it chose and how confident its decider was. See
 * `RouterAgent` for when it asks and when it runs no route. Between runs, `snapshot()` gives what
 * a fresh router's `restore` goes on from.
 *
 * @throws {InvalidAgentConfigError} for no routes, a route with a blank name or description, one
 * named `none`, or two with one name, and for `estimateComplexity: true` beside a `decider`.
 * @throws {InvalidSnapshotError} for a `restore` that is not a whole, valid snapshot, and
 * `UnsupportedSnapshotVersionError` for one of a version this release does not restore.
 */
export function createRouter({ restore, ...options }: CreateRouterOptions): RoutingAgent {
	const earlier = restore === undefined ? undefined : readRoutingSnapshot(restore);
	return buildRouter({ ...options, earlier }).agent;
}

/**
 * The router `createRouter` returns, with the `RouterAgent` inside it, whose routes the default
 * router replaces between runs.
 *
 * @throws {InvalidAgentConfigError} for routes `checkRoutes` rejects, or `estimateComplexity: true`
 * beside a `decider`.
 */
export function buildRouter({
	routes,
	decider,
	estimateComplexity,
	earlier,
	logger = new Logger(),
}: Omit<CreateRouterOptions, 'restore'> & { earlier: RestoredRouting | undefined }): {
	agent: RoutingAgent;
	router: RouterAgent;
} {
	if (decider && estimateComplexity) {
		throw new InvalidAgentConfigError(
			'estimateComplexity is for the default decider: a decider of your own returns `complexity` itself',
		);
	}
	const router = new RouterAgent({
		routes,
		decider: decider ?? new JevRouteDecider({ estimateComplexity: estimateComplexity ?? true }),
		earlier,
	});
	return { agent: new RecordingRoutingAgent(router, logger), router };
}

/**
 * The agent that keeps a run's record, around the router: the snapshot is still the router's, and
 * is refused while a run works on it.
 */
class RecordingRoutingAgent extends RecordingAgent implements RoutingAgent {
	private readonly router: RoutingAgent;

	constructor(router: RoutingAgent, logger: ILogger) {
		super({ inner: router, logger });
		this.router = router;
	}

	snapshot(): RoutingSnapshot {
		return this.router.snapshot();
	}
}
