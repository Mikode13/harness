import Anthropic, { APIError as AnthropicAPIError } from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskComplexity } from '../../src/agent/domain/complexity.ts';
import { RunInProgressError } from '../../src/agent/domain/oneRunAtATime.ts';
import {
	createDefaultRouter,
	type DefaultRouteRoles,
	type ExecutionSettings,
	type RoutedConversation,
} from '../../src/factory/infrastructure/defaultRouterFactory.ts';
import type { AgentProvider } from '../../src/factory/infrastructure/types.ts';
import type {
	RouteDecider,
	RouteJudgement,
	RouteQuestion,
} from '../../src/routing/domain/router.ts';
import { InvalidAgentConfigError, UnrecoverableError } from '../../src/shared/domain/errors.ts';
import {
	InvalidSnapshotError,
	UnsupportedSnapshotVersionError,
} from '../../src/agent/domain/snapshot.ts';
import type { RoutedConversationSnapshot } from '../../src/factory/infrastructure/routedConversationSnapshot.ts';
import { fakeClaudeSdk } from '../support/fakeClaudeSdk.ts';

// The error classes stay real: the clients classify failures by them.
vi.mock('openai', async importOriginal => ({
	...(await importOriginal<Record<string, unknown>>()),
	default: vi.fn(),
}));
vi.mock('@anthropic-ai/sdk', async importOriginal => ({
	...(await importOriginal<Record<string, unknown>>()),
	default: vi.fn(),
}));

const signal = new AbortController().signal;
const logger = { warn: vi.fn() };

/** A plan of one phase, its report, and its approval: an answer every role accepts. */
const everyRole = JSON.stringify({
	summary: 'plan',
	phases: [{ goal: 'Change it', files: [], done: 'It is changed' }],
	status: 'done',
	decision: 'approved',
});

/** One call to a model API: who made it, on what, and the text it was sent. */
interface Call {
	provider: AgentProvider;
	role: string;
	model: string | undefined;
	sent: string;
}

/** The role whose instructions open a request: chat's, a coding role's, or another agent's. */
function roleOf(instructions: string): string {
	if (instructions.startsWith('You talk with the user')) return 'chat';
	return /^You are the (\w+) agent/.exec(instructions)?.[1] ?? 'other';
}

/**
 * Both model APIs, answering every call with `everyRole` and recording it. A provider in
 * `down` refuses every call, as one whose key no longer works.
 */
function modelAPIs(down = new Set<AgentProvider>()): Call[] {
	const calls: Call[] = [];
	const openAICreate = vi.fn((request: { model?: string; instructions?: string }) => {
		calls.push({
			provider: 'openai',
			role: roleOf(request.instructions ?? ''),
			model: request.model,
			sent: JSON.stringify(request),
		});
		return Promise.resolve({
			status: 'completed',
			incomplete_details: null,
			error: null,
			output: [
				{
					type: 'message',
					id: 'msg-1',
					role: 'assistant',
					status: 'completed',
					content: [{ type: 'output_text', text: everyRole, annotations: [] }],
				},
			],
			usage: {
				input_tokens: 1,
				input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
				output_tokens: 1,
				output_tokens_details: { reasoning_tokens: 0 },
				total_tokens: 2,
			},
		});
	});
	vi.mocked(OpenAI).mockImplementation(function () {
		return { responses: { create: openAICreate } } as unknown as OpenAI;
	});
	const claudeCreate = vi.fn((params: unknown) => {
		const request = params as { model?: string; system?: string | { text: string }[] };
		const system =
			typeof request.system === 'string' ? request.system : (request.system?.[0]?.text ?? '');
		calls.push({
			provider: 'anthropic',
			role: roleOf(system),
			model: request.model,
			sent: JSON.stringify(request),
		});
		if (down.has('anthropic')) {
			return Promise.reject(
				new AnthropicAPIError(
					401,
					{ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } },
					'invalid x-api-key',
					new Headers(),
				),
			);
		}
		return Promise.resolve({
			stop_reason: 'end_turn',
			stop_details: null,
			content: [{ type: 'text', text: everyRole, citations: null }],
			usage: {
				input_tokens: 1,
				cache_read_input_tokens: 0,
				cache_creation_input_tokens: 0,
				output_tokens: 1,
			},
		});
	});
	vi.mocked(Anthropic).mockImplementation(function () {
		return fakeClaudeSdk(claudeCreate);
	});
	return calls;
}

