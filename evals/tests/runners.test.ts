import OpenAI from 'openai';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LLMAgent } from '../../src/engines/domain/model/llmAgent.ts';
import { UnrecoverableError } from '../../src/index.ts';
import {
	runPlan,
	runReview,
	runTask,
	type RunSettings,
	withEffortPolicies,
} from '../lib/runners.ts';
import { failuresOf, summaryOf } from '../lib/summary.ts';
import { loadTask } from '../lib/tasks.ts';
import { removeWorkspace, stateDirectoryOf } from '../lib/workspace.ts';

// The runners end to end, offline: every role on OpenAI's model API, through a fake of its SDK
// that answers each call at once, so the record, the metrics and the checks are what is tested.

vi.mock('openai', async importOriginal => ({
	...(await importOriginal<Record<string, unknown>>()),
	default: vi.fn(),
}));

const usage = {
	input_tokens: 1000,
	input_tokens_details: { cached_tokens: 600, cache_write_tokens: 0 },
	output_tokens: 50,
	output_tokens_details: { reasoning_tokens: 0 },
	total_tokens: 1050,
};

function says(text: string) {
	return {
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
		usage,
	};
}

/** Every role answers with `text`: a plan, a report and a decision at once. */
function everyRoleSays(text: string): void {
	const create = vi.fn(() => Promise.resolve(says(text)));
	vi.mocked(OpenAI).mockImplementation(function () {
		return { responses: { create } } as unknown as OpenAI;
	});
}

const doneAndApproved = JSON.stringify({
	summary: 'Fix the parser',
	phases: [{ goal: 'Fix it', files: ['src/parse.ts'], done: 'It reads milliseconds' }],
	status: 'done',
	decision: 'approved',
});

const folders: string[] = [];
const workspaces: string[] = [];
const settings = (): RunSettings => {
	const folder = mkdtempSync(join(tmpdir(), 'eval-runner-'));
	folders.push(folder);
	return { profile: 'openai', path: 'workflow', folder, judges: [] };
};

afterEach(() => {
	for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
	for (const workspace of workspaces.splice(0)) removeWorkspace(workspace);
	vi.restoreAllMocks();
	vi.clearAllMocks();
});

describe('runTask', () => {
	it('records the run, prices it, checks the result and catches an approval of a failing one', async () => {
		everyRoleSays(doneAndApproved);
		const run = settings();
		const result = await runTask(loadTask('bugfix'), run);
		workspaces.push(result.workspace);
		const [prompt] = result.prompts;

		expect(prompt?.metrics.outcome).toBe('completed');
		expect(Object.keys(prompt?.metrics.byAgent ?? {}).sort()).toEqual([
			'executor',
			'planner',
			'reviewer',
		]);
		expect(prompt?.metrics.cacheShare).toBeCloseTo(0.6);
		expect(result.cost).toBeGreaterThan(0);
		// Nothing changed: the checks still pass, and the hidden tests of the bug fail.
		expect(result.checks).toEqual({ test: true, typecheck: true, lint: true });
		expect(result.hidden?.passed).toBeLessThan(result.hidden?.total ?? 0);
		expect(result.passed).toBe(false);
		expect(result.falseApproval).toBe(true);
		expect(result.completed).toBe(true);
		expect(readFileSync(join(run.folder, 'record-1.jsonl'), 'utf8')).toContain('"type":"end"');
		// The history the harness kept is beside the workspace, and goes with it.
		expect(existsSync(stateDirectoryOf(result.workspace))).toBe(true);
		expect(summaryOf(result)).toMatchObject({ passed: false, falseApproval: true });
	});
});

describe('runTask with a refused key', () => {
	it('stops a session after a prompt that failed before any call, and says why', async () => {
		everyRoleSays(doneAndApproved);
		vi.spyOn(LLMAgent.prototype, 'run').mockRejectedValue(
			new UnrecoverableError('OpenAI rejected the request', {
				cause: '401 Incorrect API key provided',
			}),
		);
		const session = loadTask('session');
		expect(session.prompts.length).toBeGreaterThan(1);
		const result = await runTask(session, { ...settings(), pauseMinutes: 0 });
		workspaces.push(result.workspace);

		expect(result.prompts).toHaveLength(1);
		expect(result.prompts[0]?.metrics.outcome).toBe('failed');
		// Whatever the checks say of the code left, a workflow that failed delivered nothing.
		expect(result.completed).toBe(false);
		expect(result.passed).toBe(false);
		expect(failuresOf(result)).toEqual([
			'OpenAI rejected the request: 401 Incorrect API key provided',
		]);
	});
});

