import { homedir } from 'node:os';
import { join } from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import type { Query } from '@anthropic-ai/claude-agent-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClaudeAgent } from '../../src/engines/claude/infrastructure/model/claudeAgent.ts';
import type { Agent, ProgressEvent } from '../../src/agent/domain/agent.ts';
import { RunInProgressError } from '../../src/agent/domain/oneRunAtATime.ts';
import {
	InvalidAgentConfigError,
	RecoverableError,
	UnrecoverableError,
} from '../../src/shared/domain/errors.ts';
import { OrchestratorAgent } from '../../src/orchestration/domain/model/orchestratorAgent.ts';
import { ReviewerDecisionValidator } from '../../src/orchestration/infrastructure/model/reviewerDecisionValidator.ts';

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: vi.fn() }));

const sessionId = 'session-1';

function stream(messages: unknown[]): Query {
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
}

function quietlyClosingStream(): {
	query: Query;
	readStarted: Promise<void>;
	close: ReturnType<typeof vi.fn>;
} {
	let finishRead: (() => void) | undefined;
	let markReadStarted: () => void;
	const readStarted = new Promise<void>(resolve => {
		markReadStarted = resolve;
	});
	const iterator = {
		next: () =>
			new Promise<IteratorResult<unknown>>(resolve => {
				finishRead = () => {
					resolve({ done: true, value: undefined });
				};
				markReadStarted();
			}),
		[Symbol.asyncIterator]() {
			return this;
		},
	};
	const close = vi.fn(() => {
		finishRead?.();
	});

	return {
		query: {
			close,
			[Symbol.asyncIterator]() {
				return iterator;
			},
		} as unknown as Query,
		readStarted,
		close,
	};
}

function assistant(content: unknown[]): unknown {
	return {
		type: 'assistant',
		message: { content },
		session_id: sessionId,
	};
}

function toolUse(id: string, name: string, input: Record<string, unknown>): unknown {
	return { id, input, name, type: 'tool_use' };
}

function toolResult(id: string, toolUseResult?: unknown, isError = false): unknown {
	return {
		message: {
			content: [{ is_error: isError, tool_use_id: id, type: 'tool_result' }],
			role: 'user',
		},
		session_id: sessionId,
		tool_use_result: toolUseResult,
		type: 'user',
	};
}

function result(resultText = 'final answer'): Record<string, unknown> {
	return {
		duration_ms: 1250,
		result: resultText,
		session_id: sessionId,
		subtype: 'success',
		type: 'result',
		usage: {
			input_tokens: 11,
			output_tokens: 7,
			cache_read_input_tokens: 5,
			cache_creation_input_tokens: 3,
		},
	};
}

function createLogger() {
	return { warn: vi.fn() };
}