/** A decider that sends each request to the route named before it runs, and keeps what it saw. */
function steered() {
	const asked: RouteQuestion[] = [];
	let next = 'chat';
	const decider: RouteDecider = {
		judge: question => {
			asked.push(question);
			const routes = Object.fromEntries(question.routes.map(({ name }) => [name, 0]));
			const judgement: RouteJudgement = { routes: { ...routes, [next]: 1, none: 0 } };
			// Every request is a fresh job: continuing one is the router's own tests'.
			if (question.earlier.length > 0) {
				judgement.continues = { earlier: question.earlier.map(() => 0), fresh: 1 };
			}
			return Promise.resolve(judgement);
		},
	};
	return { decider, asked, to: (route: string) => (next = route) };
}

/** The snapshot as a consumer's storage gives it back. */
const stored = (router: RoutedConversation) =>
	JSON.parse(JSON.stringify(router.snapshot())) as RoutedConversationSnapshot;

let parent: string;

/** A repository for the coding route, which commits nothing without being asked. */
function repository() {
	const repo = join(parent, 'repo');
	execFileSync('git', ['init', '--quiet', repo]);
	return {
		roots: [{ path: repo, access: 'write' as const }],
		stateDirectory: join(parent, 'state'),
	};
}

/** Which provider each role called, in the order the calls came, once per role. */
function providersByRole(calls: Call[]): Record<string, AgentProvider> {
	return Object.fromEntries(
		calls.filter(({ role }) => role !== 'other').map(({ role, provider }) => [role, provider]),
	);
}

beforeEach(() => {
	parent = realpathSync(mkdtempSync(join(tmpdir(), 'route-execution-')));
});

afterEach(() => {
	rmSync(parent, { recursive: true, force: true });
	vi.clearAllMocks();
});

