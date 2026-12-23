import { query } from '@anthropic-ai/claude-agent-sdk';
import type { Query } from '@anthropic-ai/claude-agent-sdk';
import { Codex, type Thread } from '@openai/codex-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProgressEvent } from '../../src/agent/domain/agent.ts';
import {
	ConversationEffort,
	type EffortByComplexity,
	type TaskComplexity,
} from '../../src/agent/domain/complexity.ts';
import { ClaudeAgent } from '../../src/engines/claude/infrastructure/model/claudeAgent.ts';
import { CodexAgent } from '../../src/engines/codex/infrastructure/model/codexAgent.ts';
import { LLMAgent } from '../../src/engines/domain/model/llmAgent.ts';
import { readConversationSnapshot } from '../../src/factory/infrastructure/conversationSnapshot.ts';
import type { LLMClient, LLMResponse } from '../../src/llm/domain/llm.ts';
import type { Effort } from '../../src/shared/domain/effort.ts';
import {
	InvalidAgentConfigError,
	RecoverableError,
	UnrecoverableError,
} from '../../src/shared/domain/errors.ts';
import { FakeLLMClient, textResponse } from '../support/fakeLlmClient.ts';

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: vi.fn() }));
vi.mock('@openai/codex-sdk', () => ({ Codex: vi.fn() }));

afterEach(() => {
	vi.clearAllMocks();
	vi.restoreAllMocks();
});

const signal = new AbortController().signal;
const logger = { warn: vi.fn() };
const policy: EffortByComplexity = { trivial: 'low', simple: 'medium', very_complex: 'xhigh' };

const supported = (effort: string): Effort => {
	if (effort === 'ultra') throw new InvalidAgentConfigError('"ultra" is not supported');
	return effort as Effort;
};
const effortWith = (given: unknown, reached?: Effort) =>
	new ConversationEffort<Effort>({ configured: 'high', policy: given, check: supported, reached });

/** The efforts of kept runs of these complexities, one after another. */
function effortsOf(
	effort: ConversationEffort<Effort>,
	...complexities: (TaskComplexity | undefined)[]
): Effort[] {
	return complexities.map(complexity => {
		const next = effort.next(complexity);
		effort.keep(next);
		return next;
	});
}

describe("a conversation's effort", () => {
	it('is the configured one for every complexity without a policy', () => {
		const effort = effortWith(undefined);

		expect(effortsOf(effort, 'trivial', 'very_complex', undefined)).toEqual([
			'high',
			'high',
			'high',
		]);
		expect(effort.reached).toBeUndefined();
	});

	it('rises with the complexity and never falls', () => {
		expect(
			effortsOf(effortWith(policy), 'trivial', 'simple', 'trivial', 'very_complex', 'complex'),
		).toEqual(['low', 'medium', 'medium', 'xhigh', 'xhigh']);
	});

	it('asks for the configured effort without a complexity, or with one the policy leaves out', () => {
		expect(effortsOf(effortWith(policy), 'trivial', undefined, 'trivial')).toEqual([
			'low',
			'high',
			'high',
		]);
		expect(effortsOf(effortWith(policy), 'complex')).toEqual(['high']);
	});

	it('goes on from the effort a restored conversation reached, only under a policy', () => {
		expect(effortWith(policy, 'xhigh').next('trivial')).toBe('xhigh');
		expect(effortWith(undefined, 'xhigh').next('trivial')).toBe('high');
	});

	it.each([
		['not an object', 'low', /must be an object/],
		['a list', ['low'], /must be an object/],
		['an unknown complexity', { hard: 'max' }, /do not exist: hard/],
		['an effort that is not text', { trivial: 1 }, /effortByComplexity\.trivial must be/],
		['an effort the provider does not support', { very_complex: 'ultra' }, /"ultra"/],
		['an effort that falls', { simple: 'max', complex: 'medium' }, /"max" for simple/],
		['one below the configured effort it leaves in place', { very_complex: 'low' }, /"high"/],
	])('refuses a policy that is %s', (_, given, message) => {
		expect(() => effortWith(given)).toThrow(InvalidAgentConfigError);
		expect(() => effortWith(given)).toThrow(message);
	});
});

/** A scripted model client that takes an effort, and keeps the one of each call. */
class EffortClient extends FakeLLMClient {
	readonly reasoningEffort = 'high';
	readonly providerDataSource: string;
	readonly efforts: (Effort | undefined)[] = [];

	constructor(source: string, ...script: (LLMResponse | Error)[]) {
		super(...script);
		this.providerDataSource = source;
	}

	checkEffort(effort: string): Effort {
		return supported(effort);
	}

	override send(...[request, sendSignal]: Parameters<LLMClient['send']>): Promise<LLMResponse> {
		this.efforts.push(request.reasoningEffort);
		return super.send(request, sendSignal);
	}
}

