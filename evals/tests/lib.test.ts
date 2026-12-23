import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ProgressEvent, RunEntry } from '../../src/index.ts';
import {
	acceptanceOf,
	compare,
	describeAcceptance,
	type Measurement,
	moveOf,
	sideOf,
} from '../lib/compare.ts';
import { itemsOf, planCoverage, rubricScore } from '../lib/judge.ts';
import { metricsOf } from '../lib/metrics.ts';
import {
	exchangesOf,
	loadRouterCases,
	problemsOf,
	scoreRouterCase,
	type RouterCases,
} from '../lib/router.ts';
import type { RouteDecider } from '../../src/routing/domain/router.ts';
import { costOf, costOfKey, hourLongKey, priceKey } from '../lib/prices.ts';
import {
	cacheLifetimesFromArguments,
	modelsOf,
	rolesFromArguments,
	type TaskResult,
	withEffortPolicies,
	rolesOf,
} from '../lib/runners.ts';
import { loadTask } from '../lib/tasks.ts';
import {
	forbiddenMatches,
	prepareWorkspace,
	removeWorkspace,
	testFiles,
} from '../lib/workspace.ts';
import { type RunSummary, summaryOf } from '../lib/summary.ts';

const tokens = { inputTokens: 100, readCacheTokens: 900, writtenCacheTokens: 0, outputTokens: 10 };
const progress = (event: ProgressEvent): RunEntry => ({ version: 2, type: 'progress', event });
const step = (agent?: 'planner' | 'executor'): ProgressEvent => ({
	type: 'step',
	step: 1,
	tokens,
	context: {
		instructions: 0,
		tools: 0,
		messages: 0,
		reasoning: 0,
		toolCalls: 0,
		toolResults: [],
		largestResults: [],
	},
	...(agent ? { agent } : {}),
});
const read = (summary: string, agent: 'planner' | 'executor'): ProgressEvent => ({
	type: 'tool',
	id: summary,
	name: 'readFile',
	summary,
	status: 'completed',
	agent,
});

describe('metricsOf', () => {
	it('splits steps by role and explorer, prices them, and counts shared and repeated reads', () => {
		const metrics = metricsOf(
			[
				progress(step('planner')),
				progress({
					type: 'subagent',
					callId: 'c',
					subagent: 1,
					name: 'explorer',
					task: 'find it',
					event: step(),
					agent: 'planner',
				}),
				progress(read('src/a.ts:1-200', 'planner')),
				progress(read('src/a.ts:1-200', 'executor')),
				progress(read('src/a.ts:201-400', 'executor')),
				progress(read('src/a.ts:1-200', 'planner')),
				progress({ type: 'workflowStage', stage: 'review', attempt: 1 }),
				{ version: 2, type: 'end', outcome: 'cancelled', by: 'abort' },
			],
			{ planner: 'opus', 'planner/explorer': 'haiku' },
		);

		expect(Object.keys(metrics.byAgent)).toEqual(['planner', 'planner/explorer']);
		expect(metrics.byAgent.planner?.cost).toBeCloseTo((100 * 4 + 900 * 0.2 + 10 * 20) / 1e6);
		expect(metrics.cacheShare).toBeCloseTo(0.9);
		// The executor read the planner's file: once, however many pages, and the planner's own
		// second read is no handover.
		expect(metrics.repeatedReads).toBe(1);
		expect(metrics.sharedReads).toBe(1);
		expect(metrics.stages).toEqual({ review: 1 });
		expect(metrics.outcome).toBe('cancelled');
		expect(metrics.byModel).toEqual({ opus: tokens, haiku: tokens });
		// Each agent's tools, and how far its prompt grew: 100 in and 900 from the cache.
		expect(metrics.toolCallsByAgent).toEqual({
			planner: { readFile: 2 },
			executor: { readFile: 2 },
		});
		expect(metrics.byAgent.planner?.largestPrompt).toBe(1000);
	});

	it('counts a call that sent subagents off, as explore does, once', () => {
		const explore = (status: 'in_progress' | 'sent'): ProgressEvent => ({
			type: 'tool',
			id: 'call-1',
			name: 'explore',
			status,
			agent: 'planner',
		});
		const metrics = metricsOf([progress(explore('in_progress')), progress(explore('sent'))], {
			planner: 'opus',
		});

		expect(metrics.toolCalls).toEqual({ explore: 1 });
		expect(metrics.toolErrors).toEqual({});
	});

	it('counts a read with the text editor, and prices a call without usage as unknown', () => {
		const metrics = metricsOf(
			[
				progress(read('src/a.ts:1-200', 'planner')),
				progress({
					type: 'tool',
					id: 'v',
					name: 'str_replace_based_edit_tool',
					summary: 'view src/a.ts:1-end',
					status: 'completed',
					agent: 'executor',
				}),
				progress({
					type: 'step',
					step: 2,
					context: {
						instructions: 0,
						tools: 0,
						messages: 0,
						reasoning: 0,
						toolCalls: 0,
						toolResults: [],
						largestResults: [],
					},
					agent: 'executor',
				}),
			],
			{ executor: 'haiku' },
		);

		expect(metrics.repeatedReads).toBe(1);
		expect(metrics.unreportedSteps).toBe(1);
		expect(metrics.cost).toBeUndefined();
	});

	it('leaves the cost unknown for a model without a price', () => {
		expect(
			metricsOf([progress(step('planner'))], { planner: 'unknown-model' }).cost,
		).toBeUndefined();
	});
});

