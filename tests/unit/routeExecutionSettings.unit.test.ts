import Anthropic, { APIError as AnthropicAPIError } from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RunInProgressError } from '../../src/agent/domain/oneRunAtATime.ts';
import {
	createDefaultRouter,
	type ExecutionSettings,
} from '../../src/factory/infrastructure/defaultRouterFactory.ts';
import type { AgentProvider } from '../../src/factory/infrastructure/types.ts';
import type {
	RouteDecider,
	RouteJudgement,
	RouteQuestion,
} from '../../src/routing/domain/router.ts';
import { InvalidAgentConfigError, UnrecoverableError } from '../../src/shared/domain/errors.ts';
import { InvalidSnapshotError } from '../../src/agent/domain/snapshot.ts';
import type { RoutingSnapshot } from '../../src/routing/domain/routingSnapshot.ts';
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

	it('goes on from an earlier router’s routing context, on its own settings', async () => {
		const calls = modelAPIs();
		const { decider, asked } = steered();
		const workspace = repository();
		const first = await createDefaultRouter({ workspace, decider, logger });
		await first.run('Remember the word heron.', { signal });
		const restore = JSON.parse(JSON.stringify(first.snapshot())) as RoutingSnapshot;

		const second = await createDefaultRouter({
			provider: 'openai',
			coding: false,
			workspace,
			decider,
			logger,
			restore,
		});
		await second.run('Which word?', { signal });

		expect(asked[1]?.earlier).toEqual([
			{ request: 'Remember the word heron.', answer: everyRole, route: 'chat' },
		]);
		// The snapshot brings back neither the settings nor the routes of the earlier router.
		expect(asked[1]?.routes.map(({ name }) => name)).toEqual(['chat']);
		expect(calls.map(({ provider }) => provider)).toEqual(['anthropic', 'openai']);
		// `configure` keeps the restored context, as it keeps any other.
		await second.configure({ provider: 'anthropic' });
		expect(second.snapshot().exchanges.map(({ request }) => request)).toEqual([
			'Remember the word heron.',
			'Which word?',
		]);
	});

	it('refuses a snapshot it cannot restore before it builds a route', async () => {
		modelAPIs();
		const restore = { format: 'mikode-harness/session', version: 1 } as unknown as RoutingSnapshot;

		await expect(
			createDefaultRouter({ workspace: repository(), logger, restore }),
		).rejects.toBeInstanceOf(InvalidSnapshotError);
		expect(vi.mocked(Anthropic)).not.toHaveBeenCalled();
		expect(vi.mocked(OpenAI)).not.toHaveBeenCalled();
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
