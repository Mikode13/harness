import Anthropic from '@anthropic-ai/sdk';
import type { Message as AnthropicMessage } from '@anthropic-ai/sdk/resources/messages';
import { query } from '@anthropic-ai/claude-agent-sdk';
import type { Query } from '@anthropic-ai/claude-agent-sdk';
import { Codex } from '@openai/codex-sdk';
import type { Thread, ThreadEvent } from '@openai/codex-sdk';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Agent, AgentResponse } from '../../src/agent/domain/agent.ts';
import {
	createDefaultRouter,
	type RouteAccess,
} from '../../src/factory/infrastructure/defaultRouterFactory.ts';
import type { AgentProvider } from '../../src/factory/infrastructure/types.ts';
import {
	noRouteAnswer,
	type RouteDecider,
	type RouteJudgement,
	type RouteQuestion,
} from '../../src/routing/domain/router.ts';
import { InvalidAgentConfigError } from '../../src/shared/domain/errors.ts';
import { createWorkflow } from '../../src/factory/infrastructure/workflowFactory.ts';
import { defineWorkflowStages } from '../../src/workflow/domain/workflow.ts';
import { workflowAsAgent } from '../../src/workflow/domain/workflowAsAgent.ts';
import { fakeClaudeSdk } from '../support/fakeClaudeSdk.ts';

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: vi.fn() }));
vi.mock('@openai/codex-sdk', () => ({ Codex: vi.fn() }));
vi.mock('openai', async importOriginal => ({
	...(await importOriginal<Record<string, unknown>>()),
	default: vi.fn(),
}));
vi.mock('@anthropic-ai/sdk', async importOriginal => ({
	...(await importOriginal<Record<string, unknown>>()),
	default: vi.fn(),
}));

const signal = new AbortController().signal;
const logger = () => ({ warn: vi.fn() });

/** A decider that answers each judgement in turn and keeps what it was asked. */
function scripted(...judgements: RouteJudgement[]) {
	const asked: RouteQuestion[] = [];
	const decider: RouteDecider = {
		judge: question => {
			asked.push(question);
			const next = judgements.shift();
			if (!next) throw new Error('no judgement left');
			return Promise.resolve(next);
		},
	};
	return { decider, asked };
}

/** Every Claude API call answers `text`; returns the spy that records each request. */
function claudeAPIReplying(text: string) {
	const create = vi.fn<(params: unknown, options: unknown) => Promise<AnthropicMessage>>(() =>
		Promise.resolve({
			stop_reason: 'end_turn',
			content: [{ type: 'text', text, citations: null }],
			usage: {
				input_tokens: 1,
				cache_read_input_tokens: 0,
				cache_creation_input_tokens: 0,
				output_tokens: 1,
			},
		} as unknown as AnthropicMessage),
	);
	vi.mocked(Anthropic).mockImplementation(function () {
		return fakeClaudeSdk(create);
	});
	return create;
}

function claudeSDKReplying(text: string) {
	const messages = [
		{
			duration_ms: 1000,
			result: text,
			session_id: 'session-1',
			subtype: 'success',
			type: 'result',
			usage: { input_tokens: 1, output_tokens: 1 },
		},
	];
	vi.mocked(query).mockImplementation(() => {
		let index = 0;
		const iterator = {
			next: () =>
				Promise.resolve(
					index < messages.length
						? { done: false, value: messages[index++] }
						: { done: true, value: undefined },
				),
			[Symbol.asyncIterator]() {
				return this;
			},
		};
		return {
			close: vi.fn(),
			[Symbol.asyncIterator]() {
				return iterator;
			},
		} as unknown as Query;
	});
}

/** Every Codex thread replies with `text`; returns the spy that records each thread's options. */
function codexReplying(text: string) {
	const thread = {
		runStreamed: vi.fn(() =>
			Promise.resolve({
				events: (async function* (): AsyncGenerator<ThreadEvent> {
					await Promise.resolve();
					yield { type: 'item.completed', item: { id: 'message', text, type: 'agent_message' } };
					yield {
						type: 'turn.completed',
						usage: {
							cached_input_tokens: 0,
							cache_write_input_tokens: 0,
							input_tokens: 1,
							output_tokens: 1,
							reasoning_output_tokens: 0,
						},
					};
				})(),
			}),
		),
	} as unknown as Thread;
	const startThread = vi.fn<(options: unknown) => Thread>(() => thread);
	vi.mocked(Codex).mockImplementation(function () {
		return { startThread } as unknown as Codex;
	});
	return startThread;
}