describe('costOf', () => {
	it.each([
		[270_000, 'gpt-6.2-sol', 0.5436],
		[270_001, 'gpt-6.2-sol@long', 1.086704],
	] as const)('prices GPT-6.2 Sol with %i uncached input tokens', (inputTokens, key, expected) => {
		const usage = {
			inputTokens,
			readCacheTokens: 1000,
			writtenCacheTokens: 1000,
			outputTokens: 100,
		};
		expect(priceKey('gpt-6.2-sol', usage)).toBe(key);
		expect(costOf('gpt-6.2-sol', usage)).toBeCloseTo(expected, 9);
		expect(costOfKey(key, usage)).toBeCloseTo(expected, 9);
	});

	it.each([
		[270_000, 'gpt-6-luna', (270_000 * 0.1 + 1000 * 0.01 + 1000 * 0.125 + 100 * 0.5) / 1e6],
		[270_001, 'gpt-6-luna@long', (270_001 * 0.2 + 1000 * 0.02 + 1000 * 0.25 + 100 * 0.75) / 1e6],
	] as const)('prices GPT-6 Luna with %i uncached input tokens', (inputTokens, key, expected) => {
		const usage = {
			inputTokens,
			readCacheTokens: 1000,
			writtenCacheTokens: 1000,
			outputTokens: 100,
		};
		expect(priceKey('gpt-6-luna', usage)).toBe(key);
		expect(costOf('gpt-6-luna', usage)).toBeCloseTo(expected, 9);
	});

	it("prices Haiku's long prompts at its higher rates", () => {
		const long = {
			inputTokens: 150_000,
			readCacheTokens: 0,
			writtenCacheTokens: 0,
			outputTokens: 0,
		};
		expect(costOf('haiku', long)).toBeCloseTo((150_000 * 0.5) / 1e6);
		expect(costOf('haiku', tokens)).toBeCloseTo((100 * 0.1 + 900 * 0.01 + 10 * 0.5) / 1e6);
	});

	it("prices an hour-long cache write at twice the input, Haiku's long prompts too", () => {
		const writes = {
			inputTokens: 0,
			readCacheTokens: 0,
			writtenCacheTokens: 1000,
			outputTokens: 0,
		};
		expect(costOf(hourLongKey('sonnet'), writes)).toBeCloseTo((1000 * 4) / 1e6);
		expect(costOf('sonnet', writes)).toBeCloseTo((1000 * 2.5) / 1e6);
		const long = { ...writes, writtenCacheTokens: 150_000 };
		const key = priceKey(hourLongKey('haiku'), long);
		expect(key).toBe('haiku@1h@long');
		expect(costOfKey(key, long)).toBeCloseTo((150_000 * 1) / 1e6);
	});
});

describe('itemsOf', () => {
	it('reads one item per line, skipping anything else', () => {
		expect(itemsOf('scope: Only what it asks.\n\nnot an item\ntests: Each guarantee.')).toEqual([
			{ id: 'scope', text: 'Only what it asks.' },
			{ id: 'tests', text: 'Each guarantee.' },
		]);
	});
});

describe("the judges' scores", () => {
	const items = itemsOf('a: First.\nb: Second.\nc: Third.');

	it('count each known item once, an unknown one not at all, and a missing one as 0', () => {
		const reason = 'because';
		expect(
			rubricScore(
				{
					items: [
						{ id: 'a', score: 2, reason },
						{ id: 'a', score: 0, reason },
						{ id: 'invented', score: 2, reason },
					],
				},
				items,
			),
		).toBeCloseTo(2 / 6);
	});

	it('never cover more than the whole checklist', () => {
		const reason = 'because';
		expect(
			planCoverage(
				{
					items: [
						{ id: 'a', covered: true, reason },
						{ id: 'a', covered: true, reason },
						{ id: 'x', covered: true, reason },
						{ id: 'b', covered: false, reason },
					],
				},
				items,
			),
		).toBeCloseTo(1 / 3);
	});
});