describe('ClaudeAgent', () => {
	afterEach(() => {
		vi.clearAllMocks();
		vi.restoreAllMocks();
	});

	it('normalizes assistant blocks and completed tool results in stream order', async () => {
		// Measured by the agent, not taken from the SDK's `duration_ms`.
		vi.spyOn(Date, 'now').mockReturnValueOnce(1_000).mockReturnValueOnce(3_500);
		vi.mocked(query).mockReturnValue(
			stream([
				{ type: 'system', subtype: 'init', session_id: sessionId },
				assistant([
					{ text: 'hello', type: 'text' },
					{ thinking: 'considering', type: 'thinking' },
					toolUse('bash', 'Bash', { command: 'echo hello' }),
					{
						id: 'search',
						input: { query: 'Claude SDK' },
						name: 'web_search',
						type: 'server_tool_use',
					},
					toolUse('edit', 'Edit', { file_path: '/tmp/example.ts' }),
					toolUse('write', 'Write', { file_path: '/tmp/new.ts' }),
					toolUse('todos', 'TodoWrite', {
						todos: [
							{ content: 'Ship it', status: 'completed' },
							{ content: 'Review it', status: 'pending' },
						],
					}),
					{
						id: 'mcp',
						input: { value: 1 },
						name: 'lookup',
						server_name: 'catalog',
						type: 'mcp_tool_use',
					},
					toolUse('mcp-2', 'mcp__files__read', {}),
					{
						content: [],
						tool_use_id: 'search',
						type: 'web_search_tool_result',
					},
				]),
				toolResult('bash', { exitCode: 0 }),
				toolResult('edit', { filePath: '/tmp/example.ts' }),
				toolResult('write', { filePath: '/tmp/new.ts', type: 'create' }),
				toolResult('todos'),
				toolResult('mcp'),
				toolResult('mcp-2'),
				result(),
			]),
		);
		const events: ProgressEvent[] = [];

		const response = await new ClaudeAgent({ model: 'sonnet', logger: createLogger() }).run(
			'prompt',
			{ signal: new AbortController().signal, onProgress: event => events.push(event) },
		);

		expect(events).toEqual([
			{ type: 'agentMessage', message: 'hello' },
			{ type: 'reasoning', message: 'considering' },
			{ type: 'search', query: 'Claude SDK' },
			{ type: 'command', command: 'echo hello', exitCode: 0 },
			{ type: 'fileChange', changes: [{ path: '/tmp/example.ts', kind: 'update' }] },
			{ type: 'fileChange', changes: [{ path: '/tmp/new.ts', kind: 'add' }] },
			{
				type: 'todoList',
				items: [
					{ text: 'Ship it', completed: true },
					{ text: 'Review it', completed: false },
				],
			},
			{ type: 'mcpTool', server: 'catalog', tool: 'lookup', status: 'completed' },
			{ type: 'mcpTool', server: 'files', tool: 'read', status: 'completed' },
		]);
		expect(response).toEqual({
			response: 'final answer',
			tokens: { inputTokens: 11, outputTokens: 7, readCacheTokens: 5, writtenCacheTokens: 3 },
			duration: 2.5,
			session: { id: expect.stringMatching(/^[a-z]+-[a-z]+-\d{4}$/) as string },
		});
	});

	it('ignores known SDK messages without narrating or warning', async () => {
		vi.mocked(query).mockReturnValue(
			stream([
				{ type: 'rate_limit_event', session_id: sessionId },
				{ type: 'system', subtype: 'status', session_id: sessionId },
				assistant([
					{ data: 'hidden', type: 'redacted_thinking' },
					{ text: 'visible progress', type: 'text' },
					toolUse('task', 'Task', { prompt: 'look around' }),
				]),
				toolResult('task'),
				result('visible progress'),
			]),
		);
		const callback = vi.fn();
		const logger = createLogger();

		const response = await new ClaudeAgent({ model: 'sonnet', logger }).run('prompt', {
			signal: new AbortController().signal,
			onProgress: callback,
		});

		expect(callback).toHaveBeenCalledTimes(1);
		expect(callback).toHaveBeenCalledWith({ type: 'agentMessage', message: 'visible progress' });
		expect(response.response).toBe('visible progress');
		expect(logger.warn).not.toHaveBeenCalled();
	});

	it('narrates what it read, listed and searched, and which file a completed read read', async () => {
		vi.mocked(query).mockReturnValue(
			stream([
				assistant([
					toolUse('read', 'Read', { file_path: '/repo/src/a.ts', offset: 10 }),
					toolUse('home', 'Read', { file_path: '~/notes.md' }),
					toolUse('refused', 'Read', { file_path: '/etc/passwd' }),
					toolUse('list', 'Glob', { pattern: '**/*.ts' }),
					toolUse('search', 'Grep', { pattern: 'retry', path: 'src' }),
				]),
				toolResult('read'),
				toolResult('home'),
				toolResult('refused', undefined, true),
				toolResult('list'),
				toolResult('search'),
				result(),
			]),
		);
		const events: ProgressEvent[] = [];

		await new ClaudeAgent({ model: 'sonnet', logger: createLogger() }).run('prompt', {
			signal: new AbortController().signal,
			onProgress: event => events.push(event),
		});

		expect(events).toEqual([
			{
				type: 'tool',
				id: 'read',
				name: 'Read',
				summary: '/repo/src/a.ts',
				status: 'completed',
				file: '/repo/src/a.ts',
			},
			{
				type: 'tool',
				id: 'home',
				name: 'Read',
				summary: '~/notes.md',
				status: 'completed',
				file: join(homedir(), 'notes.md'),
			},
			{ type: 'tool', id: 'refused', name: 'Read', summary: '/etc/passwd', status: 'error' },
			{ type: 'tool', id: 'list', name: 'Glob', summary: '**/*.ts', status: 'completed' },
			{ type: 'tool', id: 'search', name: 'Grep', summary: 'retry in src', status: 'completed' },
		]);
	});

	it('narrates a compaction with the size of the context it compacted', async () => {
		vi.mocked(query).mockReturnValue(
			stream([
				{
					type: 'system',
					subtype: 'compact_boundary',
					compact_metadata: { trigger: 'auto', pre_tokens: 160000 },
					session_id: sessionId,
				},
				result(),
			]),
		);
		const callback = vi.fn();

		await new ClaudeAgent({ model: 'sonnet', logger: createLogger() }).run('prompt', {
			signal: new AbortController().signal,
			onProgress: callback,
		});

		expect(callback).toHaveBeenCalledWith({
			type: 'compaction',
			by: 'provider',
			reason: 'threshold',
			contextTokens: 160000,
		});
	});

	describe('warnings for what the SDK sends but the adapter does not understand', () => {
		it.each([
			[
				'an unknown message type',
				{ type: 'brand_new_message', session_id: sessionId },
				'Unknown Claude message type',
			],
			[
				'an unknown system message',
				{ type: 'system', subtype: 'brand_new_subtype', session_id: sessionId },
				'Unknown Claude system message',
			],
		])('warns about %s and keeps the turn going', async (_case, message, warning) => {
			vi.mocked(query).mockReturnValue(stream([message, result()]));
			const logger = createLogger();

			const response = await new ClaudeAgent({ model: 'sonnet', logger }).run('prompt', {
				signal: new AbortController().signal,
			});

			expect(logger.warn).toHaveBeenCalledWith(message, warning);
			expect(response.response).toBe('final answer');
		});

		it('warns about an unknown content block and keeps narrating the rest', async () => {
			const unknownBlock = { type: 'brand_new_block' };
			vi.mocked(query).mockReturnValue(
				stream([assistant([unknownBlock, { text: 'hello', type: 'text' }]), result()]),
			);
			const logger = createLogger();
			const callback = vi.fn();

			await new ClaudeAgent({ model: 'sonnet', logger }).run('prompt', {
				signal: new AbortController().signal,
				onProgress: callback,
			});

			expect(logger.warn).toHaveBeenCalledWith(unknownBlock, 'Unknown Claude content block');
			expect(callback).toHaveBeenCalledWith({ type: 'agentMessage', message: 'hello' });
		});

		it.each([
			'api_retry',
			'model_refusal_fallback',
			'permission_denied',
			'mirror_error',
			'session_writes_lost',
		])('warns about a %s failure the SDK absorbed', async subtype => {
			const message = { type: 'system', subtype, session_id: sessionId };
			vi.mocked(query).mockReturnValue(stream([message, result()]));
			const logger = createLogger();

			const response = await new ClaudeAgent({ model: 'sonnet', logger }).run('prompt', {
				signal: new AbortController().signal,
			});

			expect(logger.warn).toHaveBeenCalledWith(
				message,
				'Claude reported a failure without failing the turn',
			);
			expect(response.response).toBe('final answer');
		});
	});

	// The turn's work stands; only its accounting is unknown, and the warning says so.
	it('keeps a turn that ended without a result message, without tokens', async () => {
		vi.mocked(query).mockReturnValue(stream([assistant([{ text: 'partial', type: 'text' }])]));
		const logger = createLogger();

		const response = await new ClaudeAgent({ model: 'sonnet', logger }).run('prompt', {
			signal: new AbortController().signal,
		});

		expect(response.tokens).toBeUndefined();
		expect(logger.warn).toHaveBeenCalledWith(
			'Claude ended a turn without a result message; its usage is unknown',
		);
	});

	it('rejects a run while another works on its session, without sending it', async () => {
		let open: () => void = () => undefined;
		const opened = new Promise<void>(resolve => {
			open = resolve;
		});
		const messages = stream([result('first')])[Symbol.asyncIterator]();
		let waited = false;
		const gated = {
			close: vi.fn(),
			[Symbol.asyncIterator]() {
				return {
					next: async () => {
						if (!waited) {
							waited = true;
							await opened;
						}
						return messages.next();
					},
				};
			},
		} as unknown as Query;
		vi.mocked(query).mockReturnValueOnce(gated);
		const agent = new ClaudeAgent({ model: 'sonnet', logger: createLogger() });
		const signal = new AbortController().signal;

		const running = agent.run('first prompt', { signal });
		await expect(agent.run('second prompt', { signal })).rejects.toBeInstanceOf(RunInProgressError);

		expect(query).toHaveBeenCalledOnce();
		open();
		await expect(running).resolves.toMatchObject({ response: 'first' });
	});

	it('preserves session continuity and result metadata, sending the model the alias pins', async () => {
		const secondSessionId = 'session-2';
		vi.mocked(query)
			.mockReturnValueOnce(stream([result('first')]))
			.mockReturnValueOnce(stream([{ ...result('second'), session_id: secondSessionId }]));
		const agent = new ClaudeAgent({
			model: 'sonnet',
			autoApprove: true,
			reasoningEffort: 'low',
			logger: createLogger(),
		});
		const signal = new AbortController().signal;
		const callback = vi.fn();

		await agent.run('first prompt', { signal, onProgress: callback });
		await agent.run('second prompt', { signal, onProgress: callback });

		expect(query).toHaveBeenNthCalledWith(2, {
			prompt: 'second prompt',
			options: {
				allowDangerouslySkipPermissions: true,
				cwd: process.cwd(),
				effort: 'low',
				model: 'claude-sonnet-5-5',
				permissionMode: 'bypassPermissions',
				resume: sessionId,
			},
		});
	});

	// A run is bounded by the caller's signal, as with Codex; see docs/decisions.md.
	it('sets no turn limit of its own', async () => {
		vi.mocked(query).mockReturnValue(stream([result()]));

		await new ClaudeAgent({ model: 'sonnet', logger: createLogger() }).run('prompt', {
			signal: new AbortController().signal,
		});

		expect(vi.mocked(query).mock.calls[0]?.[0].options).not.toHaveProperty('maxTurns');
	});

	it('keeps permission checks enabled by default', async () => {
		vi.mocked(query).mockReturnValue(stream([result()]));

		await new ClaudeAgent({ model: 'sonnet', logger: createLogger() }).run('prompt', {
			signal: new AbortController().signal,
		});

		expect(query).toHaveBeenCalledWith({
			prompt: 'prompt',
			options: {
				cwd: process.cwd(),
				effort: 'high',
				model: 'claude-sonnet-5-5',
				resume: undefined,
			},
		});
	});

	describe('cancellation', () => {
		it('rejects an already-cancelled run without starting a query', async () => {
			vi.mocked(query).mockReturnValue(stream([]));
			const controller = new AbortController();
			controller.abort();

			const run = new ClaudeAgent({ model: 'sonnet', logger: createLogger() }).run('prompt', {
				signal: controller.signal,
			});

			await expect(run).rejects.toBe(controller.signal.reason);
			expect(query).not.toHaveBeenCalled();
		});

		it('rejects when cancellation closes the stream without an SDK error', async () => {
			const closingStream = quietlyClosingStream();
			vi.mocked(query).mockReturnValue(closingStream.query);
			const controller = new AbortController();
			const run = new ClaudeAgent({ model: 'sonnet', logger: createLogger() }).run('prompt', {
				signal: controller.signal,
			});

			await closingStream.readStarted;
			controller.abort();

			await expect(run).rejects.toBe(controller.signal.reason);
			expect(closingStream.close).toHaveBeenCalledOnce();
		});

		it('does not close a completed stream when its signal is later cancelled', async () => {
			const completedStream = stream([result()]);
			const close = vi.spyOn(completedStream, 'close');
			vi.mocked(query).mockReturnValue(completedStream);
			const controller = new AbortController();

			await new ClaudeAgent({ model: 'sonnet', logger: createLogger() }).run('prompt', {
				signal: controller.signal,
			});
			controller.abort();

			expect(close).not.toHaveBeenCalled();
		});

		it('stops an orchestrator when its Claude reviewer is cancelled mid-turn', async () => {
			const closingStream = quietlyClosingStream();
			vi.mocked(query)
				.mockReturnValueOnce(closingStream.query)
				.mockReturnValue(stream([result('{"decision":"approved"}')]));
			const completedAgent: Agent = {
				run: vi.fn().mockResolvedValue({
					response: 'completed',
					tokens: { inputTokens: 1, outputTokens: 1, readCacheTokens: 0, writtenCacheTokens: 0 },
					duration: 1,
				}),
			};
			const logger = createLogger();
			const orchestrator = new OrchestratorAgent({
				plannerAgent: completedAgent,
				executorAgent: completedAgent,
				reviewerAgent: new ClaudeAgent({ model: 'sonnet', logger }),
				reviewerDecisionValidator: new ReviewerDecisionValidator(),
				logger,
			});
			const controller = new AbortController();
			const run = orchestrator.run('prompt', { signal: controller.signal });

			await closingStream.readStarted;
			controller.abort();

			await expect(run).rejects.toBe(controller.signal.reason);
			expect(query).toHaveBeenCalledOnce();
			expect(logger.warn).not.toHaveBeenCalled();
		});
	});

	// The failed result reports the turn's usage itself, so answering before it loses nothing.
	it('turns a failed SDK result into a recoverable error carrying its usage', async () => {
		vi.mocked(query).mockReturnValue(
			stream([
				assistant([{ text: 'working', type: 'text' }]),
				{
					errors: ['rate limited'],
					session_id: sessionId,
					stop_reason: 'error',
					subtype: 'error_during_execution',
					terminal_reason: 'temporary failure',
					type: 'result',
					usage: {
						input_tokens: 4,
						output_tokens: 2,
						cache_read_input_tokens: 1,
						cache_creation_input_tokens: 0,
					},
				},
			]),
		);

		await expect(
			new ClaudeAgent({ model: 'sonnet', logger: createLogger() }).run('prompt', {
				signal: new AbortController().signal,
			}),
		).rejects.toMatchObject({
			message: 'Claude sdk error',
			cause: 'error,temporary failure,rate limited',
			tokens: { inputTokens: 4, outputTokens: 2, readCacheTokens: 1, writtenCacheTokens: 0 },
			usageUnreported: false,
		});
	});

	describe('a success result the SDK marks as an error', () => {
		function failedSuccess(status?: number | null): Record<string, unknown> {
			return {
				...result('Invalid API key · Please run /login'),
				is_error: true,
				...(status === undefined ? {} : { api_error_status: status }),
			};
		}

		it.each([401, 403, 400])(
			'refuses to answer with it, unrecoverably, when the API rejected the request with %i',
			async status => {
				vi.mocked(query).mockReturnValue(stream([failedSuccess(status)]));

				const failure = await new ClaudeAgent({ model: 'sonnet', logger: createLogger() })
					.run('prompt', { signal: new AbortController().signal })
					.catch((error: unknown) => error);

				expect(failure).toBeInstanceOf(UnrecoverableError);
				expect(failure).toMatchObject({
					cause: 'Invalid API key · Please run /login',
					tokens: { inputTokens: 11, outputTokens: 7, readCacheTokens: 5, writtenCacheTokens: 3 },
					usageUnreported: false,
				});
			},
		);

		it.each([
			['a status a retry can fix', 529],
			['no status', null],
			['the status left out', undefined],
		])('refuses to answer with it, recoverably, given %s', async (_case, status) => {
			vi.mocked(query).mockReturnValue(stream([failedSuccess(status)]));

			const failure = await new ClaudeAgent({ model: 'sonnet', logger: createLogger() })
				.run('prompt', { signal: new AbortController().signal })
				.catch((error: unknown) => error);

			expect(failure).toBeInstanceOf(RecoverableError);
			expect(failure).toMatchObject({
				cause: 'Invalid API key · Please run /login',
				tokens: { inputTokens: 11, outputTokens: 7, readCacheTokens: 5, writtenCacheTokens: 3 },
			});
		});

		it('keeps answering with a success result that is not an error', async () => {
			vi.mocked(query).mockReturnValue(stream([{ ...result('done'), is_error: false }]));

			await expect(
				new ClaudeAgent({ model: 'sonnet', logger: createLogger() }).run('prompt', {
					signal: new AbortController().signal,
				}),
			).resolves.toMatchObject({ response: 'done' });
		});
	});

	it.each([
		[
			'a model from another provider',
			{ model: 'gpt-5.6-sol' },
			'"gpt-5.6-sol" is not a Claude model',
		],
		[
			'a reasoning effort Claude does not support',
			{ model: 'sonnet', reasoningEffort: 'minimal' },
			'"minimal" is not a Claude reasoning effort',
		],
	])('rejects %s as invalid configuration', (_case, options, message) => {
		const create = () => new ClaudeAgent({ ...options, logger: createLogger() });

		expect(create).toThrow(InvalidAgentConfigError);
		expect(create).toThrow(message);
	});

	// Regression: the same unclassified-failure hole the Codex adapter had.
	describe('provider failures at the adapter boundary', () => {
		it('classifies a query the SDK refuses to start', async () => {
			vi.mocked(query).mockImplementation(() => {
				throw new Error('invalid api key');
			});
			const agent = new ClaudeAgent({ model: 'sonnet', logger: createLogger() });

			const failure = await agent
				.run('prompt', { signal: new AbortController().signal })
				.catch((error: unknown) => error);

			expect(failure).toBeInstanceOf(RecoverableError);
			expect((failure as RecoverableError).cause).toBe('invalid api key');
		});

		it('classifies a stream that fails part-way through a turn', async () => {
			const failing = {
				close: vi.fn(),
				[Symbol.asyncIterator]() {
					return {
						next: () => Promise.reject(new Error('connection reset')),
						[Symbol.asyncIterator]() {
							return this;
						},
					};
				},
			} as unknown as Query;
			vi.mocked(query).mockReturnValue(failing);
			const agent = new ClaudeAgent({ model: 'sonnet', logger: createLogger() });

			const failure = await agent
				.run('prompt', { signal: new AbortController().signal })
				.catch((error: unknown) => error);

			expect(failure).toBeInstanceOf(RecoverableError);
			expect((failure as RecoverableError).cause).toBe('connection reset');
		});

		// Regression: the stream `try/catch` used to span the loop body too, so a throw from
		// the consumer callback came back as a RecoverableError and RetryingAgent replayed a
		// turn that had already run its tools.
		it('classifies a throwing consumer callback as unrecoverable', async () => {
			const thrown = new Error('the renderer crashed');
			vi.mocked(query).mockReturnValue(
				stream([assistant([{ text: 'hello', type: 'text' }]), result()]),
			);
			const agent = new ClaudeAgent({ model: 'sonnet', logger: createLogger() });

			const failure = await agent
				.run('prompt', {
					signal: new AbortController().signal,
					onProgress: () => {
						throw thrown;
					},
				})
				.catch((error: unknown) => error);

			expect(failure).toBeInstanceOf(UnrecoverableError);
			expect(failure).toMatchObject({
				message: 'Claude progress callback failed',
				cause: 'the renderer crashed',
				// Claude had answered, and the failure came before the result that counts it.
				usageUnreported: true,
			});
		});

		it('classifies a throwing logger as unrecoverable', async () => {
			vi.mocked(query).mockReturnValue(
				stream([{ type: 'brand_new_message', session_id: sessionId }, result()]),
			);
			const logger = createLogger();
			logger.warn.mockImplementation(() => {
				throw new Error('the log sink is gone');
			});
			const agent = new ClaudeAgent({ model: 'sonnet', logger });

			const failure = await agent
				.run('prompt', { signal: new AbortController().signal })
				.catch((error: unknown) => error);

			expect(failure).toBeInstanceOf(UnrecoverableError);
			expect(failure).toMatchObject({
				message: 'Claude logger failed while reporting progress',
				cause: 'the log sink is gone',
			});
		});
	});
});