describe('runTask on the agent path', () => {
	it('carries the task out with one agent on the chosen model, and restarts it between prompts', async () => {
		const create = vi.fn<(request: { model?: string }) => Promise<unknown>>(() =>
			Promise.resolve(says('Nothing to change.')),
		);
		vi.mocked(OpenAI).mockImplementation(function () {
			return { responses: { create } } as unknown as OpenAI;
		});
		const run = {
			...settings(),
			path: 'agent' as const,
			roles: {
				executor: { provider: 'openai', model: 'gpt-6-astra', reasoningEffort: 'high' },
			} as const,
		};
		const task = loadTask('session');
		const result = await runTask(task, { ...run, pauseMinutes: 0 });
		workspaces.push(result.workspace);

		expect(result.prompts).toHaveLength(task.prompts.length);
		for (const prompt of result.prompts) {
			expect(Object.keys(prompt.metrics.byAgent)).toEqual(['agent']);
			expect(prompt.metrics.stages).toEqual({});
		}
		expect(create.mock.calls.map(([request]) => request.model)).toEqual(
			task.prompts.map(() => 'gpt-6-astra'),
		);
		// Priced at the model it ran on, not the profile's executor.
		expect(result.cost).toBeCloseTo(
			task.prompts.length * ((400 * 10 + 600 * 1 + 50 * 50) / 1_000_000),
		);
		expect(result.falseApproval).toBe(false);
	});
});

describe('runTask on the agent path with an effort for each prompt', () => {
	it('builds the agent again before each prompt at its effort, keeping the conversation', async () => {
		const create = vi.fn<
			(request: { reasoning?: { effort?: string }; input?: unknown[] }) => Promise<unknown>
		>(() => Promise.resolve(says('Nothing to change.')));
		vi.mocked(OpenAI).mockImplementation(function () {
			return { responses: { create } } as unknown as OpenAI;
		});
		const task = loadTask('session');
		const efforts = task.prompts.map((_, index) => (index % 2 === 0 ? 'low' : 'high'));
		const result = await runTask(task, {
			...settings(),
			path: 'agent',
			roles: {
				executor: {
					provider: 'openai',
					model: 'gpt-6-luna',
					reasoningEffort: 'xhigh',
					// As the default mix has one: the efforts given are the ones measured.
					effortByComplexity: { trivial: 'medium', simple: 'medium' },
				},
			},
			efforts,
			pauseMinutes: 0,
		});
		workspaces.push(result.workspace);

		expect(result.prompts).toHaveLength(task.prompts.length);
		expect(create.mock.calls.map(([request]) => request.reasoning?.effort)).toEqual(efforts);
		// Each prompt goes on from the conversation before it: the history grows, call by call.
		const sent = create.mock.calls.map(([request]) => request.input?.length ?? 0);
		expect(sent).toEqual([...sent].sort((a, b) => a - b));
		expect(new Set(sent).size).toBe(sent.length);
	});
});