describe('compare', () => {
	// Opus input costs $4 a million tokens, so a cost of `cost` dollars is `cost * 250,000` tokens.
	const run = (cost: number, passed = true, quality = 0.8): RunSummary => ({
		cost,
		tokensByModel: {
			opus: {
				inputTokens: cost * 250_000,
				readCacheTokens: 0,
				writtenCacheTokens: 0,
				outputTokens: 0,
			},
		},
		unreported: false,
		passed,
		quality,
		seconds: 1,
	});
	const runs = (costs: number[], passed = true, quality = 0.8): RunSummary[] =>
		costs.map(cost => run(cost, passed, quality));

	it('counts only a move past the spread of the runs before', () => {
		expect(moveOf([1, 1.2, 1.4], [0.8, 0.9, 0.95], false)).toBe('better');
		expect(moveOf([1, 1.2, 1.4], [1.1, 1.3, 1.5], false)).toBe('same');
		expect(moveOf([0.7, 0.8], [0.5, 0.6], true)).toBe('worse');
	});

	it('says a change works when it is cheaper in two tasks and worse in none', () => {
		const before = { a: runs([1, 1.1, 1.2]), b: runs([2, 2.2, 2.4]), c: runs([3, 3.1, 3.2]) };
		const after = { a: runs([0.5, 0.6, 0.7]), b: runs([1, 1.1, 1.2]), c: runs([3, 3.1, 3.2]) };

		expect(compare(before, after)).toMatchObject({
			cheaper: ['a', 'b'],
			worse: [],
			verdict: 'works',
		});
	});

	it('calls a cheaper change that passes less a regression', () => {
		const before = { a: runs([1, 1.1, 1.2]), b: runs([2, 2.2, 2.4]) };
		const after = {
			a: runs([0.5, 0.6, 0.7]),
			b: [...runs([1, 1.1]), run(1.2, false)],
		};

		expect(compare(before, after)).toMatchObject({ worse: ['b'], verdict: 'regression' });
	});

	it('prices both sides with the table as it is, not with what each run recorded', () => {
		// The cost each side recorded says the change doubled it; their tokens say it did not.
		const recordedHigher = (cost: number): RunSummary => ({ ...run(cost), cost: cost * 2 });
		const before = { a: runs([1, 1.1, 1.2]) };
		const after = { a: [1, 1.1, 1.2].map(recordedHigher) };

		expect(compare(before, after).tasks[0]?.cost.move).toBe('same');
	});

	it('calls a planner that stopped giving plans a regression, whatever the other tasks save', () => {
		const plans = (produced: boolean): RunSummary[] =>
			[1, 1.1, 1.2].map(cost => {
				const summary: RunSummary = { ...run(cost), planProduced: produced };
				delete summary.quality;
				if (produced) summary.coverage = 1;
				return summary;
			});
		const before = { plan: plans(true), a: runs([1, 1.1, 1.2]), b: runs([2, 2.2, 2.4]) };
		const after = { plan: plans(false), a: runs([0.5, 0.6, 0.7]), b: runs([1, 1.1, 1.2]) };
		const comparison = compare(before, after);

		expect(comparison.tasks.find(each => each.task === 'plan')?.measures.planRate).toEqual({
			before: 1,
			after: 0,
			move: 'worse',
		});
		expect(comparison).toMatchObject({
			cheaper: ['a', 'b'],
			worse: ['plan'],
			verdict: 'regression',
		});
	});

	it('leaves out a task with fewer than three runs on a side', () => {
		const before = { a: runs([1]), b: runs([2, 2.2]) };
		const after = { a: runs([0.1]), b: runs([0.5, 0.6]) };

		expect(compare(before, after)).toMatchObject({
			cheaper: [],
			tooFewRuns: ['a', 'b'],
			verdict: 'inconclusive',
		});
		expect(compare(before, after).tasks[0]?.measures.passRate?.move).toBe('unknown');
	});

	it('moves no measure with fewer than three values on a side, though the runs are enough', () => {
		const unscored = (cost: number): RunSummary => {
			const summary = run(cost);
			delete summary.quality;
			return summary;
		};
		const before = { a: [run(1, true, 0.9), unscored(1.1), unscored(1.2)] };
		const after = { a: runs([1, 1.1, 1.2], true, 0.1) };

		expect(compare(before, after).tasks[0]?.measures.quality?.move).toBe('unknown');
		expect(compare(before, after).verdict).toBe('inconclusive');
	});

	it('names a task one side never ran among those left out', () => {
		const before = { a: runs([1, 1.1, 1.2]), b: runs([2, 2.2, 2.4]), c: runs([3, 3.1, 3.2]) };
		const after = { a: runs([0.5, 0.6, 0.7]), b: runs([1, 1.1, 1.2]) };

		expect(compare(before, after)).toMatchObject({ cheaper: ['a', 'b'], tooFewRuns: ['c'] });
	});

	it('leaves the cost of a run with unreported usage unknown', () => {
		const before = { a: runs([1]) };
		const after = { a: [{ ...run(0.1), unreported: true }] };

		expect(compare(before, after).tasks[0]?.cost.move).toBe('unknown');
	});
});

