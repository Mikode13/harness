import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	createLLMAgent,
	createLLMOrchestrator,
} from '../../src/factory/infrastructure/agentLLMFactory.ts';
import type { TaskComplexity } from '../../src/agent/domain/complexity.ts';
import { InvalidAgentConfigError } from '../../src/shared/domain/errors.ts';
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

const logger = { warn: vi.fn() };
const folders: string[] = [];

afterEach(() => {
	for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
	vi.clearAllMocks();
});

/** A plan of one phase, its report, and its approval: an answer every role accepts. */
const everyRole = JSON.stringify({
	summary: 'plan',
	phases: [{ goal: 'Change it', files: [], done: 'It is changed' }],
	status: 'done',
	decision: 'approved',
});

interface Request {
	model?: string;
	instructions?: string;
	reasoning?: { effort?: string };
}

/** The model and effort each role's requests named, by the role its instructions name. */
function openAIRecording(): Record<string, { model?: string; effort?: string }> {
	const seen: Record<string, { model?: string; effort?: string }> = {};
	const create = vi.fn((request: Request) => {
		const role = /^You are the (\w+) agent/.exec(request.instructions ?? '')?.[1] ?? 'other';
		seen[role] = {
			...(request.model === undefined ? {} : { model: request.model }),
			...(request.reasoning?.effort === undefined ? {} : { effort: request.reasoning.effort }),
		};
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
		return { responses: { create } } as unknown as OpenAI;
	});
	return seen;
}

function repository(): { roots: { path: string; access: 'write' }[]; stateDirectory: string } {
	const parent = realpathSync(mkdtempSync(join(tmpdir(), 'harness-role-models-')));
	folders.push(parent);
	const repo = join(parent, 'repo');
	execFileSync('git', ['init', '--quiet', repo]);
	return { roots: [{ path: repo, access: 'write' }], stateDirectory: join(parent, 'state') };
}

describe('createLLMOrchestrator roles', () => {
	it("runs each role it names on its model and effort, and the others on the provider's", async () => {
		const seen = openAIRecording();
		const orchestrator = await createLLMOrchestrator({
			provider: 'openai',
			workspace: repository(),
			logger,
			roles: {
				executor: { provider: 'openai', model: 'gpt-5.6-terra', reasoningEffort: 'medium' },
				planner: { provider: 'openai', model: 'gpt-6.2-sol', reasoningEffort: 'high' },
			},
		});
		await orchestrator.run('Change it', { signal: new AbortController().signal });

		expect(seen).toMatchObject({
			planner: { model: 'gpt-6.2-sol', effort: 'high' },
			executor: { model: 'gpt-5.6-terra', effort: 'medium' },
			reviewer: { model: 'gpt-5.6-sol', effort: 'high' },
		});
	});

	it.each([
		['not an object', 'reviewer'],
		[
			'a role that does not exist',
			{ critic: { provider: 'openai', model: 'gpt-6-astra', reasoningEffort: 'high' } },
		],
		[
			'a name every object inherits',
			{ constructor: { provider: 'openai', model: 'gpt-6-astra', reasoningEffort: 'high' } },
		],
		[
			'__proto__ from parsed JSON',
			JSON.parse(
				'{ "__proto__": { "provider": "openai", "model": "x", "reasoningEffort": "high" } }',
			),
		],
		['a role with no model', { reviewer: { provider: 'openai', reasoningEffort: 'high' } }],
		[
			'a role on an unknown provider',
			{ reviewer: { provider: 'acme', model: 'x', reasoningEffort: 'high' } },
		],
	])('refuses roles that are %s', async (_, roles) => {
		openAIRecording();

		await expect(
			createLLMOrchestrator({
				provider: 'openai',
				workspace: repository(),
				logger,
				roles: roles as never,
			}),
		).rejects.toBeInstanceOf(InvalidAgentConfigError);
	});

	it('refuses a model its provider does not support', async () => {
		openAIRecording();

		await expect(
			createLLMOrchestrator({
				provider: 'openai',
				workspace: repository(),
				logger,
				roles: { reviewer: { provider: 'openai', model: 'opus', reasoningEffort: 'high' } },
			}),
		).rejects.toBeInstanceOf(InvalidAgentConfigError);
	});
});