describe('a run with an effort policy', () => {
	/** The effort of every call, by the role whose instructions open it. */
	function callsByRole() {
		const efforts: Record<string, Set<string | undefined>> = {};
		const create = vi.fn((request: { instructions?: string; reasoning?: { effort?: string } }) => {
			const role = /^You are the (\w+) agent/u.exec(request.instructions ?? '')?.[1] ?? 'agent';
			(efforts[role] ??= new Set()).add(request.reasoning?.effort);
			return Promise.resolve(says(doneAndApproved));
		});
		vi.mocked(OpenAI).mockImplementation(function () {
			return { responses: { create } } as unknown as OpenAI;
		});
		return efforts;
	}
	const policed = (given: string[], path: RunSettings['path'] = 'workflow'): RunSettings => {
		const roles = withEffortPolicies(given, { profile: 'openai', path });
		return { ...settings(), path, ...(roles ? { roles } : {}), pauseMinutes: 0 };
	};

	it("runs each role at its effort for the task's complexity, and the summary says it", async () => {
		const efforts = callsByRole();
		const bugfix = loadTask('bugfix');
		expect(bugfix.complexities).toEqual(['simple']);

		const result = await runTask(
			bugfix,
			policed(['trivial:low,simple:low,very_complex:xhigh', 'reviewer=trivial:low,simple:medium']),
		);
		workspaces.push(result.workspace);

		expect(efforts).toEqual({
			planner: new Set(['low']),
			executor: new Set(['low']),
			reviewer: new Set(['medium']),
		});
		expect(summaryOf(result).efforts).toEqual([
			{ planner: 'low', executor: 'low', reviewer: 'medium' },
		]);
	});

	it('keeps the effort a prompt reached across the restarts of a session', async () => {
		const efforts = callsByRole();
		const session = {
			...loadTask('session'),
			complexities: ['simple', 'very_complex', 'simple'] as const,
		};

		const result = await runTask(
			{ ...session, complexities: [...session.complexities] },
			policed(['trivial:low,simple:low,very_complex:xhigh'], 'agent'),
		);
		workspaces.push(result.workspace);

		expect(summaryOf(result).efforts).toEqual([
			{ agent: 'low' },
			{ agent: 'xhigh' },
			{ agent: 'xhigh' },
		]);
		expect(efforts.agent).toEqual(new Set(['low', 'xhigh']));
	});

	it('follows it in the plan and review tasks too', async () => {
		callsByRole();
		const plan = await runPlan(loadTask('plan'), policed(['very_complex:xhigh']));
		workspaces.push(plan.workspace);
		expect(summaryOf(plan).efforts).toEqual([{ planner: 'xhigh' }]);

		const task = { ...loadTask('review-seeded'), checks: [] };
		const review = await runReview(task, policed(['trivial:low,simple:low,complex:low']));
		const cases = Object.keys(task.review?.cases ?? {});
		expect(summaryOf(review).efforts).toEqual(cases.map(() => ({ agent: 'low' })));
	});
});

describe('runPlan', () => {
	it('stops at the plan, and keeps it for the judges', async () => {
		everyRoleSays(doneAndApproved);
		const run = settings();
		const result = await runPlan(loadTask('plan'), run);
		workspaces.push(result.workspace);

		expect(result.plan).toContain('Fix it');
		expect(Object.keys(result.metrics.byAgent)).toEqual(['planner']);
		expect(existsSync(join(run.folder, 'plan.md'))).toBe(true);
	});
});

describe('runReview', () => {
	it('keeps the cost unknown when the reviewer fails before reporting a step', async () => {
		everyRoleSays('{"decision":"approved"}');
		vi.spyOn(LLMAgent.prototype, 'run').mockRejectedValueOnce(
			new UnrecoverableError('Review failed', { cause: 'Missing usage', usageUnreported: true }),
		);
		const result = await runReview({ ...loadTask('review-seeded'), checks: [] }, settings());

		expect(result.cases[0]?.metrics).toMatchObject({
			outcome: 'failed',
			byAgent: {},
			unreported: true,
			cost: undefined,
		});
		expect(summaryOf(result)).toMatchObject({
			cost: undefined,
			unreported: true,
			completed: false,
			passed: false,
		});
		// The reviewer that failed rejected nothing: no alarm, whichever case it was.
		expect(result.falseAlarms).toBe(0);
	});

	it('scores a reviewer that approves everything: no bug found, no false alarm', async () => {
		everyRoleSays('{"decision":"approved"}');
		const result = await runReview(loadTask('review-seeded'), settings());

		expect(result.cases.map(each => [each.name, each.decision, each.correct])).toEqual([
			['correct', 'approved', true],
			['partial-batch', 'approved', false],
			['duplicate-dropped', 'approved', false],
			['failure-swallowed', 'approved', false],
		]);
		expect(result.recall).toBe(0);
		expect(result.falseAlarms).toBe(0);
		// Every case was answered: the reviewer finished them all.
		expect(result.completed).toBe(true);
		expect(result.cases.map(each => each.metrics.outcome)).toEqual(Array(4).fill('completed'));
	});

	it('counts a rejection of a bug as found when no judge grades it', async () => {
		everyRoleSays('{"decision":"rejected","feedback":"The batch is wrong."}');
		const result = await runReview(loadTask('review-seeded'), settings());

		expect(result.recall).toBe(1);
		expect(result.falseAlarms).toBe(1);
	});
});