describe('the execution settings of a routed conversation', () => {
	it.each<[string, ExecutionSettings, Record<string, AgentProvider>]>([
		[
			'mixed providers',
			{},
			{ chat: 'anthropic', planner: 'openai', executor: 'openai', reviewer: 'anthropic' },
		],
		[
			'OpenAI only',
			{ provider: 'openai' },
			{ chat: 'openai', planner: 'openai', executor: 'openai', reviewer: 'openai' },
		],
		[
			'Anthropic only',
			{ provider: 'anthropic' },
			{ chat: 'anthropic', planner: 'anthropic', executor: 'anthropic', reviewer: 'anthropic' },
		],
		[
			'the one provider providers lists',
			{ providers: ['openai'] },
			{ chat: 'openai', planner: 'openai', executor: 'openai', reviewer: 'openai' },
		],
		[
			'both providers providers lists',
			{ providers: ['anthropic', 'openai'] },
			{ chat: 'anthropic', planner: 'openai', executor: 'openai', reviewer: 'anthropic' },
		],
	])('runs the same catalog on %s', async (_, settings, expected) => {
		const calls = modelAPIs();
		const { decider, to } = steered();
		const router = await createDefaultRouter({
			...settings,
			workspace: repository(),
			decider,
			logger,
		});

		await router.run('What does this project do?', { signal });
		to('coding');
		await router.run('Change it.', { signal });

		expect(providersByRole(calls)).toEqual(expected);
	});

	it('runs each role on the model and effort it is given', async () => {
		const calls = modelAPIs();
		const { decider, to } = steered();
		const router = await createDefaultRouter({
			roles: {
				chat: { provider: 'openai', model: 'gpt-6-astra', reasoningEffort: 'low' },
				reviewer: { provider: 'openai', model: 'gpt-6.2-sol', reasoningEffort: 'high' },
			},
			workspace: repository(),
			decider,
			logger,
		});

		await router.run('Hello.', { signal });
		to('coding');
		await router.run('Change it.', { signal });

		const models = Object.fromEntries(
			calls.filter(({ role }) => role !== 'other').map(({ role, model }) => [role, model]),
		);
		expect(models).toMatchObject({ chat: 'gpt-6-astra', reviewer: 'gpt-6.2-sol' });
		expect(providersByRole(calls)).toMatchObject({ planner: 'openai', executor: 'openai' });
	});

	it('refuses a role on another provider than the one every route keeps to', async () => {
		modelAPIs();

		await expect(
			createDefaultRouter({
				provider: 'openai',
				roles: { reviewer: { provider: 'anthropic', model: 'sonnet', reasoningEffort: 'high' } },
				workspace: repository(),
				logger,
			}),
		).rejects.toThrow(/roles\.reviewer runs on anthropic, but provider "openai"/);
		await expect(
			createDefaultRouter({
				roles: { critic: { provider: 'openai', model: 'gpt-6-luna', reasoningEffort: 'high' } },
				workspace: repository(),
				logger,
			} as never),
		).rejects.toThrow(InvalidAgentConfigError);
		await expect(
			createDefaultRouter({
				roles: { chat: { provider: 'openai', reasoningEffort: 'high' } },
				workspace: repository(),
				logger,
			} as never),
		).rejects.toThrow(InvalidAgentConfigError);
	});

	it.each<[string, Record<string, unknown>, string | RegExp]>([
		['no provider', { providers: [] }, 'providers must list the providers the routes may run on'],
		['an unknown provider', { providers: ['openai', 'cohere'] }, /providers lists "cohere"/],
		[
			'a provider it does not list',
			{ provider: 'anthropic', providers: ['openai'] },
			'provider "anthropic" is not one providers lists: openai',
		],
		[
			'a role on a provider it does not list',
			{
				providers: ['openai'],
				roles: { reviewer: { provider: 'anthropic', model: 'sonnet', reasoningEffort: 'high' } },
			},
			'roles.reviewer runs on anthropic, which providers does not list: openai',
		],
	])('refuses %s with providers', async (_, settings, message) => {
		modelAPIs();

		await expect(
			createDefaultRouter({ ...settings, workspace: repository(), logger }),
		).rejects.toThrow(message);
	});

	it('asks the decider for every request, whatever provider the routes keep to', async () => {
		const calls = modelAPIs();
		const { decider, asked } = steered();
		const router = await createDefaultRouter({
			provider: 'openai',
			workspace: repository(),
			decider,
			logger,
		});

		await router.run('Hello.', { signal });

		expect(asked).toHaveLength(1);
		expect(calls.every(({ provider }) => provider === 'openai')).toBe(true);
	});

	it('applies new settings from the next run, and the conversation goes on', async () => {
		const calls = modelAPIs();
		const { decider, asked } = steered();
		const router = await createDefaultRouter({
			provider: 'anthropic',
			workspace: repository(),
			coding: false,
			decider,
			logger,
		});

		await router.run('Remember the word heron.', { signal });
		await router.configure({ provider: 'openai' });
		await router.run('Which word was it?', { signal });

		expect(calls.map(({ provider, role }) => [provider, role])).toEqual([
			['anthropic', 'chat'],
			['openai', 'chat'],
		]);
		// The chat on OpenAI goes on from the conversation the one on Anthropic had.
		expect(calls[1]?.sent).toContain('Remember the word heron.');
		// And the router keeps the request it routed before the change.
		expect(asked[1]?.earlier.map(({ request }) => request)).toEqual(['Remember the word heron.']);
	});

	it('goes on with the coding conversation after its roles change, and keeps chat as it was', async () => {
		const calls = modelAPIs();
		const { decider, to } = steered();
		const chat = { provider: 'openai', model: 'gpt-6-astra', reasoningEffort: 'low' } as const;
		const onClaude = { provider: 'anthropic', model: 'sonnet', reasoningEffort: 'medium' } as const;
		// Chat alone on OpenAI, so a client built for OpenAI after the change could only be chat's.
		const roles = { chat, planner: onClaude, executor: onClaude };
		const router = await createDefaultRouter({ roles, workspace: repository(), decider, logger });

		await router.run('Hello.', { signal });
		to('coding');
		await router.run('Rename heron to crane.', { signal });
		const openAIClients = vi.mocked(OpenAI).mock.calls.length;
		await router.configure({ roles: { ...roles, planner: { ...onClaude, model: 'opus' } } });
		await router.run('Now rename crane to stork.', { signal });

		const planner = calls.filter(({ role }) => role === 'planner');
		expect(planner.map(({ model }) => model)).toEqual([
			expect.stringContaining('sonnet'),
			expect.stringContaining('opus'),
		]);
		// The planner built on the new settings goes on from the conversation the earlier one had.
		expect(planner[1]?.sent).toContain('Rename heron to crane.');
		// Chat's settings did not change, so its agent was not built again.
		expect(vi.mocked(OpenAI).mock.calls.length).toBe(openAIClients);
	});

	it('keeps every route when only a setting none of its roles uses changes', async () => {
		modelAPIs();
		const { decider } = steered();
		const onClaude = { provider: 'anthropic', model: 'sonnet', reasoningEffort: 'medium' } as const;
		const roles = { chat: onClaude, planner: onClaude, executor: onClaude, reviewer: onClaude };
		const router = await createDefaultRouter({
			provider: 'anthropic',
			roles,
			workspace: repository(),
			decider,
			logger,
		});
		const clients = () =>
			vi.mocked(Anthropic).mock.calls.length + vi.mocked(OpenAI).mock.calls.length;
		const built = clients();

		// Every role is named, so `provider` picks none of them and no route runs on anything new.
		await router.configure({ roles });

		expect(clients()).toBe(built);
	});

	it('keeps the settings it had when the new ones are refused', async () => {
		const calls = modelAPIs();
		const { decider } = steered();
		const router = await createDefaultRouter({
			provider: 'anthropic',
			workspace: repository(),
			coding: false,
			decider,
			logger,
		});

		await expect(router.configure({ provider: 'astra' as AgentProvider })).rejects.toThrow(
			InvalidAgentConfigError,
		);
		await expect(router.configure({ access: 'agent-sdk' })).rejects.toThrow(
			/leave `workspace` out/,
		);
		await expect(router.configure(null as never)).rejects.toThrow(InvalidAgentConfigError);
		// A misspelled setting is refused rather than leaving `provider` at its default.
		await expect(router.configure({ providor: 'openai' } as ExecutionSettings)).rejects.toThrow(
			'settings names a setting that does not exist: providor; expected access, provider, providers, roles',
		);
		await router.run('Hello.', { signal });

		expect(calls.map(({ provider }) => provider)).toEqual(['anthropic']);
	});

	it('keeps the routes it had when a route on the new settings cannot be built', async () => {
		const calls = modelAPIs();
		const { decider } = steered();
		const router = await createDefaultRouter({
			provider: 'anthropic',
			workspace: repository(),
			coding: false,
			decider,
			logger,
		});
		await router.run('Remember the word heron.', { signal });

		// The settings pass their check; Claude's model API refuses the model when chat is built.
		const roles = { chat: { provider: 'anthropic', model: 'gpt-6-astra', reasoningEffort: 'low' } };
		await expect(
			router.configure({ provider: 'anthropic', roles } as ExecutionSettings),
		).rejects.toThrow(InvalidAgentConfigError);
		await router.run('Which word was it?', { signal });
		// The earlier settings again: nothing to build, so chat is the route that ran before.
		const claudeClients = vi.mocked(Anthropic).mock.calls.length;
		await router.configure({ provider: 'anthropic' });
		expect(vi.mocked(Anthropic).mock.calls.length).toBe(claudeClients);
		await router.configure({ provider: 'openai' });
		await router.run('Spell it.', { signal });

		expect(calls.map(({ provider, model }) => [provider, model])).toEqual([
			['anthropic', calls[0]?.model],
			['anthropic', calls[0]?.model],
			['openai', expect.any(String)],
		]);
		// The route built after the failure goes on from the earlier chat's conversation.
		expect(calls[2]?.sent).toContain('Remember the word heron.');
		expect(calls[2]?.sent).toContain('Which word was it?');
	});

	it('moves to another access only when its consumer lists it', async () => {
		const calls = modelAPIs();
		const { decider } = steered();
		// No workspace, so the Agent SDKs could take the routes; autoApprove is their bypass there.
		const options = { autoApprove: true, coding: false, decider, logger };
		const kept = await createDefaultRouter(options);

		await expect(kept.configure({ access: 'agent-sdk' })).rejects.toThrow(
			'access "agent-sdk" is not one this router may move to; its consumer allows: model-api',
		);
		await kept.run('Hello.', { signal });
		expect(calls.map(({ provider }) => provider)).toEqual(['anthropic']);

		// Settings that leave the access out take its default, as every setting does.
		const onSdk = await createDefaultRouter({ ...options, access: 'agent-sdk' });
		await expect(onSdk.configure({ provider: 'openai' })).rejects.toThrow(
			'access "model-api", the default of an access left out, is not one this router may move to; its consumer allows: agent-sdk',
		);
		await expect(
			onSdk.configure({ access: 'agent-sdk', provider: 'openai' }),
		).resolves.toBeUndefined();

		const listed = await createDefaultRouter({ ...options, accesses: ['model-api', 'agent-sdk'] });
		await expect(listed.configure({ access: 'agent-sdk' })).resolves.toBeUndefined();
	});

	it.each<[string, Record<string, unknown>, string | RegExp]>([
		['no access', { accesses: [] }, 'accesses must list the accesses configure may choose'],
		['an unknown access', { accesses: ['model-api', 'cloud'] }, /accesses lists "cloud"/],
		[
			'a list without its own access',
			{ accesses: ['agent-sdk'] },
			'accesses must hold "model-api", the access the router is created on',
		],
		[
			'the Agent SDKs beside a workspace',
			{ accesses: ['model-api', 'agent-sdk'], workspace: { roots: [] } },
			/cannot list "agent-sdk" in `accesses`/,
		],
	])('refuses %s in accesses', async (_, options, message) => {
		modelAPIs();
		const { decider } = steered();

		await expect(createDefaultRouter({ ...options, decider, logger })).rejects.toThrow(message);
	});

	it('goes on in a fresh router as the one it was taken from would, chat and coding included', async () => {
		const calls = modelAPIs();
		const { decider, asked, to } = steered();
		const workspace = repository();
		const first = await createDefaultRouter({ workspace, decider, logger });
		await first.run('Remember the word heron.', { signal });
		to('coding');
		await first.run('Rename heron to crane.', { signal });
		const restore = stored(first);
		const second = await createDefaultRouter({ workspace, decider, logger, restore });
		// Restoring calls no model, judges nothing and loses nothing.
		expect(calls.filter(({ role }) => role === 'planner')).toHaveLength(1);
		expect(asked).toHaveLength(2);
		expect(stored(second)).toEqual(restore);

		/** What a request to each route sends the models and the decider. */
		const goesOn = async (router: RoutedConversation) => {
			const from = calls.length;
			to('chat');
			await router.run('Which word?', { signal });
			to('coding');
			await router.run('Now to stork.', { signal });
			return { sent: calls.slice(from), asked: asked.splice(2) };
		};
		const fresh = await goesOn(second);
		const kept = await goesOn(first);

		expect(fresh).toEqual(kept);
		const chat = fresh.sent.find(({ role }) => role === 'chat');
		expect(chat?.sent).toContain('Remember the word heron.');
		const planner = fresh.sent.find(({ role }) => role === 'planner');
		expect(planner?.sent).toContain('Rename heron to crane.');
	});

	it('restores a conversation on its own settings, and leaves behind what it has no route for', async () => {
		const calls = modelAPIs();
		const { decider, asked, to } = steered();
		const workspace = repository();
		const first = await createDefaultRouter({ workspace, decider, logger });
		await first.run('Remember the word heron.', { signal });
		expect(Object.keys(stored(first).routes)).toEqual(['chat', 'coding']);

		const second = await createDefaultRouter({
			provider: 'openai',
			coding: false,
			workspace,
			decider,
			logger,
			restore: stored(first),
		});
		to('chat');
		await second.run('Which word?', { signal });

		expect(calls.map(({ provider }) => provider)).toEqual(['anthropic', 'openai']);
		expect(calls[1]?.sent).toContain('Remember the word heron.');
		expect(asked[1]?.earlier.map(({ request }) => request)).toEqual(['Remember the word heron.']);
		expect(asked[1]?.routes.map(({ name }) => name)).toEqual(['chat']);
		expect(Object.keys(stored(second).routes)).toEqual(['chat']);

		// A change of settings goes on from the restored conversation, as from any other.
		await second.configure({ provider: 'anthropic' });
		await second.run('Are you sure?', { signal });
		expect(calls[2]?.sent).toContain('Remember the word heron.');
	});

	it('holds no conversation of a route on the Agent SDKs, and restores none on them', async () => {
		modelAPIs();
		const { decider } = steered();
		const onModels = await createDefaultRouter({
			workspace: repository(),
			coding: false,
			decider,
			logger,
		});
		await onModels.run('Remember the word heron.', { signal });

		const onSdk = await createDefaultRouter({
			access: 'agent-sdk',
			provider: 'anthropic',
			decider,
			logger,
			restore: stored(onModels),
		});

		expect(stored(onSdk)).toEqual({ ...stored(onModels), routes: {} });
	});

	it('takes no snapshot while a run works', async () => {
		modelAPIs();
		let decide: (() => void) | undefined;
		const decider: RouteDecider = {
			judge: () =>
				new Promise(resolve => {
					decide = () => {
						resolve({ routes: { chat: 1, none: 0 } });
					};
				}),
		};
		const router = await createDefaultRouter({
			workspace: repository(),
			coding: false,
			decider,
			logger,
		});

		// The router is still deciding, so no route works yet.
		const working = router.run('Hello.', { signal });
		expect(() => router.snapshot()).toThrow(RunInProgressError);
		decide?.();
		await working;

		expect(router.snapshot().routing.exchanges).toHaveLength(1);
	});

	it.each<[string, (whole: RoutedConversationSnapshot) => unknown, string]>([
		['a router’s own snapshot', ({ routing }) => routing, 'Its format is'],
		['a route that is not a default one', whole => ({ ...whole, routes: { mine: {} } }), 'routes'],
		['no routing context', whole => ({ ...whole, routing: undefined }), 'routing'],
		[
			'a routing context that is not whole',
			whole => ({ ...whole, routing: { ...whole.routing, exchanges: 1 } }),
			'The routing part: exchanges',
		],
		[
			'a chat that is not one',
			whole => ({ ...whole, routes: { chat: whole.routes.coding } }),
			"The chat route's part: Its format is",
		],
		[
			'a coding whose role is not whole',
			({ routes, ...whole }) => ({
				...whole,
				routes: {
					coding: { ...routes.coding, roles: { ...routes.coding?.roles, planner: {} } },
				},
			}),
			"The coding route's part: The planner's conversation: Its format is",
		],
	])('refuses %s before it builds a route', async (_, change, cause) => {
		modelAPIs();
		const workspace = repository();
		const { decider } = steered();
		const whole = stored(await createDefaultRouter({ workspace, decider, logger }));
		vi.mocked(Anthropic).mockClear();
		vi.mocked(OpenAI).mockClear();
		const restore = change(whole) as RoutedConversationSnapshot;

		// Refused even where the router would leave that part behind.
		const refused = createDefaultRouter({ workspace, coding: false, decider, logger, restore });

		await expect(refused).rejects.toBeInstanceOf(InvalidSnapshotError);
		await expect(refused).rejects.toMatchObject({
			cause: expect.stringContaining(cause) as string,
		});
		expect(vi.mocked(Anthropic)).not.toHaveBeenCalled();
		expect(vi.mocked(OpenAI)).not.toHaveBeenCalled();
	});

	it('refuses a part of a later release’s version, with the version', async () => {
		modelAPIs();
		const { decider } = steered();
		const workspace = repository();
		const whole = stored(await createDefaultRouter({ workspace, decider, logger }));
		const chat = { ...whole.routes.chat, version: 2 };
		const restore = { ...whole, routes: { chat } } as unknown as RoutedConversationSnapshot;

		const refused = createDefaultRouter({ workspace, decider, logger, restore });

		await expect(refused).rejects.toBeInstanceOf(UnsupportedSnapshotVersionError);
		await expect(refused).rejects.toMatchObject({ version: 2 });
	});

	it('refuses to change the settings while a run works', async () => {
		modelAPIs();
		let release: () => void = () => undefined;
		const held = new Promise<void>(resolve => {
			release = resolve;
		});
		const decider: RouteDecider = {
			judge: async () => {
				await held;
				return { routes: { chat: 1, coding: 0, none: 0 } };
			},
		};
		const router = await createDefaultRouter({ workspace: repository(), decider, logger });

		const running = router.run('Hello.', { signal });
		await expect(router.configure({ provider: 'openai' })).rejects.toBeInstanceOf(
			RunInProgressError,
		);
		release();
		await running;
	});

	it("runs each role at its effort for the request's complexity, across settings and routers", async () => {
		const calls = modelAPIs();
		const levels: TaskComplexity[] = ['trivial', 'very_complex', 'trivial', 'trivial'];
		const decider: RouteDecider = {
			judge: question => {
				const level = levels.shift();
				return Promise.resolve({
					routes: { chat: 0, coding: 1, none: 0 },
					...(question.earlier.length > 0
						? { continues: { earlier: question.earlier.map(() => 0), fresh: 1 } }
						: {}),
					complexity: {
						trivial: level === 'trivial' ? 1 : 0,
						simple: 0,
						complex: 0,
						very_complex: level === 'very_complex' ? 1 : 0,
					},
				});
			},
		};
		const effortByComplexity = { trivial: 'low', very_complex: 'max' } as const;
		const roles: DefaultRouteRoles = {
			planner: {
				provider: 'openai',
				model: 'gpt-6-luna',
				reasoningEffort: 'medium',
				effortByComplexity,
			},
			reviewer: {
				provider: 'anthropic',
				model: 'sonnet',
				reasoningEffort: 'high',
				effortByComplexity,
			},
		};
		const workspace = repository();
		const efforts = (role: string) =>
			calls
				.splice(0)
				.filter(call => call.role === role)
				.map(({ sent }) => /"effort":"(\w+)"/.exec(sent)?.[1]);
		const router = await createDefaultRouter({ workspace, decider, roles, logger });

		await router.run('Fix a typo.', { signal });
		expect(new Set(efforts('planner'))).toEqual(new Set(['low']));
		await router.run('Migrate the store.', { signal });
		expect(new Set(efforts('reviewer'))).toEqual(new Set(['max']));
		// Another model of the same provider goes on with the conversation, and with its effort.
		const { planner, reviewer } = roles;
		await router.configure({
			roles: { planner, ...(reviewer ? { reviewer: { ...reviewer, model: 'opus' } } : {}) },
		});
		await router.run('Fix another typo.', { signal });
		expect(new Set(efforts('reviewer'))).toEqual(new Set(['max']));

		const restore = stored(router);
		const later = await createDefaultRouter({ workspace, decider, roles, logger, restore });
		await later.run('And another.', { signal });
		expect(new Set(efforts('planner'))).toEqual(new Set(['max']));
	});

	it('refuses a role whose policy its provider does not support, before any request', async () => {
		modelAPIs();
		const { decider } = steered();

		await expect(
			createDefaultRouter({
				workspace: repository(),
				decider,
				logger,
				roles: {
					executor: {
						provider: 'openai',
						model: 'gpt-6-luna',
						reasoningEffort: 'high',
						effortByComplexity: { very_complex: 'ultra' },
					},
				},
			}),
		).rejects.toBeInstanceOf(InvalidAgentConfigError);
	});

	it('stops on a provider that is unavailable, and moves to no other on its own', async () => {
		const calls = modelAPIs(new Set(['anthropic']));
		const { decider, asked } = steered();
		const router = await createDefaultRouter({
			workspace: repository(),
			coding: false,
			decider,
			logger,
		});

		const failure = await router.run('Explain the parser.', { signal }).catch((e: unknown) => e);

		expect(failure).toBeInstanceOf(UnrecoverableError);
		expect((failure as Error).message).toBe('Claude rejected the request');
		// Anthropic was refused, and nothing went to OpenAI in its place.
		expect(calls.map(({ provider }) => provider)).toEqual(['anthropic']);

		await router.configure({ provider: 'openai' });
		await router.run('Go on with it.', { signal });

		// The stopped request stays in the conversation, with what stopped it.
		expect(asked[1]?.earlier).toEqual([
			{
				request: 'Explain the parser.',
				answer: expect.stringMatching(
					/^The run stopped before it finished: Claude rejected the request\./,
				) as string,
				route: 'chat',
			},
		]);
		expect(calls.map(({ provider }) => provider)).toEqual(['anthropic', 'openai']);
	});
});
