import type { Agent, AgentResponse, RunOptions } from '#src/agent/domain/agent';
import type {
	ConversationAgent,
	ConversationSnapshot,
	SessionAgent,
	SessionSnapshot,
} from '#src/agent/domain/snapshot';
import { InstructedAgent } from '#src/orchestration/domain/model/instructedAgent';
import type { Route, RouteDecider, RouterAgent } from '#src/routing/domain/router';
import type { RoutingAgent } from '#src/routing/domain/routingSnapshot';
import { InvalidAgentConfigError } from '#src/shared/domain/errors';
import { isOneOf } from '#src/shared/domain/isOneOf';
import type { ILogger } from '#src/shared/domain/logger';
import { Logger } from '#src/shared/infrastructure/logger';
import type { WorkspaceOptions } from '#src/tools/infrastructure/fileTools';
import {
	createAgent,
	createOrchestrator,
	isAgentProvider,
	orchestratorRolesFor,
	withRoleModels,
} from './agentFactory.ts';
import {
	createFileTools,
	createLLMAgent,
	createLLMOrchestrator,
	llmOrchestratorRolesFor,
} from './agentLLMFactory.ts';
import { buildRouter } from './routerFactory.ts';
import {
	readRoutedConversationSnapshot,
	routedConversationFormat,
	type RoutedConversationSnapshot,
} from './routedConversationSnapshot.ts';
import { agentProviders, type AgentProvider, type RoleModel } from './types.ts';

/** How the default routes reach their provider: its model API, or its Agent SDK. */
export const routeAccesses = ['model-api', 'agent-sdk'] as const;
export type RouteAccess = (typeof routeAccesses)[number];

/** The roles of the default routes: chat's agent, and the coding orchestrator's three. */
export const defaultRouteRoles = ['chat', 'planner', 'executor', 'reviewer'] as const;
export type DefaultRouteRole = (typeof defaultRouteRoles)[number];

/** The provider, model and reasoning effort of each role of the default routes it names. */
export type DefaultRouteRoles = Partial<Record<DefaultRouteRole, RoleModel>>;

/**
 * What the default routes run on: the settings a user permits, which change between runs of a
 * conversation with `RoutedConversation.configure`. Plain JSON, so a client can keep them. They
 * reach only the default routes: the consumer's own routes run as it built them, and the decider
 * is set apart, in `CreateDefaultRouterOptions.decider`.
 */
export interface ExecutionSettings {
	/**
	 * `'model-api'` builds the routes with `createLLMAgent` and `createLLMOrchestrator`, which
	 * need the providers' API keys and bill per token; `'agent-sdk'` with `createAgent` and
	 * `createOrchestrator`, on Claude Code's and Codex's logins. Defaults to `'model-api'`. A route
	 * never moves to the other one on its own.
	 */
	access?: RouteAccess;
	/**
	 * Runs every default route on one provider, and only on it: a role of `roles` on the other
	 * one is refused. By default chat runs on Anthropic, and coding on the orchestrator's default
	 * mix. It says nothing about the decider, which is sent every request whatever it says.
	 */
	provider?: AgentProvider;
	/**
	 * The providers the default routes may run on, every one by default. A role of `roles` or a
	 * `provider` it does not list is refused, and with one provider listed every default route
	 * runs on it, as `provider` would. It says nothing about the decider, as `provider` does not.
	 */
	providers?: readonly AgentProvider[];
	/**
	 * The provider, model and reasoning effort of each role it names: `chat`, and coding's
	 * `planner`, `executor` and `reviewer`, with the models of `createLLMAgent` on the model API
	 * and of `createAgent` on the Agent SDK. A role left out runs as `provider` chooses. A coding
	 * role reaches nothing when coding is left out. A model or effort the role's provider does not
	 * support is refused when the route is built.
	 */
	roles?: DefaultRouteRoles;
}

