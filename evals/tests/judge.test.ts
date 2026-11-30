import { query } from '@anthropic-ai/claude-agent-sdk';
import { Codex } from '@openai/codex-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultJudges, judges } from '../lib/judge.ts';

// The agent SDKs are faked: the judges reach no provider here.
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: vi.fn() }));
vi.mock('@openai/codex-sdk', () => ({ Codex: vi.fn() }));

describe('the judges', () => {
	const saved = { ...process.env };

	beforeEach(() => {
		process.env.ANTHROPIC_API_KEY = 'sk-ant-run';
		process.env.OPENAI_API_KEY = 'sk-run';
		process.env.CODEX_API_KEY = 'sk-codex';
	});

	afterEach(() => {
		process.env = { ...saved };
		vi.clearAllMocks();
	});

	it('asks Opus through the Agent SDK, with no tools and none of the API keys', async () => {
		vi.mocked(query).mockReturnValue(
			(async function* () {
				await Promise.resolve();
				yield { type: 'result', subtype: 'success', result: '{"items":[]}' };
			})() as unknown as ReturnType<typeof query>,
		);

		expect(await judges['opus-sdk']('grade it')).toBe('{"items":[]}');
		const { options } = vi.mocked(query).mock.calls[0]?.[0] ?? {};
		expect(options).toMatchObject({ model: 'claude-opus-5-5', tools: [], settingSources: [] });
		expect(options?.env).not.toHaveProperty('ANTHROPIC_API_KEY');
		expect(options?.env).not.toHaveProperty('OPENAI_API_KEY');
		expect(options?.env?.PATH).toBe(process.env.PATH);
	});

	it('grades on subscriptions alone by default, and on the model APIs only by name', () => {
		expect(defaultJudges).toEqual(['opus-sdk', 'astra-sdk']);
		expect(Object.keys(judges)).toEqual(['opus-sdk', 'astra-sdk', 'opus-llm', 'astra-llm']);
	});

	it('fails when Opus gives no answer', async () => {
		vi.mocked(query).mockReturnValue(
			(async function* () {
				await Promise.resolve();
				yield { type: 'result', subtype: 'error_max_turns', errors: [] };
			})() as unknown as ReturnType<typeof query>,
		);

		await expect(judges['opus-sdk']('grade it')).rejects.toThrow(
			'Opus gave no answer: error_max_turns',
		);
	});

	it('asks Astra through the Codex SDK, read-only, offline and with none of the API keys', async () => {
		const run = vi.fn(() => Promise.resolve({ finalResponse: '{"items":[]}' }));
		const startThread = vi.fn(() => ({ run }));
		vi.mocked(Codex).mockImplementation(function () {
			return { startThread } as unknown as Codex;
		});

		expect(await judges['astra-sdk']('grade it')).toBe('{"items":[]}');
		const env = (vi.mocked(Codex).mock.calls[0]?.[0] as { env: Record<string, string> }).env;
		expect(env).not.toHaveProperty('OPENAI_API_KEY');
		expect(env).not.toHaveProperty('CODEX_API_KEY');
		expect(startThread).toHaveBeenCalledWith(
			expect.objectContaining({
				model: 'gpt-6-astra',
				sandboxMode: 'read-only',
				networkAccessEnabled: false,
				approvalPolicy: 'never',
			}),
		);
		expect(run).toHaveBeenCalledWith('grade it');
	});
});
