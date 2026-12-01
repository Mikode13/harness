import Anthropic from '@anthropic-ai/sdk';
import type { Message as AnthropicMessage } from '@anthropic-ai/sdk/resources/messages';
import OpenAI from 'openai';
import type { Response } from 'openai/resources/responses/responses';
import { execFileSync } from 'node:child_process';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { InvalidAgentConfigError, UnrecoverableError } from '../../src/shared/domain/errors.ts';
import {
	createFileTools,
	createLLMAgent,
} from '../../src/factory/infrastructure/agentLLMFactory.ts';
import { defineTool } from '../../src/tools/infrastructure/defineTool.ts';
import type { FileTool, WorkspaceOptions } from '../../src/tools/infrastructure/fileTools.ts';
import { RunContext, runContextOf } from '../../src/agent/domain/runContext.ts';
import type { Agent } from '../../src/agent/domain/agent.ts';
import { createWorkflow } from '../../src/factory/infrastructure/workflowFactory.ts';
import { defineWorkflowStages } from '../../src/workflow/domain/workflow.ts';
import type { PreparingTool } from '../../src/tools/domain/preparedCall.ts';
import { ReadRegistry } from '../../src/tools/domain/readRegistry.ts';
import { createHistory } from '../../src/recovery/infrastructure/createHistory.ts';
import { agentProviders, type AgentProvider } from '../../src/factory/infrastructure/types.ts';
import { fakeClaudeSdk } from '../support/fakeClaudeSdk.ts';

// createFileTools, and createLLMAgent over a workspace. Apart from agentFactory.unit.test.ts,
// which had grown past what a review can read whole.

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: vi.fn() }));
vi.mock('@openai/codex-sdk', () => ({ Codex: vi.fn() }));
// The error classes stay real: the OpenAI client classifies failures by them.
vi.mock('openai', async importOriginal => ({
	...(await importOriginal<Record<string, unknown>>()),
	default: vi.fn(),
}));
vi.mock('@anthropic-ai/sdk', async importOriginal => ({
	...(await importOriginal<Record<string, unknown>>()),
	default: vi.fn(),
}));

const signal = new AbortController().signal;

function createLogger() {
	return { warn: vi.fn() };
}

function openAIReplying(text: string) {
	const create = vi.fn(() =>
		Promise.resolve({
			status: 'completed',
			incomplete_details: null,
			error: null,
			output: [
				{
					type: 'message',
					id: 'msg-1',
					role: 'assistant',
					status: 'completed',
					content: [{ type: 'output_text', text, annotations: [] }],
				},
			],
			usage: {
				input_tokens: 1,
				input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
				output_tokens: 1,
				output_tokens_details: { reasoning_tokens: 0 },
				total_tokens: 2,
			},
		} as unknown as Response),
	);
	vi.mocked(OpenAI).mockImplementation(function () {
		return { responses: { create } } as unknown as OpenAI;
	});

	return create;
}