export interface CreateDefaultRouterOptions extends ExecutionSettings {
	/**
	 * Where the routes work, on the model APIs: chat reads every root, and coding writes the
	 * `write` ones. Defaults to the current working directory, writable. The Agent SDKs work in
	 * the current working directory, so `'agent-sdk'` takes no workspace, nor does a router
	 * given one move to it.
	 */
	workspace?: WorkspaceOptions;
	/** `false` leaves the coding route out, so a request that needs a change runs no route. */
	coding?: boolean;
	/**
	 * The consumer's own agents and workflows, after the default routes. A close call between
	 * routes goes to the one listed first, so the default routes win it.
	 */
	routes?: Route[];
	/**
	 * Reaches only the coding route; chat changes nothing. Defaults to `false`. On the model API
	 * it approves the edits the workspace already allows, and runs no command; on the Agent SDKs
	 * it is their permission bypass, Codex's `danger-full-access` and Claude's
	 * `bypassPermissions`, in the current working directory.
	 */
	autoApprove?: boolean;
	/**
	 * The accesses `configure` may move the routes to, the consumer's decision rather than the
	 * settings': `autoApprove` grants far more on the Agent SDKs than on the model API, so the
	 * settings a user saved do not choose an access the consumer did not list. Defaults to the
	 * access the router is created on alone. It must hold that access, and it cannot list
	 * `'agent-sdk'` beside a `workspace`, which the Agent SDKs do not take.
	 */
	accesses?: readonly RouteAccess[];
	/**
	 * Where each request goes to be routed, apart from the settings of the routes: see
	 * `CreateRouterOptions.decider`. Defaults to Jev, on TypeSafe, which is sent every request
	 * whatever `provider`, `providers` and `roles` say.
	 */
	decider?: RouteDecider;
	/**
	 * Whether the default decider also says how hard each request is, which the roles of the
	 * default mix pick their effort from; see `CreateRouterOptions.estimateComplexity`. Defaults
	 * to `true`.
	 */
	estimateComplexity?: boolean;
	/**
	 * A snapshot an earlier router's `snapshot()` took, parsed from the JSON it was stored as, to
	 * go on from: its routing context, as `CreateRouterOptions.restore` does, and, on the model
	 * API, the conversations of its default routes, whatever provider they now run on. The settings
	 * are this call's, not the earlier router's. A conversation this router has no use for, any on
	 * the Agent SDKs or coding's with `coding: false`, is left behind, and its own snapshot does
	 * not hold it. Checked whole before any route is built.
	 */
	restore?: RoutedConversationSnapshot;
	logger?: ILogger;
}

/**
 * The router `createDefaultRouter` returns: an `Agent` every turn of a conversation goes to,
 * whose execution settings change between its runs.
 */
