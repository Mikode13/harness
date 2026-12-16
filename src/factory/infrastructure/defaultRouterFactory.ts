import type { Agent } from '#src/agent/domain/agent';
import { InstructedAgent } from '#src/orchestration/domain/model/instructedAgent';
import type { Route, RouteDecider } from '#src/routing/domain/router';
import { InvalidAgentConfigError } from '#src/shared/domain/errors';
import { isOneOf } from '#src/shared/domain/isOneOf';
import type { ILogger } from '#src/shared/domain/logger';
import { Logger } from '#src/shared/infrastructure/logger';
import type { WorkspaceOptions } from '#src/tools/infrastructure/fileTools';
import { createAgent, createOrchestrator, isAgentProvider } from './agentFactory.ts';
import { createFileTools, createLLMAgent, createLLMOrchestrator } from './agentLLMFactory.ts';
import { createRouter } from './routerFactory.ts';
import { agentProviders, type AgentProvider } from './types.ts';

/** How the default routes reach their provider: its model API, or its Agent SDK. */
export const routeAccesses = ['model-api', 'agent-sdk'] as const;
export type RouteAccess = (typeof routeAccesses)[number];

export interface CreateDefaultRouterOptions {
	/**
	 * `'model-api'` builds the routes with `createLLMAgent` and `createLLMOrchestrator`, which
	 * need the providers' API keys and bill per token; `'agent-sdk'` with `createAgent` and
	 * `createOrchestrator`, on Claude Code's and Codex's logins. Defaults to `'model-api'`.
	 */
	access?: RouteAccess;
	/**
	 * Runs every default route on one provider. By default chat runs on Anthropic, and coding on
	 * the orchestrator's default mix.
	 */
	provider?: AgentProvider;
	/**
	 * Where the routes work, on the model APIs: chat reads every root, and coding writes the
	 * `write` ones. Defaults to the current working directory, writable. The Agent SDKs work in
	 * the current working directory, so `'agent-sdk'` takes no workspace.
	 */
	workspace?: WorkspaceOptions;
	/** `false` leaves the coding route out, so a request that needs a change runs no route. */
	coding?: boolean;
	/**
	 * The consumer's own agents and workflows, after the default routes. A close call between
	 * routes goes to the one listed first, so the default routes win it.
	 */
	routes?: Route[];
	/** Reaches only the coding route; chat changes nothing. Defaults to `false`. */
	autoApprove?: boolean;
	/** See `CreateRouterOptions.decider`. Defaults to Jev. */
	decider?: RouteDecider;
	logger?: ILogger;
}

/** The default routes' names, which a consumer's route may not take, even with `coding: false`. */
export const defaultRouteNames = { chat: 'chat', coding: 'coding' } as const;

const chatDescription =
	'Talks with the user: answers questions, explains code and ideas, discusses options and gives opinions. It can read the files of the project but changes nothing.';
const codingDescription =
	'Changes the code of the project: plans the change, makes it and reviews it. For fixes, features and refactors.';

const chatInstructions = [
	'You talk with the user: you answer their questions, explain, discuss options and give your opinion.',
	'You can read the files of the project to ground what you say, but you change nothing. When the user asks for a change, say what you would change; the change itself runs as a separate request.',
	"Answer in the user's language.",
].join('\n');

/**
 * Builds a router with the routes every conversation starts from: `chat`, which talks and can
 * read the project but changes nothing, and `coding`, the planner → executor → reviewer
 * orchestrator, which changes it. The consumer's own routes come after them. Every turn of a
 * conversation, the first included, goes to the router it returns; see `createRouter`.
 *
 * @throws {InvalidAgentConfigError} for an unknown access or provider, a `workspace` with
 * `'agent-sdk'`, a route of the consumer's named `chat` or `coding`, whether or not that route is
 * left out, or one that `createRouter` rejects.
 * @throws {UnrecoverableError} when a route cannot be set up, for example because
 * `OPENAI_API_KEY` or the Codex CLI binary is missing.
 */