/** The names of the tools a Claude API request offered. */
function offeredTools(create: ReturnType<typeof claudeAPIReplying>, call = 0): string[] {
	const params = create.mock.calls[call]?.[0] as { tools?: { name: string }[] } | undefined;
	return (params?.tools ?? []).map(({ name }) => name);
}

/** A non-coding workflow of the consumer's, as a route takes it. */
function interviews() {
	const stage = defineWorkflowStages<{ analyse: string }, string>();
	const stages = {
		analyse: stage.code('analyse', {
			run: (input: string) => ({ type: 'complete' as const, result: `Practise: ${input}` }),
		}),
	};
	return workflowAsAgent(createWorkflow({ initialStage: 'analyse', stages, logger: logger() }));
}

let folder: string;
const cwd = process.cwd();

beforeEach(() => {
	folder = realpathSync(mkdtempSync(join(tmpdir(), 'default-router-')));
	writeFileSync(join(folder, 'README.md'), '# Project\n');
});

afterEach(() => {
	process.chdir(cwd);
	rmSync(folder, { recursive: true, force: true });
	vi.clearAllMocks();
	vi.restoreAllMocks();
});

describe('createDefaultRouter', () => {
	it('offers chat, then coding, then the consumer’s routes, and runs the one chosen', async () => {
		const create = claudeAPIReplying('unused');
		const { decider, asked } = scripted({
			routes: { chat: 0.05, coding: 0.05, 'interview-analysis': 0.88, none: 0.02 },
		});
		const router = await createDefaultRouter({
			workspace: { roots: [{ path: folder, access: 'write' }] },
			routes: [
				{
					name: 'interview-analysis',
					description: 'Analyses an interview transcript.',
					agent: interviews(),
				},
			],
			decider,
			logger: logger(),
		});

		const response = await router.run('closures', { signal });

		expect(asked[0]?.routes.map(({ name }) => name)).toEqual([
			'chat',
			'coding',
			'interview-analysis',
		]);
		expect(asked[0]?.routes.every(({ description }) => description.length > 0)).toBe(true);
		expect(response).toMatchObject({
			response: 'Practise: closures',
			route: { decision: 'route', route: 'interview-analysis' },
		});
		expect(create).not.toHaveBeenCalled();
	});

	it('chats on the model API with tools that only read the workspace', async () => {
		const create = claudeAPIReplying('It parses the config.');
		const { decider } = scripted({ routes: { chat: 0.9, coding: 0.08, none: 0.02 } });
		const router = await createDefaultRouter({
			workspace: { roots: [{ path: folder, access: 'write' }] },
			decider,
			logger: logger(),
		});

		const response = await router.run('What does this project do?', { signal });

		expect(response).toMatchObject({
			response: 'It parses the config.',
			route: { decision: 'route', route: 'chat' },
		});
		const tools = offeredTools(create);
		expect(tools).toEqual(expect.arrayContaining(['readFile', 'listFiles', 'searchText']));
		expect(tools.filter(name => /edit|write|delete|patch|command/i.test(name))).toEqual([]);
	});

	it('leaves coding out with coding: false, and chat and the consumer’s routes still run', async () => {
		claudeAPIReplying('Here is an opinion.');
		const { decider, asked } = scripted(
			{ routes: { chat: 0.9, 'interview-analysis': 0.08, none: 0.02 } },
			{ routes: { chat: 0.1, 'interview-analysis': 0.85, none: 0.05 } },
			{ routes: { chat: 0.2, 'interview-analysis': 0.1, none: 0.7 } },
		);
		const router = await createDefaultRouter({
			workspace: { roots: [{ path: folder, access: 'write' }] },
			coding: false,
			routes: [
				{
					name: 'interview-analysis',
					description: 'Analyses an interview transcript.',
					agent: interviews(),
				},
			],
			decider,
			logger: logger(),
		});

		const chat = await router.run('Is this design sound?', { signal });
		const workflow = await router.run('generics', { signal });
		const change = await router.run('Rename the parser module.', { signal });

		expect(asked[0]?.routes.map(({ name }) => name)).toEqual(['chat', 'interview-analysis']);
		expect(chat.response).toBe('Here is an opinion.');
		expect(workflow.response).toBe('Practise: generics');
		expect(change).toMatchObject({
			response: noRouteAnswer,
			route: { decision: 'not_applicable', reason: 'no_route' },
		});
	});

	it('builds the routes on the Agent SDKs, with a chat that only reads', async () => {
		process.chdir(folder);
		claudeSDKReplying('An answer.');
		const startThread = codexReplying('done');
		const { decider } = scripted({ routes: { chat: 0.9, coding: 0.08, none: 0.02 } });
		const router = await createDefaultRouter({
			access: 'agent-sdk',
			autoApprove: true,
			decider,
			logger: logger(),
		});

		const response = await router.run('Why is the build slow?', { signal });

		expect(response.response).toBe('An answer.');
		const { prompt, options } = vi.mocked(query).mock.calls[0]?.[0] ?? {};
		expect(options).toMatchObject({ tools: ['Read', 'Glob', 'Grep'] });
		// autoApprove reaches only the coding route.
		expect(options).not.toHaveProperty('permissionMode');
		expect(prompt).toMatch(/^You talk with the user[\s\S]*Why is the build slow\?$/);
		// The coding route's Codex roles, built for the run that never came, keep autoApprove.
		expect(startThread.mock.calls).toEqual([
			[expect.objectContaining({ sandboxMode: 'danger-full-access' })],
			[expect.objectContaining({ sandboxMode: 'danger-full-access' })],
		]);
	});

	it('builds the roles it is given on the Agent SDKs', async () => {
		process.chdir(folder);
		claudeSDKReplying('An answer.');
		const startThread = codexReplying('done');
		const { decider } = scripted({ routes: { chat: 0.9, coding: 0.08, none: 0.02 } });
		const router = await createDefaultRouter({
			access: 'agent-sdk',
			roles: {
				chat: { provider: 'anthropic', model: 'sonnet', reasoningEffort: 'low' },
				executor: { provider: 'openai', model: 'gpt-5.6-terra', reasoningEffort: 'medium' },
			},
			decider,
			logger: logger(),
		});

		await router.run('Why is the build slow?', { signal });

		const { options } = vi.mocked(query).mock.calls[0]?.[0] ?? {};
		expect(options?.model).toMatch(/sonnet/);
		// The planner keeps the default mix's; the executor runs on the model it is given.
		expect(startThread.mock.calls).toEqual([
			[expect.objectContaining({ model: 'gpt-5.6-sol', modelReasoningEffort: 'high' })],
			[expect.objectContaining({ model: 'gpt-5.6-terra', modelReasoningEffort: 'medium' })],
		]);
	});

	it('rejects a workspace on the Agent SDKs, an unknown access or provider, and a taken name', async () => {
		await expect(
			createDefaultRouter({
				access: 'agent-sdk',
				workspace: { roots: [{ path: folder, access: 'write' }] },
			}),
		).rejects.toThrow(InvalidAgentConfigError);
		await expect(createDefaultRouter({ access: 'cloud' as RouteAccess })).rejects.toThrow(
			InvalidAgentConfigError,
		);
		await expect(createDefaultRouter({ provider: 'astra' as AgentProvider })).rejects.toThrow(
			InvalidAgentConfigError,
		);
		const agent: Agent = {
			run: (): Promise<AgentResponse> => Promise.resolve({ response: '', duration: 0 }),
		};
		await expect(
			createDefaultRouter({
				workspace: { roots: [{ path: folder, access: 'write' }] },
				routes: [{ name: 'chat', description: 'Another chat.', agent }],
				logger: logger(),
			}),
		).rejects.toThrow(InvalidAgentConfigError);
		// The coding route left out keeps its name.
		await expect(
			createDefaultRouter({
				workspace: { roots: [{ path: folder, access: 'write' }] },
				coding: false,
				routes: [{ name: 'coding', description: 'Another workflow.', agent }],
				logger: logger(),
			}),
		).rejects.toThrow(/"coding" is the name of a default route/);
	});
});