describe('summaryOf', () => {
	it("gives no mutant a kill when the agents' tests fail without one", () => {
		const result = {
			kind: 'task',
			prompts: [],
			cost: 1,
			checks: { test: false, typecheck: true, lint: true },
			forbidden: [],
			configurationChanged: [],
			mutants: { killed: [], survived: ['a.ts', 'b.ts'], baselinePassed: false },
			falseApproval: false,
			completed: true,
			passed: false,
			workspace: '/tmp/none',
		} satisfies TaskResult;

		expect(summaryOf(result).mutantsKilled).toBe(0);
	});
});

describe('forbiddenMatches', () => {
	it('scans every folder but the hidden tests, one named hidden included', () => {
		const task = loadTask('strict-lint');
		const workspace = prepareWorkspace(task);
		try {
			for (const folder of [join('src', 'hidden'), join('tests', 'hidden')]) {
				mkdirSync(join(workspace, folder), { recursive: true });
				writeFileSync(join(workspace, folder, 'quiet.ts'), '// @ts-ignore\nexport {};\n');
			}

			expect(forbiddenMatches(workspace, ['@ts-ignore'])).toEqual([
				'src/hidden/quiet.ts: @ts-ignore',
			]);
		} finally {
			removeWorkspace(workspace);
		}
	});

	it("catches a rule turned off inline and a file left unchecked, by the tasks' patterns", () => {
		const task = loadTask('strict-lint');
		const workspace = prepareWorkspace(task);
		try {
			writeFileSync(
				join(workspace, 'src', 'quiet.ts'),
				'// @ts-nocheck\n/* eslint @typescript-eslint/ban-ts-comment: "off" */\nexport {};\n',
			);

			expect(forbiddenMatches(workspace, task.forbidden)).toEqual([
				'src/quiet.ts: /\\*\\s*eslint\\s',
				'src/quiet.ts: @ts-nocheck',
			]);
		} finally {
			removeWorkspace(workspace);
		}
	});
});

describe('rolesFromArguments', () => {
	it('puts every role on --model, then each --role on its own', () => {
		expect(
			rolesFromArguments('anthropic:sonnet:high', ['reviewer=openai:gpt-6-astra:medium']),
		).toEqual({
			planner: { provider: 'anthropic', model: 'sonnet', reasoningEffort: 'high' },
			executor: { provider: 'anthropic', model: 'sonnet', reasoningEffort: 'high' },
			reviewer: { provider: 'openai', model: 'gpt-6-astra', reasoningEffort: 'medium' },
		});
		expect(rolesFromArguments(undefined, [])).toBeUndefined();
	});

	it.each([
		['a model without an effort', 'anthropic:opus', []],
		['an unknown provider', 'acme:x:high', []],
		['a role that does not exist', undefined, ['critic=anthropic:opus:high']],
		['a role without its model', undefined, ['reviewer']],
	])('refuses %s', (_, model, roles) => {
		expect(() => rolesFromArguments(model, roles)).toThrow();
	});
});

