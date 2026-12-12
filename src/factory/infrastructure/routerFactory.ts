import type { Agent } from '#src/agent/domain/agent';
import { RecordingAgent } from '#src/agent/domain/recordingAgent';
import type { ILogger } from '#src/shared/domain/logger';
import { InvalidAgentConfigError } from '#src/shared/domain/errors';
import { Logger } from '#src/shared/infrastructure/logger';
import { noRoute, RouterAgent, type Route, type RouteDecider } from '#src/routing/domain/router';
import { JevRouteDecider } from '#src/routing/infrastructure/jevRouteDecider';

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
	logger?: ILogger;
}

/**
 * Builds a router: an `Agent` that chooses, for each request, the route that runs it, and runs
 * it. `AgentResponse.route` says what it chose and how confident its decider was. See
 * `RouterAgent` for when it asks and when it runs no route.
 */
export function createRouter({
	routes,
	decider = new JevRouteDecider(),
	logger = new Logger(),
}: CreateRouterOptions): Agent {
	if (routes.length === 0) throw new InvalidAgentConfigError('routes must not be empty');
	const names = new Set<string>();
	for (const { name, description } of routes) {
		if (name.trim() === '') throw new InvalidAgentConfigError('route names must be non-empty');
		if (name === noRoute) {
			throw new InvalidAgentConfigError(`"${noRoute}" stands for no route, so no route takes it`);
		}
		if (names.has(name)) throw new InvalidAgentConfigError(`route "${name}" is listed twice`);
		if (description.trim() === '') {
			throw new InvalidAgentConfigError(`route "${name}" needs a description`);
		}
		names.add(name);
	}
	return new RecordingAgent({ inner: new RouterAgent({ routes: [...routes], decider }), logger });
}