function claudeAPIReplying(text: string) {
	const create = vi.fn(() =>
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

afterEach(() => {
	vi.clearAllMocks();
	vi.restoreAllMocks();
});

/** A tool of the consumer's own, which changes nothing. */
function consumerTool() {
	return defineTool({
		name: 'note',
		description: 'Notes something',
		input: z.object({}),
		risk: 'safe',
		execute: () => Promise.resolve('noted'),
	});
}

describe('createFileTools, and createLLMAgent over a workspace', () => {
	let parent: string;
	let repo: string;
	let workspace: WorkspaceOptions;

	beforeEach(() => {
		parent = realpathSync(mkdtempSync(join(tmpdir(), 'harness-file-tools-')));
		repo = join(parent, 'repo');
		mkdirSync(repo);
		execFileSync('git', ['init', '--quiet'], { cwd: repo });
		workspace = { roots: [{ path: repo, access: 'write' }], stateDirectory: join(parent, 'state') };
	});

	afterEach(() => {
		rmSync(parent, { recursive: true, force: true });
	});

	it('gives each provider its own file tools, and only reading ones without a write root', async () => {
		const names = async (provider: AgentProvider, options: WorkspaceOptions) =>
			(await createFileTools(provider, options, { logger: createLogger() })).map(tool => tool.name);
		const readOnly = { ...workspace, roots: [{ path: repo, access: 'read' as const }] };

		await expect(names('openai', workspace)).resolves.toEqual([
			'listFiles',
			'searchText',
			'readFile',
			'readFiles',
			'apply_patch',
		]);
		await expect(names('anthropic', workspace)).resolves.toEqual([
			'listFiles',
			'searchText',
			'str_replace_based_edit_tool',
			'delete_file',
		]);
		for (const provider of agentProviders) {
			await expect(names(provider, readOnly)).resolves.toEqual([
				'listFiles',
				'searchText',
				'readFile',
				'readFiles',
			]);
		}
		await expect(
			createFileTools('gemini' as AgentProvider, workspace, { logger: createLogger() }),
		).rejects.toThrow(InvalidAgentConfigError);
	});

	it('adds runCommand with commands, which need a write root to run in', async () => {
		const commands = { test: { description: 'Runs the tests', executable: 'true' } };
		const tools = await createFileTools('openai', workspace, { commands, logger: createLogger() });

		expect(tools.map(tool => tool.name)).toEqual([
			'listFiles',
			'searchText',
			'readFile',
			'readFiles',
			'apply_patch',
			'runCommand',
		]);
		await expect(
			createFileTools(
				'openai',
				{ ...workspace, roots: [{ path: repo, access: 'read' }] },
				{ commands, logger: createLogger() },
			),
		).rejects.toThrow('Command "test" needs a cwd inside a write root of the workspace');
	});

	it('formats what an edit writes with formatter, which needs a write root to run in', async () => {
		const formatter = { executable: 'sh', args: ['-c', 'printf "formatted\\n" > "$1"', 'sh'] };
		const tools = await createFileTools('openai', workspace, { formatter, logger: createLogger() });
		const patch = tools.find(tool => tool.name === 'apply_patch') as unknown as PreparingTool;
		const run = new RunContext({ id: 'test-session' });

		const prepared = await patch.prepare(
			{ type: 'create_file', path: 'a.txt', diff: '+written' },
			signal,
			{
				run,
				reads: new ReadRegistry().begin(),
				callId: 'call',
				onProgress: () => undefined,
				spend: () => undefined,
				depth: 0,
			},
		);
		await prepared.run(signal);
		await run.finish('completed');

		expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('formatted\n');
		await expect(
			createFileTools(
				'openai',
				{ ...workspace, roots: [{ path: repo, access: 'read' }] },
				{ formatter, logger: createLogger() },
			),
		).rejects.toThrow('The formatter needs a cwd inside a write root of the workspace');
	});

	it('records two stages that write with file tools of their own as one run, each under its policy', async () => {
		mkdirSync(join(repo, 'config'));
		// The second stage reaches the same workspace and history through links.
		symlinkSync(repo, join(parent, 'repo-link'));
		symlinkSync(join(parent, 'state'), join(parent, 'state-link'));
		const logger = createLogger();
		const drafting = await createFileTools(
			'openai',
			{
				...workspace,
				roots: [
					{ path: repo, access: 'write' },
					{ path: join(repo, 'config'), access: 'read' },
				],
			},
			{ logger },
		);
		const finishing = await createFileTools(
			'openai',
			{
				roots: [{ path: join(parent, 'repo-link'), access: 'write' }],
				stateDirectory: join(parent, 'state-link'),
			},
			{ logger },
		);
		/** A stage whose model creates each of `paths` with `tools`, and reports what each did. */
		const writer = (tools: FileTool[], paths: string[]) => (): Agent => ({
			run: async (_prompt, options) => {
				const patch = tools.find(tool => tool.name === 'apply_patch') as unknown as PreparingTool;
				const results: string[] = [];
				for (const path of paths) {
					try {
						const prepared = await patch.prepare(
							{ type: 'create_file', path, diff: '+written' },
							signal,
							{
								run: runContextOf(options) ?? new RunContext({ id: 'test-session' }),
								reads: new ReadRegistry().begin(),
								callId: path,
								onProgress: () => undefined,
								spend: () => undefined,
								depth: 0,
							},
						);
						results.push(await prepared.run(signal));
					} catch (error) {
						results.push((error as Error).message);
					}
				}
				return { response: JSON.stringify(results), duration: 0 };
			},
		});
		const stage = defineWorkflowStages<{ draft: null; finish: null }, string[][]>();
		const outputs: string[][] = [];
		const asResults = { validate: (input: unknown) => input as string[] };
		const workflow = createWorkflow({
			initialStage: 'draft',
			stages: {
				draft: stage('draft', {
					agent: writer(drafting, ['a.txt', 'config/c.txt']),
					prompt: () => 'draft',
					validator: asResults,
					transition: output => {
						outputs.push(output);
						return { type: 'go', stage: 'finish', input: null };
					},
				}),
				finish: stage('finish', {
					agent: writer(finishing, ['b.txt']),
					prompt: () => 'finish',
					validator: asResults,
					transition: output => ({ type: 'complete', result: [...outputs, output] }),
				}),
			},
			logger,
		});

		const { result } = await workflow.run(null, { signal });

		expect(result).toEqual([
			['Created a.txt (1 line, 8 bytes).', expect.stringMatching(/config\/c\.txt/)],
			['Created b.txt (1 line, 8 bytes).'],
		]);
		// The first stage may not write config/, though the second stage may.
		expect(existsSync(join(repo, 'config', 'c.txt'))).toBe(false);
		const history = await createHistory({ root: repo, stateDirectory: join(parent, 'state') });
		const { runs } = await history.list();
		expect(runs).toHaveLength(1);
		expect(runs[0]?.files).toEqual(['a.txt', 'b.txt']);
		await expect(history.undo()).resolves.toMatchObject({ complete: true });
		expect(existsSync(join(repo, 'a.txt'))).toBe(false);
		expect(existsSync(join(repo, 'b.txt'))).toBe(false);
	});

	it('keeps a set of tools that may write elsewhere out of a run another set started', async () => {
		const other = join(parent, 'other');
		mkdirSync(other);
		const logger = createLogger();
		const narrow = await createFileTools('openai', workspace, { logger });
		const wide = await createFileTools(
			'openai',
			{ ...workspace, roots: [...workspace.roots, { path: other, access: 'write' }] },
			{ logger },
		);
		const run = new RunContext({ id: 'test-session' });
		const create = (tools: FileTool[], path: string) =>
			(tools.find(tool => tool.name === 'apply_patch') as unknown as PreparingTool).prepare(
				{ type: 'create_file', path, diff: '+written' },
				signal,
				{
					run,
					reads: new ReadRegistry().begin(),
					callId: path,
					onProgress: () => undefined,
					spend: () => undefined,
					depth: 0,
				},
			);

		await (await create(narrow, 'a.txt')).run(signal);

		await expect(create(wide, 'b.txt')).rejects.toThrow(
			`tools that may also write in ${realpathSync(other)} cannot join it, so nothing was changed`,
		);
		// Within the folders the run claims, a set of tools joins it.
		await expect((await create(narrow, 'c.txt')).run(signal)).resolves.toContain('Created c.txt');
		expect(existsSync(join(repo, 'b.txt'))).toBe(false);
		await run.finish('completed');
	});

	it('refuses a workspace with no root when the agent is built', () => {
		expect(() =>
			createLLMAgent('openai', {
				systemPrompt: '',
				workspace: { roots: [] },
				tools: [consumerTool()],
				logger: createLogger(),
			}),
		).toThrow('A workspace needs at least one root');
	});

	it('refuses a workspace given with no tools, and builds one given only the consumer’s own', () => {
		for (const tools of [undefined, []]) {
			expect(() =>
				createLLMAgent('openai', {
					systemPrompt: '',
					workspace,
					...(tools ? { tools } : {}),
					logger: createLogger(),
				}),
			).toThrow('An agent given a workspace needs tools to work on it');
		}
		expect(() =>
			createLLMAgent('openai', {
				systemPrompt: '',
				workspace,
				tools: [consumerTool()],
				logger: createLogger(),
			}),
		).not.toThrow();
		// Without a workspace, an agent works from its prompt alone.
		expect(() =>
			createLLMAgent('openai', { systemPrompt: 'Classify it.', logger: createLogger() }),
		).not.toThrow();
	});

	it('tries the history again on the next run after it could not be opened', async () => {
		openAIReplying('done');
		const stateDirectory = join(parent, 'blocked');
		// A file where the folder should be: the history cannot be made.
		writeFileSync(stateDirectory, '');
		const agent = createLLMAgent('openai', {
			systemPrompt: '',
			workspace: { ...workspace, stateDirectory },
			tools: [consumerTool()],
			logger: createLogger(),
		});
		await expect(agent.run('first', { signal })).rejects.toBeInstanceOf(UnrecoverableError);

		rmSync(stateDirectory);

		await expect(agent.run('second', { signal })).resolves.toMatchObject({ response: 'done' });
	});

	it('tells the model the workspace after its own system prompt', async () => {
		const create = openAIReplying('done');

		await createLLMAgent('openai', {
			systemPrompt: 'You fix bugs.',
			workspace,
			tools: [consumerTool()],
			logger: createLogger(),
		}).run('fix it', { signal });

		expect((create.mock.calls as unknown[][])[0]?.[0]).toMatchObject({
			instructions: expect.stringMatching(
				new RegExp(
					`^You fix bugs\\.\\n\\nThe workspace:\\n- ${repo}\\nName a file by its path relative to`,
				),
			) as unknown,
		});
	});

	it('follows what the history undoes, with a summary from the cheap model unless turned off', async () => {
		for (const summarizeUndone of [true, false]) {
			const create = openAIReplying('done');
			const patch = {
				type: 'apply_patch_call',
				id: 'apc-1',
				call_id: 'call-1',
				status: 'completed',
				operation: {
					type: 'create_file',
					path: `note-${String(summarizeUndone)}.md`,
					diff: '+hi\n',
				},
			};
			create.mockImplementationOnce(() =>
				Promise.resolve({
					status: 'completed',
					incomplete_details: null,
					error: null,
					output: [patch],
					usage: {
						input_tokens: 1,
						input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
						output_tokens: 1,
						output_tokens_details: { reasoning_tokens: 0 },
						total_tokens: 2,
					},
				} as unknown as Response),
			);
			const agent = createLLMAgent('openai', {
				systemPrompt: 'You write notes.',
				tools: await createFileTools('openai', workspace, { logger: createLogger() }),
				workspace,
				summarizeUndone,
				logger: createLogger(),
			});
			const { runId } = await agent.run('write a note', { signal });
			expect(runId).toEqual(expect.any(String));
			await (await createHistory({ root: repo, stateDirectory: join(parent, 'state') })).undo();

			await agent.run('try again', { signal });

			const requests = (create.mock.calls as unknown[][]).map(call => JSON.stringify(call[0]));
			const summaries = requests.filter(request => request.includes('The user undid the work'));
			expect(summaries).toHaveLength(summarizeUndone ? 1 : 0);
			if (summarizeUndone) {
				expect(JSON.parse(summaries[0] ?? '{}')).toMatchObject({
					model: 'gpt-6-luna',
					reasoning: { effort: 'high' },
				});
			}
			// Either way the model is told what was undone.
			expect(requests.at(-1)).toContain('Note from the harness');
		}
	});
	it('summarizes what was undone on Claude with Haiku 5.5 at high effort, as on OpenAI', async () => {
		const create = claudeAPIReplying('done');
		create.mockImplementationOnce(() =>
			Promise.resolve({
				stop_reason: 'tool_use',
				content: [
					{
						type: 'tool_use',
						id: 'toolu-1',
						name: 'str_replace_based_edit_tool',
						input: { command: 'create', path: 'note.md', file_text: 'hi\n' },
						caller: { type: 'direct' },
					},
				],
				usage: { input_tokens: 1, output_tokens: 1 },
			} as unknown as AnthropicMessage),
		);
		const agent = createLLMAgent('anthropic', {
			systemPrompt: 'You write notes.',
			tools: await createFileTools('anthropic', workspace, { logger: createLogger() }),
			workspace,
			logger: createLogger(),
		});
		await agent.run('write a note', { signal });
		await (await createHistory({ root: repo, stateDirectory: join(parent, 'state') })).undo();

		await agent.run('try again', { signal });

		const summary = (create.mock.calls as unknown[][])
			.map(call => call[0] as Record<string, unknown>)
			.find(request => JSON.stringify(request).includes('The user undid the work'));
		expect(summary).toMatchObject({ model: 'claude-haiku-5-5', output_config: { effort: 'high' } });
	});
});