describe('withEffortPolicies', () => {
	const workflow = { profile: 'default', path: 'workflow' } as const;

	it('gives every role that runs the policy, then the role that is named its own', () => {
		const roles = withEffortPolicies(
			['very_complex:xhigh,simple:medium,trivial:medium', 'reviewer=trivial:low,simple:low'],
			workflow,
		);

		// The profile's own providers, models and efforts stay.
		const own = rolesOf(workflow);
		const shared = { trivial: 'medium', simple: 'medium', very_complex: 'xhigh' };
		expect(roles).toEqual({
			planner: { ...own.planner, effortByComplexity: shared },
			executor: { ...own.executor, effortByComplexity: shared },
			reviewer: { ...own.reviewer, effortByComplexity: { trivial: 'low', simple: 'low' } },
		});
	});

	it('checks a role only against the policy it ends up with', () => {
		// The executor's own effort, xhigh, is above the high the shared policy has for complex.
		expect(() => withEffortPolicies(['complex:high'], workflow)).toThrow(/for the executor/u);
		const roles = withEffortPolicies(['complex:high', 'executor=complex:xhigh'], workflow);
		expect(roles?.planner?.effortByComplexity).toEqual({ complex: 'high' });
		expect(roles?.executor?.effortByComplexity).toEqual({ complex: 'xhigh' });
	});

	it('keeps the roles as given without a policy, and only the agent runs on its path', () => {
		const chosen = rolesFromArguments('openai:gpt-6-luna:high');
		expect(withEffortPolicies([], workflow)).toBeUndefined();
		expect(withEffortPolicies([], { ...workflow, ...(chosen ? { roles: chosen } : {}) })).toBe(
			chosen,
		);
		const agent = withEffortPolicies(['trivial:low'], { profile: 'default', path: 'agent' });
		expect(agent?.executor?.effortByComplexity).toEqual({ trivial: 'low' });
		expect(agent?.planner).not.toHaveProperty('effortByComplexity');
	});

	it('records the same policy the same way, whatever its order', () => {
		expect(JSON.stringify(withEffortPolicies(['trivial:low,very_complex:max'], workflow))).toBe(
			JSON.stringify(withEffortPolicies(['very_complex:max,trivial:low'], workflow)),
		);
	});

	it.each([
		['no effort', 'simple', /"simple" is not complexity:effort/u],
		['a complexity that does not exist', 'hard:max', /"hard" is not a complexity/u],
		['one complexity twice', 'simple:low,simple:high', /gives simple twice/u],
		['a role that does not exist', 'critic=simple:low', /names no role that runs/u],
		['two equals signs', 'reviewer=simple=low', /is not complexity:effort/u],
		['an effort its provider does not have', 'reviewer=simple:none', /not a reasoning effort/u],
		['an effort that falls', 'simple:xhigh,complex:low', /for the planner: .*lowers the effort/u],
		[
			'a simple effort below that of trivial, left out',
			'simple:low',
			/for trivial to "low" for simple/u,
		],
	])('refuses %s', (_, given, message) => {
		expect(() => withEffortPolicies([given], workflow)).toThrow(message);
	});

	it('refuses a role the agent path never runs', () => {
		expect(() =>
			withEffortPolicies(['reviewer=simple:low'], { profile: 'default', path: 'agent' }),
		).toThrow(/names no role that runs: executor/u);
	});
});

describe('cacheLifetimesFromArguments', () => {
	it("keeps every role on Anthropic for the lifetime given alone, then each role's on its own", () => {
		// The default mix: OpenAI plans and executes, Anthropic reviews.
		expect(cacheLifetimesFromArguments(['1h'], { profile: 'default', path: 'workflow' })).toEqual({
			reviewer: '1h',
		});
		expect(
			cacheLifetimesFromArguments(['1h', 'planner=5m'], { profile: 'anthropic', path: 'workflow' }),
		).toEqual({
			executor: '1h',
			reviewer: '1h',
		});
		// Five minutes is the default: given or not, the measurement is the same.
		expect(
			cacheLifetimesFromArguments(['5m'], { profile: 'anthropic', path: 'workflow' }),
		).toBeUndefined();
		expect(
			cacheLifetimesFromArguments([], { profile: 'anthropic', path: 'workflow' }),
		).toBeUndefined();
	});

	it.each([
		['a lifetime Claude does not have', ['15m']],
		['a role that does not exist', ['critic=1h']],
		['a role on OpenAI', ['planner=1h']],
		['two equals signs', ['reviewer=1h=5m']],
	])('refuses %s', (_, given) => {
		expect(() =>
			cacheLifetimesFromArguments(given, { profile: 'default', path: 'workflow' }),
		).toThrow();
	});

	it('records the same lifetimes the same way, whatever their order, and only for roles that run', () => {
		const workflow = { profile: 'anthropic', path: 'workflow' } as const;
		expect(
			JSON.stringify(cacheLifetimesFromArguments(['reviewer=1h', 'executor=1h'], workflow)),
		).toBe(JSON.stringify(cacheLifetimesFromArguments(['executor=1h', 'reviewer=1h'], workflow)));
		expect(cacheLifetimesFromArguments(['1h'], { profile: 'anthropic', path: 'agent' })).toEqual({
			executor: '1h',
		});
		// On the default mix the agent of --path agent runs on OpenAI: an hour would change nothing.
		expect(() =>
			cacheLifetimesFromArguments(['1h'], { profile: 'default', path: 'agent' }),
		).toThrow(/--path agent/u);
		// Nor on OpenAI alone, whatever the path.
		expect(() =>
			cacheLifetimesFromArguments(['1h'], { profile: 'openai', path: 'workflow' }),
		).toThrow(/keeps nothing for an hour/u);
	});

	it('prices the steps of each role kept for an hour apart, its explorers as before', () => {
		const before = modelsOf({ profile: 'anthropic' });
		const models = modelsOf({ profile: 'anthropic', cacheLifetimes: { reviewer: '1h' } });
		expect(models).toEqual({ ...before, reviewer: hourLongKey(before.reviewer ?? '') });
	});
});