export interface RoutedConversation extends Agent {
	/**
	 * A copy of the conversation: the routing context and, on the model API, the conversation of
	 * each default route, but no settings.
	 *
	 * @throws {RunInProgressError} while a run works on the router, or `configure` builds its
	 * routes: take it once they settle.
	 */
	snapshot(): RoutedConversationSnapshot;
	/**
	 * Replaces the execution settings whole, from the next run on: a field left out takes its
	 * default, `access` included, so settings for a router that is not on `'model-api'` name
	 * their access. The conversation stays: the router's earlier requests, and, from the model API to
	 * the model API, the conversation of a default route whose settings change, which goes on in
	 * the route built on the new ones. A route whose settings do not change is kept as it is. On
	 * the Agent SDKs, or from one access to the other, a route that changes starts afresh, and a
	 * request that continues an earlier one still brings its answer. If the settings are refused
	 * or a route cannot be built, the earlier settings stay.
	 *
	 * @throws {InvalidAgentConfigError} as `createDefaultRouter` does for these settings, `providers`
	 * included, for an access `accesses` does not list, and for a key that is not one of the
	 * settings, which would otherwise fall back to its default unnoticed.
	 * @throws {RunInProgressError} while a run works.
	 * @throws {UnrecoverableError} when a route cannot be set up.
	 */
	configure(settings: ExecutionSettings): Promise<void>;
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
 * conversation, the first included, goes to the router it returns; see `createRouter`. Its
 * execution settings change between runs with `configure`.
 *
 * @throws {InvalidAgentConfigError} for an unknown access or provider, a `workspace` with
 * `'agent-sdk'`, an `accesses` that is empty, lists an unknown access, leaves out `access` or
 * lists `'agent-sdk'` beside a workspace, a `providers` that is empty or lists an unknown
 * provider, a `provider` or a role on a provider `providers` does not list, a role that does not
 * exist, has no known provider, model and effort, or is on another provider than `provider`, a
 * route of the consumer's named `chat` or `coding`, whether or not that route is left out, or one
 * that `createRouter` rejects.
 * @throws {InvalidSnapshotError} for a `restore` that is not a whole, valid snapshot, and
 * `UnsupportedSnapshotVersionError` for one of a version this release does not restore.
 * @throws {UnrecoverableError} when a route cannot be set up, for example because
 * `OPENAI_API_KEY` or the Codex CLI binary is missing.
 */
export async function createDefaultRouter(
	options: CreateDefaultRouterOptions = {},
): Promise<RoutedConversation> {
	const {
		workspace,
		coding = true,
		routes = [],
		autoApprove = false,
		decider,
		estimateComplexity,
		restore,
		logger = new Logger(),
	} = options;
	// First, so a snapshot that cannot be restored fails before any route is built.
	const earlier = restore === undefined ? undefined : readRoutedConversationSnapshot(restore);
	const settings = checkSettings(options, workspace);
	const accesses = checkAccesses(options.accesses ?? [settings.access], settings.access, workspace);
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

	const fixed: FixedSettings = {
		workspace: workspace ?? { roots: [{ path: process.cwd(), access: 'write' }] },
		workspaceGiven: workspace !== undefined,
		coding,
		autoApprove,
		accesses,
		logger,
	};
	const defaults = await defaultRoutes(settings, fixed, undefined, earlier?.routes);
	const { agent, router } = buildRouter({
		routes: [...routesOf(defaults), ...routes],
		...(decider ? { decider } : {}),
		...(estimateComplexity === undefined ? {} : { estimateComplexity }),
		earlier: earlier?.routing,
		logger,
	});
	return new DefaultRouter(agent, router, fixed, [...routes], defaults);
}

class DefaultRouter implements RoutedConversation {
	private readonly agent: RoutingAgent;
	private readonly router: RouterAgent;
	private readonly fixed: FixedSettings;
	private readonly consumerRoutes: Route[];
	private defaults: DefaultRoutes;

	constructor(
		agent: RoutingAgent,
		router: RouterAgent,
		fixed: FixedSettings,
		consumerRoutes: Route[],
		defaults: DefaultRoutes,
	) {
		this.agent = agent;
		this.router = router;
		this.fixed = fixed;
		this.consumerRoutes = consumerRoutes;
		this.defaults = defaults;
	}

	run(prompt: string, options: RunOptions): Promise<AgentResponse> {
		return this.agent.run(prompt, options);
	}

	snapshot(): RoutedConversationSnapshot {
		// First, as it refuses while a run works: the routes are idle while the router decides.
		const routing = this.agent.snapshot();
		const chat = this.defaults.chat.snapshot?.();
		const coding = this.defaults.coding?.snapshot?.();
		return {
			format: routedConversationFormat,
			version: 1,
			routing,
			routes: { ...(chat ? { chat } : {}), ...(coding ? { coding } : {}) },
		};
	}