describe('an agent on a model API', () => {
	it("sends each run's effort, and narrates it before anything else", async () => {
		const client = new EffortClient('a', textResponse('1'), textResponse('2'), textResponse('3'));
		const agent = new LLMAgent({ llmClient: client, effortByComplexity: policy });
		const events: ProgressEvent[] = [];
		const run = (complexity?: TaskComplexity) =>
			agent.run('Go', { signal, complexity, onProgress: event => events.push(event) });

		await run('trivial');
		await run('very_complex');
		await run('trivial');

		expect(client.efforts).toEqual(['low', 'xhigh', 'xhigh']);
		expect(events[0]).toEqual({ type: 'effort', effort: 'low', complexity: 'trivial' });
		expect(events.filter(({ type }) => type === 'effort')).toEqual([
			{ type: 'effort', effort: 'low', complexity: 'trivial' },
			{ type: 'effort', effort: 'xhigh', complexity: 'very_complex' },
			{ type: 'effort', effort: 'xhigh', complexity: 'trivial' },
		]);
	});

	it('observes the complexity without a policy, at the configured effort', async () => {
		const client = new EffortClient('a', textResponse('1'), textResponse('2'));
		const agent = new LLMAgent({ llmClient: client });
		const events: ProgressEvent[] = [];
		const onProgress = (event: ProgressEvent) => events.push(event);

		await agent.run('Go', { signal, complexity: 'trivial', onProgress });
		await agent.run('Go', { signal, onProgress });

		expect(client.efforts).toEqual(['high', 'high']);
		expect(events.filter(({ type }) => type === 'effort')).toEqual([
			{ type: 'effort', effort: 'high', complexity: 'trivial' },
		]);
		expect(agent.snapshot()).not.toHaveProperty('effort');
	});

	it('does not raise the effort for a run the conversation does not keep', async () => {
		const failure = new RecoverableError('Busy', { cause: '529' });
		const client = new EffortClient('a', failure, textResponse('done'));
		const agent = new LLMAgent({ llmClient: client, effortByComplexity: policy });

		await expect(agent.run('Go', { signal, complexity: 'very_complex' })).rejects.toThrow('Busy');
		await agent.run('Go', { signal, complexity: 'trivial' });

		expect(client.efforts).toEqual(['xhigh', 'low']);
	});

	it('keeps the effort across a snapshot on the same provider, and starts anew on another', async () => {
		const first = new LLMAgent({
			llmClient: new EffortClient('a', textResponse('1')),
			effortByComplexity: policy,
		});
		await first.run('Go', { signal, complexity: 'very_complex' });
		const stored: unknown = JSON.parse(JSON.stringify(first.snapshot()));
		expect(stored).toMatchObject({ effort: { reached: 'xhigh', source: 'a' } });

		const efforts = async (source: string) => {
			const client = new EffortClient(source, textResponse('2'));
			const agent = new LLMAgent({
				llmClient: client,
				effortByComplexity: policy,
				restore: readConversationSnapshot(stored),
			});
			await agent.run('Go', { signal, complexity: 'trivial' });
			return client.efforts;
		};

		await expect(efforts('a')).resolves.toEqual(['xhigh']);
		await expect(efforts('b')).resolves.toEqual(['low']);
	});

	it('goes no lower than the configured effort where the conversation ran without a policy', async () => {
		const first = new LLMAgent({ llmClient: new EffortClient('a', textResponse('1')) });
		await first.run('Go', { signal });
		const efforts = async (source: string) => {
			const client = new EffortClient(source, textResponse('2'), textResponse('3'));
			const agent = new LLMAgent({
				llmClient: client,
				effortByComplexity: policy,
				restore: readConversationSnapshot(first.snapshot()),
			});
			await agent.run('Go', { signal, complexity: 'trivial' });
			await agent.run('Go', { signal, complexity: 'very_complex' });
			return client.efforts;
		};

		await expect(efforts('a')).resolves.toEqual(['high', 'xhigh']);
		await expect(efforts('b')).resolves.toEqual(['low', 'xhigh']);
	});

	it('summarizes its context at the effort of the run, which its cache was written at', async () => {
		const large = { usage: { inputTokens: 100 } };
		const client = new EffortClient(
			'a',
			textResponse('1', large),
			textResponse('The summary'),
			textResponse('2'),
		);
		const agent = new LLMAgent({
			llmClient: client,
			effortByComplexity: policy,
			compactor: { by: 'harness', at: 50, keptSteps: 1 },
		});

		await agent.run('Go', { signal, complexity: 'trivial' });
		await agent.run('Go on', { signal, complexity: 'simple' });

		expect(client.efforts).toEqual(['low', 'medium', 'medium']);
	});

	it('refuses a policy its client cannot follow, and a complexity that does not exist', async () => {
		expect(
			() => new LLMAgent({ llmClient: new FakeLLMClient(), effortByComplexity: policy }),
		).toThrow(InvalidAgentConfigError);

		const client = new EffortClient('a');
		const agent = new LLMAgent({ llmClient: client, effortByComplexity: policy });
		await expect(
			agent.run('Go', { signal, complexity: 'hard' as TaskComplexity }),
		).rejects.toBeInstanceOf(UnrecoverableError);
		expect(client.efforts).toEqual([]);
	});
});