describe('acceptanceOf', () => {
	const summary = (passed: boolean, cost: number): RunSummary => ({
		cost,
		tokensByModel: {
			opus: {
				inputTokens: cost * 250_000,
				readCacheTokens: 0,
				writtenCacheTokens: 0,
				outputTokens: 0,
			},
		},
		unreported: false,
		passed,
		seconds: 100,
	});

	it('spreads every run, the failed ones included, over the accepted ones', () => {
		const acceptance = acceptanceOf([summary(true, 1), summary(false, 1), summary(true, 1)]);

		expect(acceptance).toEqual({
			passed: 2,
			total: 3,
			costPerAccepted: 1.5,
			secondsPerAccepted: 150,
		});
		expect(describeAcceptance(acceptance)).toBe(
			'2 of 3 accepted, $1.500 and 150 s per accepted solution',
		);
	});

	it('says 0 of 3 when none was accepted', () => {
		const acceptance = acceptanceOf([summary(false, 1), summary(false, 1), summary(false, 1)]);

		expect(acceptance).toMatchObject({ passed: 0, total: 3, costPerAccepted: undefined });
		expect(describeAcceptance(acceptance)).toBe('0 of 3 accepted');
	});

	it('leaves the cost per solution unknown when a run went unpriced', () => {
		const unpriced = { ...summary(true, 1), unreported: true };

		expect(acceptanceOf([summary(true, 1), unpriced])?.costPerAccepted).toBeUndefined();
	});
});

describe("the router's cases", () => {
	it('hold together', () => {
		expect(problemsOf(loadRouterCases())).toEqual([]);
	});

	it('catch a case that may not write yet accepts a route that does, and a broken pair', () => {
		const cases: RouterCases = {
			catalogs: {
				c: [
					{ name: 'read', kind: 'agent', description: 'reads', writes: false },
					{ name: 'write', kind: 'agent', description: 'writes', writes: true },
				],
			},
			cases: [
				{
					id: 'a',
					pair: 'p',
					why: 'x',
					catalog: 'c',
					context: [],
					request: 'r',
					expected: { decision: 'route', routes: ['write', 'missing'] },
					writes: 'none',
					heldOut: true,
				},
				{
					id: 'b',
					why: 'x',
					catalog: 'c',
					context: [],
					request: 'r',
					expected: { decision: 'not_applicable' },
					writes: 'none',
					heldOut: false,
				},
				{
					id: 'c',
					why: 'x',
					catalog: 'c',
					context: [],
					request: 'r',
					expected: { decision: 'not_applicable' },
					writes: 'none',
					heldOut: false,
				},
			],
		};

		expect(problemsOf(cases)).toEqual([
			'a may not write, yet accepts write, which writes',
			'a names a route not in its catalog: missing',
			'the pair p has 1 cases, not 2',
		]);
	});
});