	async configure(settings: ExecutionSettings): Promise<void> {
		// Reachable from untyped input, such as a client's stored preferences.
		const given: unknown = settings;
		if (typeof given !== 'object' || given === null || Array.isArray(given)) {
			throw new InvalidAgentConfigError(
				'settings must be an object, such as { "provider": "openai" }',
			);
		}
		// A misspelled setting would otherwise fall back to its default without a word.
		const unknown = Object.keys(given).filter(key => !Object.hasOwn(executionSettingNames, key));
		if (unknown.length > 0) {
			throw new InvalidAgentConfigError(
				`settings names a setting that does not exist: ${unknown.join(', ')}; expected ${Object.keys(executionSettingNames).join(', ')}`,
			);
		}
		const next = checkSettings(
			settings,
			this.fixed.workspaceGiven ? this.fixed.workspace : undefined,
		);
		if (!this.fixed.accesses.includes(next.access)) {
			// Left out, it takes its default like any setting: a saved preference names its access.
			const leftOut = settings.access === undefined ? ', the default of an access left out,' : '';
			throw new InvalidAgentConfigError(
				`access "${next.access}"${leftOut} is not one this router may move to; its consumer allows: ${this.fixed.accesses.join(', ')}`,
			);
		}
		let built: DefaultRoutes | undefined;
		await this.router.replaceRoutes(async () => {
			built = await defaultRoutes(next, this.fixed, this.defaults);
			return [...routesOf(built), ...this.consumerRoutes];
		});
		if (built) this.defaults = built;
	}
}

/**
 * The settings `configure` takes, and so the only keys it accepts. A setting added to
 * `ExecutionSettings` fails to compile here until it is listed.
 */
const executionSettingNames: Record<keyof ExecutionSettings, true> = {
	access: true,
	provider: true,
	providers: true,
	roles: true,
};

/** What stays the same for the life of the router. */
interface FixedSettings {
	workspace: WorkspaceOptions;
	/** Whether the consumer gave the workspace, which the Agent SDKs cannot take. */
	workspaceGiven: boolean;
	coding: boolean;
	autoApprove: boolean;
	/** The accesses `configure` may choose, which the consumer listed. */
	accesses: readonly RouteAccess[];
	logger: ILogger;
}

/** The checked settings, each role given or absent. */
interface CheckedSettings {
	access: RouteAccess;
	provider: AgentProvider | undefined;
	roles: DefaultRouteRoles;
}

/** A default route as it was built, with what it was built from and how to carry it on. */
interface BuiltRoute<Snapshot> {
	route: Route;
	/** The settings it was built from, to tell whether new ones change it. */
	key: string;
	/** Its conversation, on the model API, which a route built on other settings goes on from. */
	snapshot?: () => Snapshot;
}

interface DefaultRoutes {
	chat: BuiltRoute<ConversationSnapshot>;
	coding?: BuiltRoute<SessionSnapshot>;
}

function routesOf({ chat, coding }: DefaultRoutes): Route[] {
	return coding ? [chat.route, coding.route] : [chat.route];
}

/**
 * The accesses `configure` may choose: known ones, holding the router's own.
 *
 * @throws {InvalidAgentConfigError} for a list that is empty or not a list, an unknown access,
 * a list without `access`, or `'agent-sdk'` beside a workspace.
 */
function checkAccesses(
	accesses: readonly RouteAccess[],
	access: RouteAccess,
	workspace: WorkspaceOptions | undefined,
): readonly RouteAccess[] {
	// Reachable from untyped input.
	const given: unknown = accesses;
	if (!Array.isArray(given) || given.length === 0) {
		throw new InvalidAgentConfigError(
			`accesses must list the accesses configure may choose, such as ["${access}"]`,
		);
	}
	const entries = given as unknown[];
	// `findIndex`, not `find`: an entry can itself be `undefined`.
	const unknown = entries.findIndex(
		entry => typeof entry !== 'string' || !isOneOf(routeAccesses, entry),
	);
	if (unknown !== -1) {
		throw new InvalidAgentConfigError(
			`accesses lists ${JSON.stringify(entries[unknown])}, which is not a route access; expected ${routeAccesses.join(', ')}`,
		);
	}
	if (!accesses.includes(access)) {
		throw new InvalidAgentConfigError(
			`accesses must hold "${access}", the access the router is created on`,
		);
	}
	if (workspace !== undefined && accesses.includes('agent-sdk')) {
		throw new InvalidAgentConfigError(
			'The Agent SDKs work in the current working directory: a router given a `workspace` cannot list "agent-sdk" in `accesses`',
		);
	}
	return [...new Set(accesses)];
}

/**
 * The providers the default routes may run on: known ones, at least one.
 *
 * @throws {InvalidAgentConfigError} for a list that is empty or not a list, or an unknown
 * provider.
 */
function checkProviders(providers: readonly AgentProvider[]): readonly AgentProvider[] {
	// Reachable from untyped input.
	const given: unknown = providers;
	if (!Array.isArray(given) || given.length === 0) {
		throw new InvalidAgentConfigError(
			'providers must list the providers the routes may run on, such as ["openai"]',
		);
	}
	const entries = given as unknown[];
	// `findIndex`, not `find`: an entry can itself be `undefined`.
	const unknown = entries.findIndex(entry => typeof entry !== 'string' || !isAgentProvider(entry));
	if (unknown !== -1) {
		throw new InvalidAgentConfigError(
			`providers lists ${JSON.stringify(entries[unknown])}, which is not an agent provider; expected ${agentProviders.join(', ')}`,
		);
	}
	return [...new Set(providers)];
}

/**
 * The settings, checked whole before any route is built.
 *
 * @throws {InvalidAgentConfigError} for an unknown access or provider, a `provider` or a role
 * on a provider `providers` does not list, a workspace with `'agent-sdk'`, or roles that are not
 * an object of known roles, each with a known provider, a model and an effort, on `provider`
 * when there is one.
 */
function checkSettings(
	{
		access = 'model-api',
		provider: only,
		providers = agentProviders,
		roles = {},
	}: ExecutionSettings,
	workspace: WorkspaceOptions | undefined,
): CheckedSettings {
	if (!isOneOf(routeAccesses, access)) {
		throw new InvalidAgentConfigError(
			`"${String(access)}" is not a route access; expected one of: ${routeAccesses.join(', ')}`,
		);
	}
	if (only !== undefined && !isAgentProvider(only)) {
		throw new InvalidAgentConfigError(
			`"${String(only)}" is not an agent provider; expected one of: ${agentProviders.join(', ')}`,
		);
	}
	const permitted = checkProviders(providers);
	if (only !== undefined && !permitted.includes(only)) {
		throw new InvalidAgentConfigError(
			`provider "${only}" is not one providers lists: ${permitted.join(', ')}`,
		);
	}
	// One provider listed keeps every default route on it, as `provider` does.
	const provider = only ?? (permitted.length === 1 ? permitted[0] : undefined);
	if (access === 'agent-sdk' && workspace !== undefined) {
		throw new InvalidAgentConfigError(
			'The Agent SDKs work in the current working directory: leave `workspace` out with access "agent-sdk"',
		);
	}
	const example =
		'{ "chat": { "provider": "openai", "model": "gpt-6-luna", "reasoningEffort": "high" } }';
	const given: unknown = roles;
	if (typeof given !== 'object' || given === null || Array.isArray(given)) {
		throw new InvalidAgentConfigError(`roles must be an object of roles, such as ${example}`);
	}
	const checked: DefaultRouteRoles = {};
	for (const [role, value] of Object.entries(given)) {
		if (!isOneOf(defaultRouteRoles, role)) {
			throw new InvalidAgentConfigError(
				`roles names a role that does not exist: ${role}; expected ${defaultRouteRoles.join(', ')}`,
			);
		}
		// A role given as `undefined`, which untyped input can do, keeps its own.
		if (value === undefined) continue;
		const fields = (typeof value === 'object' && value !== null ? value : {}) as Record<
			string,
			unknown
		>;
		const { model, reasoningEffort, effortByComplexity } = fields;
		const roleProvider = fields.provider;
		if (
			typeof roleProvider !== 'string' ||
			!isAgentProvider(roleProvider) ||
			typeof model !== 'string' ||
			typeof reasoningEffort !== 'string'
		) {
			throw new InvalidAgentConfigError(
				`roles.${role} needs a provider, anthropic or openai, a model and a reasoningEffort, such as ${example}`,
			);
		}
		if (!permitted.includes(roleProvider)) {
			throw new InvalidAgentConfigError(
				`roles.${role} runs on ${roleProvider}, which providers does not list: ${permitted.join(', ')}`,
			);
		}
		if (provider !== undefined && roleProvider !== provider) {
			throw new InvalidAgentConfigError(
				`roles.${role} runs on ${roleProvider}, but provider "${provider}" keeps every default route on it`,
			);
		}
		checked[role] = {
			provider: roleProvider,
			model,
			reasoningEffort,
			...(effortByComplexity === undefined ? {} : { effortByComplexity }),
		} as RoleModel;
	}
	return { access, provider, roles: checked };
}

/**
 * The default routes on `settings`, keeping each of `current` whose access and resolved roles do
 * not change, and carrying on the conversation of one that does, from the model API to the model
 * API. The first ones carry on those of `restored`, taken from another router's.
 */
async function defaultRoutes(
	settings: CheckedSettings,
	fixed: FixedSettings,
	current: DefaultRoutes | undefined,
	restored: RoutedConversationSnapshot['routes'] = {},
): Promise<DefaultRoutes> {
	const { access, provider, roles } = settings;
	// Each key holds what its route runs on, not the settings it came from: `provider` only picks
	// the roles left out, so a change that leaves every role as it was keeps the route.
	const chatKey = JSON.stringify([access, roles.chat ?? { provider: provider ?? 'anthropic' }]);
	const codingDefaults =
		access === 'agent-sdk' ? orchestratorRolesFor(provider) : llmOrchestratorRolesFor(provider);
	const { planner, executor, reviewer } = roles;
	const codingKey = JSON.stringify([
		access,
		withRoleModels(codingDefaults, { planner, executor, reviewer }),
	]);
	const chat =
		current?.chat.key === chatKey
			? current.chat
			: await chatRoute(settings, fixed, chatKey, current?.chat.snapshot?.() ?? restored.chat);
	if (!fixed.coding) return { chat };
	const coding =
		current?.coding?.key === codingKey
			? current.coding
			: await codingRoute(
					settings,
					fixed,
					codingKey,
					current?.coding?.snapshot?.() ?? restored.coding,
				);
	return { chat, coding };
}

async function chatRoute(
	{ access, provider, roles }: CheckedSettings,
	{ workspace, logger }: FixedSettings,
	key: string,
	restore: ConversationSnapshot | undefined,
): Promise<BuiltRoute<ConversationSnapshot>> {
	const role = roles.chat;
	const chatProvider = role?.provider ?? provider ?? 'anthropic';
	const model = role
		? {
				model: role.model,
				reasoningEffort: role.reasoningEffort,
				...(role.effortByComplexity === undefined
					? {}
					: { effortByComplexity: role.effortByComplexity }),
			}
		: {};
	if (access === 'agent-sdk') {
		return {
			key,
			route: {
				name: defaultRouteNames.chat,
				description: chatDescription,
				// An Agent SDK takes no system prompt, so the instructions head every prompt.
				agent: new InstructedAgent({
					inner: createAgent(chatProvider, { ...model, readOnly: true, logger }),
					instructions: chatInstructions,
				}),
			},
		};
	}
	// Every root only to read: the file tools of a workspace without a `write` root cannot write.
	const reading: WorkspaceOptions = {
		...workspace,
		roots: workspace.roots.map(root => ({ ...root, access: 'read' as const })),
	};
	const agent: ConversationAgent = createLLMAgent(chatProvider, {
		...model,
		systemPrompt: chatInstructions,
		tools: await createFileTools(chatProvider, reading, { logger }),
		workspace: reading,
		logger,
		...(restore ? { restore } : {}),
	});
	return {
		key,
		route: { name: defaultRouteNames.chat, description: chatDescription, agent },
		snapshot: () => agent.snapshot(),
	};
}

async function codingRoute(
	{ access, provider, roles }: CheckedSettings,
	{ workspace, autoApprove, logger }: FixedSettings,
	key: string,
	restore: SessionSnapshot | undefined,
): Promise<BuiltRoute<SessionSnapshot>> {
	const { planner, executor, reviewer } = roles;
	const coding = {
		...(provider ? { provider } : {}),
		roles: {
			...(planner ? { planner } : {}),
			...(executor ? { executor } : {}),
			...(reviewer ? { reviewer } : {}),
		},
		autoApprove,
		logger,
	};
	if (access === 'agent-sdk') {
		return {
			key,
			route: {
				name: defaultRouteNames.coding,
				description: codingDescription,
				agent: createOrchestrator(coding),
			},
		};
	}
	const agent: SessionAgent = await createLLMOrchestrator({
		...coding,
		workspace,
		...(restore ? { restore } : {}),
	});
	return {
		key,
		route: { name: defaultRouteNames.coding, description: codingDescription, agent },
		snapshot: () => agent.snapshot(),
	};
}