interface ClaudeRequest {
	system?: string | { text: string }[];
	cache_control?: { type: string; ttl?: string };
	output_config?: { effort?: string };
}

/** The cache mark and the effort of each role's Claude requests, by the role its instructions name. */
function claudeRecording(): Record<
	string,
	{ cache: ClaudeRequest['cache_control']; effort: string | undefined }
> {
	const seen: ReturnType<typeof claudeRecording> = {};
	const create = vi.fn((params: unknown) => {
		const request = params as ClaudeRequest;
		const system =
			typeof request.system === 'string' ? request.system : (request.system?.[0]?.text ?? '');
		const role = /^You are the (\w+) agent/.exec(system)?.[1] ?? 'other';
		seen[role] = { cache: request.cache_control, effort: request.output_config?.effort };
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
		return fakeClaudeSdk(create);
	});
	return seen;
}

describe("the default mix's efforts", () => {
	const effortsOf = async (
		complexity: TaskComplexity | undefined,
		options: Parameters<typeof createLLMOrchestrator>[0] = {},
	) => {
		const openAI = openAIRecording();
		const claude = claudeRecording();
		const orchestrator = await createLLMOrchestrator({
			workspace: repository(),
			logger,
			...options,
		});
		await orchestrator.run('Change it', { signal: new AbortController().signal, complexity });
		return ['planner', 'executor', 'reviewer'].map(
			role => openAI[role]?.effort ?? claude[role]?.effort,
		);
	};

	it.each([
		[undefined, ['high', 'xhigh', 'high']],
		['trivial', ['medium', 'medium', 'medium']],
		['simple', ['medium', 'medium', 'medium']],
		['complex', ['high', 'high', 'high']],
		['very_complex', ['high', 'xhigh', 'xhigh']],
	] as const)('follow a task of complexity %s', async (complexity, efforts) => {
		expect(await effortsOf(complexity)).toEqual(efforts);
	});

	it('leave a role the consumer names, and a mix of one provider, at their own', async () => {
		const executor = {
			provider: 'openai',
			model: 'gpt-6-luna',
			reasoningEffort: 'xhigh',
		} as const;
		expect(await effortsOf('simple', { roles: { executor } })).toEqual([
			'medium',
			'xhigh',
			'medium',
		]);
		expect(await effortsOf('simple', { provider: 'openai' })).toEqual(['high', 'xhigh', 'high']);
	});
});

describe('createLLMOrchestrator cacheLifetime', () => {
	it('keeps the cache of each role it names for that long, and five minutes for the others', async () => {
		const seen = claudeRecording();
		const orchestrator = await createLLMOrchestrator({
			provider: 'anthropic',
			workspace: repository(),
			logger,
			cacheLifetime: { reviewer: '1h' },
		});
		await orchestrator.run('Change it', { signal: new AbortController().signal });

		expect(seen).toMatchObject({
			planner: { cache: { type: 'ephemeral' } },
			executor: { cache: { type: 'ephemeral' } },
			reviewer: { cache: { type: 'ephemeral', ttl: '1h' } },
		});
		expect(seen.planner?.cache).not.toHaveProperty('ttl');
		expect(seen.executor?.cache).not.toHaveProperty('ttl');
	});

	it.each([
		['not an object', '1h'],
		['a role that does not exist', { critic: '1h' }],
		['a lifetime Claude does not have', { reviewer: '15m' }],
		['a role on OpenAI', { planner: '1h' }],
	])('refuses a cacheLifetime that is %s', async (_, cacheLifetime) => {
		openAIRecording();
		claudeRecording();

		// The default mix: OpenAI plans and executes, Anthropic reviews.
		await expect(
			createLLMOrchestrator({
				workspace: repository(),
				logger,
				cacheLifetime: cacheLifetime as never,
			}),
		).rejects.toBeInstanceOf(InvalidAgentConfigError);
	});
});

describe('createLLMAgent cacheLifetime', () => {
	it('refuses one for an agent on OpenAI', () => {
		openAIRecording();

		expect(() =>
			createLLMAgent('openai', { systemPrompt: 'Be brief.', cacheLifetime: '1h', logger }),
		).toThrow(InvalidAgentConfigError);
	});
});