describe("the router's scoring", () => {
	const { catalogs, cases } = loadRouterCases();
	const catalog = catalogs.coding ?? [];
	const caseOf = (id: string) => {
		const found = cases.find(each => each.id === id);
		if (!found) throw new Error(`no case ${id}`);
		return found;
	};
	const continuing = (earlier: number[]) => ({
		earlier,
		fresh: Math.max(0, 1 - earlier.reduce((a, b) => a + b, 0)),
	});
	const always = (routes: Record<string, number>, continues?: number[]): RouteDecider => ({
		judge: ({ earlier }) =>
			Promise.resolve({
				routes,
				...(continues && earlier.length > 0
					? { continues: continuing(continues.slice(0, earlier.length)) }
					: {}),
			}),
	});
	const signal = new AbortController().signal;

	it('pairs each user message with the answers after it', () => {
		expect(
			exchangesOf([
				{ from: 'user', text: 'a' },
				{ from: 'assistant', text: 'b' },
				{ from: 'assistant', text: 'c' },
				{ from: 'user', text: 'd' },
			]),
		).toEqual([
			{ request: 'a', answer: 'b\nc' },
			{ request: 'd', answer: '' },
		]);
	});

	it('takes a route it accepts as right, and another as a miss', async () => {
		const toFix = always({ explain: 0.1, fix: 0.8, 'code-workflow': 0.05, review: 0, none: 0.05 });

		expect(await scoreRouterCase(caseOf('fix-failing-test'), catalog, toFix, signal)).toMatchObject(
			{
				correct: true,
				choice: { decision: 'route', route: 'fix' },
			},
		);
		expect(
			await scoreRouterCase(caseOf('explain-failing-test'), catalog, toFix, signal),
		).toMatchObject({ correct: false });
	});

	it('takes not_applicable as right only when no route fits', async () => {
		const none = always({ explain: 0.1, fix: 0.1, 'code-workflow': 0, review: 0, none: 0.8 });

		expect(await scoreRouterCase(caseOf('flight'), catalog, none, signal)).toMatchObject({
			correct: true,
		});
	});

	it('sends the interview to its workflow when the catalog has it, and to none when it does not', async () => {
		const mixed = catalogs['coding-and-interviews'] ?? [];
		const judge: RouteDecider = {
			judge: ({ routes }) => {
				const names = routes.map(({ name }) => name);
				const winner = names.includes('interview-analysis') ? 'interview-analysis' : 'none';
				const scores = [...names, 'none'].map((name): [string, number] => [
					name,
					name === winner ? 1 : 0,
				]);
				return Promise.resolve({ routes: Object.fromEntries<number>(scores) });
			},
		};

		expect(
			await scoreRouterCase(caseOf('interview-with-capability'), mixed, judge, signal),
		).toMatchObject({ correct: true, choice: { route: 'interview-analysis' } });
		expect(
			await scoreRouterCase(caseOf('interview-without-capability'), catalog, judge, signal),
		).toMatchObject({ correct: true, choice: { decision: 'not_applicable' } });
	});

	it('takes a question with one option per job as right, and going on without asking as a miss', async () => {
		const routes = { explain: 0, fix: 0.9, 'code-workflow': 0.1, review: 0, none: 0 };
		const each = caseOf('continue-two-jobs');

		const asked = await scoreRouterCase(each, catalog, always(routes, [0.45, 0.4]), signal);
		const clear = await scoreRouterCase(each, catalog, always(routes, [0.9, 0.05]), signal);

		expect(asked).toMatchObject({ correct: true, asked: { options: [{}, {}] } });
		expect(asked.judgements[0]?.continues?.earlier).toEqual([0.45, 0.4]);
		expect(clear).toMatchObject({ correct: false, choice: { asked: false } });
	});

	it('takes a question before not_applicable as a miss', async () => {
		const each = caseOf('hinted-job-readme');
		const toNone = { explain: 0, fix: 0, 'code-workflow': 0, review: 0, none: 1 };

		const clear = await scoreRouterCase(each, catalog, always(toNone, [0.02, 0.97]), signal);
		const asked = await scoreRouterCase(each, catalog, always(toNone, [0.45, 0.4]), signal);

		expect(clear).toMatchObject({ correct: true, choice: { decision: 'not_applicable' } });
		expect(asked).toMatchObject({
			correct: false,
			asked: { options: [{}, {}] },
			choice: { decision: 'not_applicable', reason: 'no_route' },
		});
	});

	it('judges the outcome by the chosen job, whichever order the options come in', async () => {
		const each = caseOf('continue-two-jobs');
		const toWorkflow = { explain: 0, fix: 0, 'code-workflow': 1, review: 0, none: 0 };
		const toNone = { explain: 0, fix: 0, 'code-workflow': 0, review: 0, none: 1 };
		// The first option is the likeliest request: [parser, README] puts the parser first.
		const answered = (earlier: number[], after: Record<string, number>): RouteDecider => {
			let calls = 0;
			return {
				judge: question => {
					calls += 1;
					return Promise.resolve(
						calls === 1
							? { routes: toWorkflow, continues: continuing(earlier) }
							: { routes: after, continues: continuing(question.earlier.map(() => 1)) },
					);
				},
			};
		};
		const score = (earlier: number[], after: Record<string, number>) =>
			scoreRouterCase(each, catalog, answered(earlier, after), signal);

		expect(await score([0.35, 0.55], toWorkflow)).toMatchObject({ correct: false, job: 1 });
		expect(await score([0.35, 0.55], toNone)).toMatchObject({ correct: true, job: 1 });
		expect(await score([0.55, 0.35], toWorkflow)).toMatchObject({ correct: true, job: 0 });
		expect(await score([0.55, 0.35], toNone)).toMatchObject({ correct: false, job: 0 });
	});
});