export async function createDefaultRouter({
	access = 'model-api',
	provider,
	workspace,
	coding = true,
	routes = [],
	autoApprove = false,
	decider,
	logger = new Logger(),
}: CreateDefaultRouterOptions = {}): Promise<Agent> {
	// Reachable from untyped input, such as a client's configuration.
	if (!isOneOf(routeAccesses, access)) {
		throw new InvalidAgentConfigError(
			`"${String(access)}" is not a route access; expected one of: ${routeAccesses.join(', ')}`,
		);
	}
	if (provider !== undefined && !isAgentProvider(provider)) {
		throw new InvalidAgentConfigError(
			`"${String(provider)}" is not an agent provider; expected one of: ${agentProviders.join(', ')}`,
		);
	}
	if (access === 'agent-sdk' && workspace !== undefined) {
		throw new InvalidAgentConfigError(
			'The Agent SDKs work in the current working directory: leave `workspace` out with access "agent-sdk"',
		);
	}
	// A client reads `route: 'coding'` as the harness's orchestrator, so the name stays taken
	// when `coding: false` leaves that route out. Checked before any route is built.
	const taken: string[] = Object.values(defaultRouteNames);
	const reused = (Array.isArray(routes) ? (routes as unknown[]) : [])
		.map(route => (route as { name?: unknown } | null)?.name)
		.find((name): name is string => typeof name === 'string' && taken.includes(name));
	if (reused !== undefined) {
		throw new InvalidAgentConfigError(
			`"${reused}" is the name of a default route; give the consumer's route another name`,
		);
	}

	const defaults: Route[] =
		access === 'model-api'
			? await modelAPIRoutes({
					provider,
					workspace: workspace ?? { roots: [{ path: process.cwd(), access: 'write' }] },
					coding,
					autoApprove,
					logger,
				})
			: agentSDKRoutes({ provider, coding, autoApprove, logger });

	return createRouter({
		routes: [...defaults, ...routes],
		...(decider ? { decider } : {}),
		logger,
	});
}

interface RouteSettings {
	provider: AgentProvider | undefined;
	coding: boolean;
	autoApprove: boolean;
	logger: ILogger;
}

async function modelAPIRoutes({
	provider,
	workspace,
	coding,
	autoApprove,
	logger,
}: RouteSettings & { workspace: WorkspaceOptions }): Promise<Route[]> {
	const chatProvider = provider ?? 'anthropic';
	// Every root only to read: the file tools of a workspace without a `write` root cannot write.
	const reading: WorkspaceOptions = {
		...workspace,
		roots: workspace.roots.map(root => ({ ...root, access: 'read' as const })),
	};
	const routes: Route[] = [
		{
			name: defaultRouteNames.chat,
			description: chatDescription,
			agent: createLLMAgent(chatProvider, {
				systemPrompt: chatInstructions,
				tools: await createFileTools(chatProvider, reading, { logger }),
				workspace: reading,
				logger,
			}),
		},
	];
	if (coding) {
		routes.push({
			name: defaultRouteNames.coding,
			description: codingDescription,
			agent: await createLLMOrchestrator({
				...(provider ? { provider } : {}),
				workspace,
				autoApprove,
				logger,
			}),
		});
	}
	return routes;
}

function agentSDKRoutes({ provider, coding, autoApprove, logger }: RouteSettings): Route[] {
	const routes: Route[] = [
		{
			name: defaultRouteNames.chat,
			description: chatDescription,
			// An Agent SDK takes no system prompt, so the instructions head every prompt.
			agent: new InstructedAgent({
				inner: createAgent(provider ?? 'anthropic', { readOnly: true, logger }),
				instructions: chatInstructions,
			}),
		},
	];
	if (coding) {
		routes.push({
			name: defaultRouteNames.coding,
			description: codingDescription,
			agent: createOrchestrator({ ...(provider ? { provider } : {}), autoApprove, logger }),
		});
	}
	return routes;
}