describe('an agent on an Agent SDK', () => {
	it("gives Claude Code each run's effort, on the same session", async () => {
		vi.mocked(query).mockImplementation(
			() =>
				({
					close: vi.fn(),
					async *[Symbol.asyncIterator]() {
						await Promise.resolve();
						yield {
							type: 'result',
							subtype: 'success',
							session_id: 'claude-1',
							usage: {
								input_tokens: 1,
								cache_read_input_tokens: 0,
								cache_creation_input_tokens: 0,
								output_tokens: 1,
							},
						};
					},
				}) as unknown as Query,
		);
		const agent = new ClaudeAgent({ model: 'opus', effortByComplexity: policy, logger });
		const events: ProgressEvent[] = [];

		for (const complexity of ['trivial', 'very_complex', 'trivial'] as const) {
			await agent.run('Go', { signal, complexity, onProgress: event => events.push(event) });
		}

		expect(
			vi.mocked(query).mock.calls.map(([{ options }]) => [options?.effort, options?.resume]),
		).toEqual([
			['low', undefined],
			['xhigh', 'claude-1'],
			['xhigh', 'claude-1'],
		]);
		expect(events).toContainEqual({ type: 'effort', effort: 'low', complexity: 'trivial' });
	});

	/** The Codex SDK, whose threads take the id `codex-1` on their first turn. */
	function codexSdk() {
		const opened: unknown[] = [];
		const open = (id: string | null): Thread => {
			const thread = {
				id,
				runStreamed: () => {
					thread.id = 'codex-1';
					return Promise.resolve({
						events: (async function* () {
							await Promise.resolve();
							yield {
								type: 'turn.completed',
								usage: {
									input_tokens: 1,
									cached_input_tokens: 0,
									cache_write_input_tokens: 0,
									output_tokens: 1,
								},
							};
						})(),
					});
				},
			};
			return thread as unknown as Thread;
		};
		vi.mocked(Codex).mockImplementation(function () {
			return {
				startThread: (options: unknown) => {
					opened.push(['start', options]);
					return open(null);
				},
				resumeThread: (id: string, options: unknown) => {
					opened.push([id, options]);
					return open(id);
				},
			} as unknown as Codex;
		});
		return opened;
	}

	it("opens Codex's thread again only when the effort changes, with the same permissions", async () => {
		const opened = codexSdk();
		const agent = new CodexAgent({
			model: 'gpt-5.6-luna',
			readOnly: true,
			effortByComplexity: policy,
			logger,
		});

		for (const complexity of ['trivial', 'trivial', 'very_complex', 'trivial'] as const) {
			await agent.run('Go', { signal, complexity });
		}

		const settings = {
			model: 'gpt-5.6-luna',
			approvalPolicy: 'never',
			sandboxMode: 'read-only',
		};
		expect(opened).toEqual([
			['start', { ...settings, modelReasoningEffort: 'high' }],
			// Nothing was said in the first thread yet, so there is none to resume.
			['start', { ...settings, modelReasoningEffort: 'low' }],
			['codex-1', { ...settings, modelReasoningEffort: 'xhigh' }],
		]);
	});

	it.each(['Claude Code', 'Codex', 'a model API'])(
		'starts no turn on %s, and raises nothing, when the consumer cancels on the effort event',
		async provider => {
			const opened = codexSdk();
			const client = new EffortClient('a', textResponse('never asked for'));
			const options = { effortByComplexity: policy, logger };
			const agent =
				provider === 'Claude Code'
					? new ClaudeAgent({ model: 'opus', ...options })
					: provider === 'Codex'
						? new CodexAgent({ model: 'gpt-5.6-luna', ...options })
						: new LLMAgent({ llmClient: client, ...options });
			const threads = opened.length;
			const events: ProgressEvent[] = [];
			const cancelledOnEffort = (complexity: TaskComplexity) => {
				const controller = new AbortController();
				return agent.run('Go', {
					signal: controller.signal,
					complexity,
					onProgress: event => {
						events.push(event);
						controller.abort();
					},
				});
			};

			await expect(cancelledOnEffort('very_complex')).rejects.toMatchObject({ name: 'AbortError' });
			await expect(cancelledOnEffort('trivial')).rejects.toMatchObject({ name: 'AbortError' });

			expect(events).toEqual([
				{ type: 'effort', effort: 'xhigh', complexity: 'very_complex' },
				{ type: 'effort', effort: 'low', complexity: 'trivial' },
			]);
			expect(query).not.toHaveBeenCalled();
			expect(opened).toHaveLength(threads);
			expect(client.efforts).toEqual([]);
		},
	);

	it('refuses an effort the provider or the model does not support when it is built', () => {
		codexSdk();
		const ultra = { very_complex: 'ultra' };
		const build = (model: string) => new CodexAgent({ model, effortByComplexity: ultra, logger });

		expect(() => build('gpt-5.6-sol')).not.toThrow();
		expect(() => build('gpt-5.6-luna')).toThrow(InvalidAgentConfigError);
		expect(() => new ClaudeAgent({ model: 'opus', effortByComplexity: ultra, logger })).toThrow(
			InvalidAgentConfigError,
		);
	});
});