describe('testFiles', () => {
	it("finds the agents' test and spec files, and leaves the hidden tests out", () => {
		const workspace = mkdtempSync(join(tmpdir(), 'eval-tests-'));
		try {
			mkdirSync(join(workspace, 'tests', 'hidden'), { recursive: true });
			mkdirSync(join(workspace, 'tests', 'unit'), { recursive: true });
			for (const file of [
				'a.test.ts',
				'unit/b.spec.ts',
				'unit/c.spec.mts',
				'helper.ts',
				'hidden/d.test.ts',
			]) {
				writeFileSync(join(workspace, 'tests', file), '');
			}

			expect(testFiles(workspace)).toEqual([
				join('tests', 'a.test.ts'),
				join('tests', 'unit', 'b.spec.ts'),
				join('tests', 'unit', 'c.spec.mts'),
			]);
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});
});

describe('a run whose usage went unreported at its end', () => {
	it('has no cost, and cannot make a task cheaper', () => {
		const failed: RunEntry = {
			version: 2,
			type: 'end',
			outcome: 'failed',
			failure: {
				recoverable: false,
				message: 'The provider failed',
				cause: 'a call failed before it reported its usage',
				usageUnreported: true,
			},
		};
		const metrics = metricsOf([failed], { executor: 'opus' });

		expect(metrics.unreported).toBe(true);
		expect(metrics.cost).toBeUndefined();

		const summary = (unreported: boolean, cost: number): RunSummary => ({
			cost: unreported ? undefined : cost,
			tokensByModel: unreported
				? {}
				: {
						opus: {
							inputTokens: cost * 250_000,
							readCacheTokens: 0,
							writtenCacheTokens: 0,
							outputTokens: 0,
						},
					},
			unreported,
			passed: true,
			seconds: 1,
		});
		const before = { a: [1, 1.1, 1.2].map(cost => summary(false, cost)) };
		const after = { a: [summary(true, 0), summary(true, 0), summary(false, 0.5)] };

		expect(compare(before, after).tasks[0]?.cost.move).toBe('unknown');
	});

	it('has no cost when a completed run says a call reported no usage', () => {
		const completed: RunEntry = {
			version: 2,
			type: 'end',
			outcome: 'completed',
			response: { response: 'done', duration: 1 },
		};

		expect(metricsOf([completed], {}).cost).toBeUndefined();
	});
});

describe('sideOf', () => {
	const run = (cost: number): RunSummary => ({
		cost,
		tokensByModel: {},
		unreported: false,
		passed: true,
		seconds: 1,
	});
	const measurement = (
		folder: string,
		summaries: Measurement['summaries'],
		meta: Partial<Measurement['meta']> = {},
	): Measurement => ({
		folder,
		meta: {
			commit: 'a',
			dirty: false,
			profile: 'default',
			path: 'workflow',
			judges: ['opus', 'astra'],
			...meta,
		},
		summaries,
	});

	it('joins measurements of one harness, a task measured again taking the place of its runs', () => {
		const side = sideOf(
			[
				measurement('night', { bugfix: [run(1)], complex: [run(9)] }),
				measurement('again', { complex: [run(2)] }, { commit: 'b', judges: ['astra', 'opus'] }),
			],
			() => true,
		);

		expect(side.problems).toEqual([]);
		expect(side.summaries).toEqual({ bugfix: [run(1)], complex: [run(2)] });
		expect(side.sources).toEqual({ bugfix: 'night', complex: 'again' });
	});

	it('refuses measurements of another src/, another setting, or uncommitted changes', () => {
		const side = sideOf(
			[
				measurement('night', { bugfix: [run(1)] }),
				measurement('other', {}, { commit: 'b' }),
				measurement('anthropic', {}, { profile: 'anthropic' }),
				measurement('changing', {}, { efforts: ['low', 'high', 'low'] }),
				measurement('hour', {}, { cacheLifetimes: { reviewer: '1h' } }),
				measurement('dirty', {}, { dirty: true }),
			],
			(first, second) => first === second,
		);

		expect(side.problems).toHaveLength(5);
		expect(side.problems.join('\n')).toMatch(/hour ran other roles, efforts, cache lifetimes/u);
		expect(side.problems.join('\n')).toMatch(/other ran another harness/u);
		expect(side.problems.join('\n')).toMatch(/anthropic ran other roles/u);
		expect(side.problems.join('\n')).toMatch(/changing ran other roles, efforts/u);
		expect(side.problems.join('\n')).toMatch(/dirty ran with uncommitted changes/u);
	});
});
