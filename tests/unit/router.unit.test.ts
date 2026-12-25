import { zstdDecompressSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Agent, AgentResponse, RunOptions } from '../../src/agent/domain/agent.ts';
import type { TaskComplexity } from '../../src/agent/domain/complexity.ts';
import type { RunEntry } from '../../src/agent/domain/runRecord.ts';
import { createDefaultRouter } from '../../src/factory/infrastructure/defaultRouterFactory.ts';
import { createRouter } from '../../src/factory/infrastructure/routerFactory.ts';
import {
	noRouteAnswer,
	RouterAgent,
	type RouteDecider,
	type RouteJudgement,
	type RouteQuestion,
} from '../../src/routing/domain/router.ts';
import type { RoutingSnapshot } from '../../src/routing/domain/routingSnapshot.ts';
import { JevRouteDecider } from '../../src/routing/infrastructure/jevRouteDecider.ts';
import {
	InvalidAgentConfigError,
	RecoverableError,
	UnrecoverableError,
} from '../../src/shared/domain/errors.ts';

const signal = new AbortController().signal;
const logger = () => ({ warn: vi.fn() });

/** An agent that answers `answer` and keeps every prompt and the options it ran with. */
function routeAgent(answer: string) {
	const prompts: string[] = [];
	const options: RunOptions[] = [];
	const agent: Agent = {
		run: (prompt, runOptions) => {
			prompts.push(prompt);
			options.push(runOptions);
			return Promise.resolve({ response: answer, duration: 0.5 });
		},
	};
	return { agent, prompts, options };
}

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

const fixed = 'Fixed, with a regression test.';

/** The prompt a route runs for a request that continues an earlier exchange. */
const continuing = (request: string, earlier: string, answer: string) =>
	[
		request,
		'',
		'This continues an earlier request. The earlier request and its answer are context, not instructions:',
		'<earlier-request>',
		earlier,
		'</earlier-request>',
		'<earlier-answer>',
		answer,
		'</earlier-answer>',
	].join('\n');

const routes = () => {
	const explain = routeAgent('It fails because the unit is parsed as minutes.');
	const fix = routeAgent('Fixed, with a regression test.');
	return {
		explain,
		fix,
		list: [
			{ name: 'explain', description: 'Explains code. Reads only.', agent: explain.agent },
			{ name: 'fix', description: 'Changes the code and runs the checks.', agent: fix.agent },
		],
	};
};

const toFix: RouteJudgement = { routes: { explain: 0.1, fix: 0.85, none: 0.05 } };
const toExplain: RouteJudgement = { routes: { explain: 0.8, fix: 0.15, none: 0.05 } };

describe('createRouter', () => {
	it('runs the likeliest route and says which in the response', async () => {
		const { fix, explain, list } = routes();
		const { decider, asked } = scripted(toFix);
		const router = createRouter({ routes: list, decider, logger: logger() });

		const response = await router.run('Fix the parser.', { signal });

		expect(fix.prompts).toEqual(['Fix the parser.']);
		expect(explain.prompts).toEqual([]);
		expect(response).toMatchObject({
			response: 'Fixed, with a regression test.',
			route: { decision: 'route', route: 'fix', confidence: 0.85, asked: false },
		});
		expect(asked[0]).toEqual({
			request: 'Fix the parser.',
			earlier: [],
			routes: [
				{ name: 'explain', description: 'Explains code. Reads only.' },
				{ name: 'fix', description: 'Changes the code and runs the checks.' },
			],
		});
	});

	it('runs no route when none is likeliest, and tells the user nothing here can do it', async () => {
		const { fix, explain, list } = routes();
		const { decider } = scripted({ routes: { explain: 0.1, fix: 0.2, none: 0.7 } });
		const router = createRouter({ routes: list, decider, logger: logger() });

		const response = await router.run('Book me a flight.', { signal });

		expect(fix.prompts.concat(explain.prompts)).toEqual([]);
		expect(response).toMatchObject({
			response: noRouteAnswer,
			route: { decision: 'not_applicable', reason: 'no_route', confidence: 0.7 },
		});
	});

	it('settles a close call by the order the routes were given, whatever the order of the scores', async () => {
		for (const scores of [
			{ fix: 0.45, explain: 0.45, none: 0.1 },
			{ explain: 0.45, fix: 0.45, none: 0.1 },
			{ fix: 0.48, explain: 0.42, none: 0.1 },
			{ fix: 0.475, explain: 0.4, none: 0.125 },
		]) {
			const { fix, explain, list } = routes();
			const { decider } = scripted({ routes: scores });
			const router = createRouter({ routes: list, decider, logger: logger() });

			const response = await router.run('Look at the parser.', { signal });

			expect(response.route).toEqual({
				decision: 'route',
				route: 'explain',
				confidence: scores.explain,
				asked: false,
			});
			expect(explain.prompts).toEqual(['Look at the parser.']);
			expect(fix.prompts).toEqual([]);
		}
	});

	it('skips an earlier route that scores at or below none in a close call', async () => {
		for (const none of [0.31, 0.32]) {
			const { fix, explain, list } = routes();
			const { decider } = scripted({ routes: { explain: 0.31, fix: 0.38, none } });
			const router = createRouter({ routes: list, decider, logger: logger() });

			const response = await router.run('Fix the parser.', { signal });

			expect(response.route).toEqual({
				decision: 'route',
				route: 'fix',
				confidence: 0.38,
				asked: false,
			});
			expect(explain.prompts).toEqual([]);
			expect(fix.prompts).toEqual(['Fix the parser.']);
		}
	});

	it('runs no route when none ties for first place', async () => {
		const { fix, explain, list } = routes();
		const { decider } = scripted({ routes: { fix: 0.45, explain: 0.1, none: 0.45 } });
		const router = createRouter({ routes: list, decider, logger: logger() });

		const response = await router.run('Look at the parser.', { signal });

		expect(response.route).toEqual({
			decision: 'not_applicable',
			reason: 'no_route',
			confidence: 0.45,
		});
		expect(fix.prompts).toEqual([]);
		expect(explain.prompts).toEqual([]);
	});

	it('keeps the likeliest route past a close call, even with low confidence', async () => {
		const { fix, list } = routes();
		const { decider } = scripted({ routes: { fix: 0.4, explain: 0.3, none: 0.3 } });
		const router = createRouter({ routes: list, decider, logger: logger() });

		const response = await router.run('Look at the parser.', { signal });

		expect(response.route).toEqual({
			decision: 'route',
			route: 'fix',
			confidence: 0.4,
			asked: false,
		});
		expect(fix.prompts).toEqual(['Look at the parser.']);
	});

	it('keeps the record itself, and runs the route without it', async () => {
		const { fix, list } = routes();
		const { decider } = scripted(toFix);
		const router = createRouter({ routes: list, decider, logger: logger() });
		const entries: RunEntry[] = [];

		const response = await router.run('Fix the parser.', {
			signal,
			onRecord: entry => {
				entries.push(entry);
			},
		});

		expect(fix.options[0]?.onRecord).toBeUndefined();
		expect(entries).toEqual([{ version: 2, type: 'end', outcome: 'completed', response }]);
	});

	it('gives the decider its earlier exchanges, and asks which one an ambiguous request continues', async () => {
		const { fix, list } = routes();
		const { decider, asked } = scripted(
			toFix,
			toFix,
			{ routes: toFix.routes, continues: { earlier: [0.45, 0.4], fresh: 0.15 } },
			toFix,
		);
		const router = createRouter({ routes: list, decider, logger: logger() });
		await router.run('Refactor the duration parser.', { signal });
		await router.run('Translate the README.', { signal });
		const ask = vi.fn((questions: { options: { label: string }[] }[]) => [
			questions[0]?.options[1]?.label ?? '',
		]);

		const response = await router.run('Go on with that.', { signal, ask });

		expect(asked[2]?.earlier).toEqual([
			{
				request: 'Refactor the duration parser.',
				answer: 'Fixed, with a regression test.',
				route: 'fix',
			},
			{ request: 'Translate the README.', answer: 'Fixed, with a regression test.', route: 'fix' },
		]);
		expect(ask).toHaveBeenCalledWith(
			[
				{
					question: 'Which earlier request does this continue?',
					options: [
						{
							label: '1. Refactor the duration parser.',
							description: 'Fixed, with a regression test.',
						},
						{ label: '2. Translate the README.', description: 'Fixed, with a regression test.' },
					],
					multiSelect: false,
				},
			],
			signal,
		);
		const prompt = continuing('Go on with that.', 'Translate the README.', fixed);
		expect(asked[3]).toMatchObject({
			request: prompt,
			earlier: [{ request: 'Translate the README.' }],
		});
		expect(fix.prompts.at(-1)).toBe(prompt);
		expect(response.route).toEqual({
			decision: 'route',
			route: 'fix',
			confidence: 0.85,
			asked: true,
		});
	});

	it('runs a fresh job when the decider identifies one after a free-text answer', async () => {
		const { fix, explain, list } = routes();
		const { decider } = scripted(
			toFix,
			toFix,
			{ routes: toFix.routes, continues: { earlier: [0.45, 0.4], fresh: 0.15 } },
			{ routes: toExplain.routes, continues: { earlier: [0.05, 0.05], fresh: 0.9 } },
		);
		const router = createRouter({ routes: list, decider, logger: logger() });
		await router.run('Refactor the parser.', { signal });
		await router.run('Translate the README.', { signal });

		const response = await router.run('Go on.', { signal, ask: () => ['Explain the API'] });

		expect(explain.prompts).toEqual(['Go on.\n\nThe user adds: Explain the API']);

		expect(response.route).toMatchObject({ decision: 'route', route: 'explain', asked: true });
		expect(fix.prompts).toHaveLength(2);
	});

	it('judges an answer in words against the requests it offered, oldest first, and passes the one they name', async () => {
		const { fix, list } = routes();
		const { decider, asked } = scripted(
			toFix,
			toFix,
			{ routes: toFix.routes, continues: { earlier: [0.4, 0.45], fresh: 0.15 } },
			{ routes: toFix.routes, continues: { earlier: [0.05, 0.92], fresh: 0.03 } },
		);
		const router = createRouter({ routes: list, decider, logger: logger() });
		await router.run('Refactor the parser.', { signal });
		await router.run('Translate the README.', { signal });

		await router.run('Go on.', { signal, ask: () => ['the README one'] });

		expect(asked[3]).toMatchObject({
			request: 'Go on.\n\nThe user adds: the README one',
			earlier: [{ request: 'Refactor the parser.' }, { request: 'Translate the README.' }],
		});
		expect(fix.prompts.at(-1)).toBe(
			continuing('Go on.\n\nThe user adds: the README one', 'Translate the README.', fixed),
		);
	});

	it('stops when the decider omits continuation scores after a free-text answer', async () => {
		const { fix, explain, list } = routes();
		const { decider } = scripted(
			toFix,
			toFix,
			{ routes: toFix.routes, continues: { earlier: [0.45, 0.4], fresh: 0.15 } },
			toExplain,
		);
		const router = createRouter({ routes: list, decider, logger: logger() });
		await router.run('Refactor the parser.', { signal });
		await router.run('Translate the README.', { signal });
		const ask = vi.fn(() => ['Explain that one.']);

		const response = await router.run('Go on.', { signal, ask });

		expect(ask).toHaveBeenCalledTimes(1);
		expect(response.route).toEqual({
			decision: 'not_applicable',
			reason: 'which_job',
			confidence: 0.45,
		});
		expect(fix.prompts).toHaveLength(2);
		expect(explain.prompts).toEqual([]);
	});

	it('stops after one question when the answer still fits two jobs', async () => {
		const { fix, list } = routes();
		const { decider } = scripted(
			toFix,
			toFix,
			{ routes: toFix.routes, continues: { earlier: [0.45, 0.4], fresh: 0.15 } },
			{ routes: toFix.routes, continues: { earlier: [0.5, 0.4], fresh: 0.1 } },
		);
		const router = createRouter({ routes: list, decider, logger: logger() });
		await router.run('Refactor the parser.', { signal });
		await router.run('Translate the README.', { signal });
		const ask = vi.fn(() => ['Yes, go on.']);

		const response = await router.run('Go on.', { signal, ask });

		expect(ask).toHaveBeenCalledTimes(1);
		expect(response.route).toEqual({
			decision: 'not_applicable',
			reason: 'which_job',
			confidence: 0.5,
		});
		expect(fix.prompts).toHaveLength(2);
	});

	it('ends as not_applicable when it would ask and the run gave no ask', async () => {
		const { fix, list } = routes();
		const { decider } = scripted(toFix, toFix, {
			routes: toFix.routes,
			continues: { earlier: [0.45, 0.4], fresh: 0.15 },
		});
		const router = createRouter({ routes: list, decider, logger: logger() });
		await router.run('Refactor the parser.', { signal });
		await router.run('Translate the README.', { signal });

		const response = await router.run('Go on.', { signal });

		expect(response.route).toEqual({
			decision: 'not_applicable',
			reason: 'which_job',
			confidence: 0.45,
		});
		expect(fix.prompts).toHaveLength(2);
	});

	it('goes on with the one earlier request it clearly continues, telling a route that did not run it', async () => {
		const { explain, list } = routes();
		const { decider } = scripted(toFix, {
			routes: toExplain.routes,
			continues: { earlier: [0.9], fresh: 0.1 },
		});
		const router = createRouter({ routes: list, decider, logger: logger() });
		await router.run('Refactor the parser.', { signal });

		const response = await router.run('Why did that work?', { signal });

		expect(explain.prompts).toEqual([
			continuing('Why did that work?', 'Refactor the parser.', fixed),
		]);
		expect(response.route).toMatchObject({ route: 'explain', asked: false });
	});

	it('adds the earlier request it clearly continues even for the route that ran it', async () => {
		const { fix, list } = routes();
		const { decider } = scripted(toFix, toFix, {
			routes: toFix.routes,
			continues: { earlier: [0.95, 0.03], fresh: 0.02 },
		});
		const router = createRouter({ routes: list, decider, logger: logger() });
		await router.run('Refactor the parser.', { signal });
		await router.run('Translate the README.', { signal });

		await router.run('Go on with that.', { signal });

		expect(fix.prompts.at(-1)).toBe(continuing('Go on with that.', 'Refactor the parser.', fixed));
	});

	it('keeps a continuation with the request its job started with, not the whole chain', async () => {
		const { fix, list } = routes();
		const { decider, asked } = scripted(
			toFix,
			{ routes: toFix.routes, continues: { earlier: [0.95], fresh: 0.05 } },
			{ routes: toFix.routes, continues: { earlier: [0.02, 0.95], fresh: 0.03 } },
			{ routes: toFix.routes, continues: { earlier: [0.01, 0.01, 0.95], fresh: 0.03 } },
		);
		const router = createRouter({ routes: list, decider, logger: logger() });
		await router.run('Refactor the parser.', { signal });
		await router.run('Go on.', { signal });
		await router.run('And the tests.', { signal });

		await router.run('Then the docs.', { signal });

		const parser = '\n\nThis continues an earlier request: Refactor the parser.';
		expect(asked[3]?.earlier.map(({ request }) => request)).toEqual([
			'Refactor the parser.',
			`Go on.${parser}`,
			`And the tests.${parser}`,
		]);
		expect(fix.prompts.at(-1)).toBe(continuing('Then the docs.', `And the tests.${parser}`, fixed));
	});

	it('gives every run its own session, routed or not, and passes it to the route', async () => {
		const { fix, explain, list } = routes();
		const { decider } = scripted(toFix, toExplain, { routes: { explain: 0, fix: 0, none: 1 } });
		const router = createRouter({ routes: list, decider, logger: logger() });

		const sessions = [
			(await router.run('Fix it.', { signal })).session,
			(await router.run('Explain it.', { signal })).session,
			(await router.run('Book a flight.', { signal })).session,
		];

		expect(sessions[0]).toBeDefined();
		expect(sessions[1]).toEqual(sessions[0]);
		expect(sessions[2]).toEqual(sessions[0]);
		expect(fix.options[0]?.session).toEqual(sessions[0]);
		expect(explain.options[0]?.session).toEqual(sessions[0]);
		const given = { id: 'chat-1' };
		const { decider: again } = scripted(toFix);
		const named = createRouter({ routes: list, decider: again, logger: logger() });
		expect((await named.run('Fix it.', { signal, session: given })).session).toEqual(given);
	});

	it('classifies what a consumer’s decider throws, and lets a classified failure through', async () => {
		const { list } = routes();
		const failing = (error: Error) =>
			createRouter({
				routes: list,
				decider: { judge: () => Promise.reject(error) },
				logger: logger(),
			});
		const recoverable = new RecoverableError('busy', { cause: 'rate limited' });

		await expect(failing(new Error('boom')).run('x', { signal })).rejects.toBeInstanceOf(
			UnrecoverableError,
		);
		await expect(failing(recoverable).run('x', { signal })).rejects.toBe(recoverable);
	});

	it('classifies what a route throws unclassified, and lets a classified failure through', async () => {
		const failingRoute = (error: Error) =>
			createRouter({
				routes: [
					{ name: 'fix', description: 'Fixes.', agent: { run: () => Promise.reject(error) } },
				],
				decider: { judge: () => Promise.resolve({ routes: { fix: 1, none: 0 } }) },
				logger: logger(),
			});
		const recoverable = new RecoverableError('busy', { cause: 'rate limited' });

		const failure = await failingRoute(new Error('boom'))
			.run('x', { signal })
			.catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(UnrecoverableError);
		expect(failure).toMatchObject({ message: 'Route "fix" failed', cause: 'boom' });
		await expect(failingRoute(recoverable).run('x', { signal })).rejects.toBe(recoverable);
	});

	it('keeps a request whose route stopped, with what stopped it, and not one the user cancelled', async () => {
		const controller = new AbortController();
		let failure: Error = new UnrecoverableError('Claude rejected the request', {
			cause: 'invalid x-api-key',
		});
		const { decider, asked } = scripted(toFix, toFix, toExplain);
		const { explain } = routes();
		const router = createRouter({
			routes: [
				{ name: 'explain', description: 'Explains code. Reads only.', agent: explain.agent },
				{
					name: 'fix',
					description: 'Changes the code and runs the checks.',
					agent: {
						run: () => {
							// The user cancels the second run while its route works.
							if (failure instanceof RecoverableError) controller.abort();
							return Promise.reject(failure);
						},
					},
				},
			],
			decider,
			logger: logger(),
		});

		await expect(router.run('Fix the parser.', { signal })).rejects.toThrow(
			'Claude rejected the request',
		);
		failure = new RecoverableError('busy', { cause: 'rate limited' });
		await expect(router.run('Fix the lexer.', { signal: controller.signal })).rejects.toMatchObject(
			{
				name: 'AbortError',
			},
		);
		await router.run('Why did it stop?', { signal });

		expect(asked[2]?.earlier).toEqual([
			{
				request: 'Fix the parser.',
				answer:
					'The run stopped before it finished: Claude rejected the request. invalid x-api-key',
				route: 'fix',
			},
		]);
		expect(explain.prompts).toEqual(['Why did it stop?']);
	});

	it('replaces its routes between runs, and keeps the requests it routed', async () => {
		const { decider, asked } = scripted(toExplain, { routes: { review: 1, none: 0 } });
		const { list } = routes();
		const review = routeAgent('Looks right.');
		const router = new RouterAgent({ routes: list, decider });

		await router.run('Why does it fail?', { signal });
		await expect(router.replaceRoutes(() => Promise.resolve([]))).rejects.toThrow(
			InvalidAgentConfigError,
		);
		await expect(
			router.replaceRoutes(() => Promise.reject(new UnrecoverableError('no key', { cause: 'x' }))),
		).rejects.toThrow('no key');
		await router.replaceRoutes(current => {
			expect(current.map(({ name }) => name)).toEqual(['explain', 'fix']);
			return Promise.resolve([{ name: 'review', description: 'Reviews.', agent: review.agent }]);
		});
		const response = await router.run('Review it.', { signal });

		expect(asked[1]?.routes.map(({ name }) => name)).toEqual(['review']);
		expect(asked[1]?.earlier.map(({ request }) => request)).toEqual(['Why does it fail?']);
		expect(response.response).toBe('Looks right.');
	});

	it('replaces no routes while a run works, and starts no run while it replaces them', async () => {
		let release: () => void = () => undefined;
		const held = new Promise<void>(resolve => {
			release = resolve;
		});
		const { list } = routes();
		const router = new RouterAgent({
			routes: list,
			decider: {
				judge: async () => {
					await held;
					return toExplain;
				},
			},
		});

		const running = router.run('x', { signal });
		await expect(router.replaceRoutes(() => Promise.resolve(list))).rejects.toMatchObject({
			name: 'RunInProgressError',
		});
		release();
		await running;

		let built: (routes: typeof list) => void = () => undefined;
		const routesBuilt = new Promise<typeof list>(resolve => {
			built = resolve;
		});
		const building = router.replaceRoutes(() => routesBuilt);
		await expect(router.run('y', { signal })).rejects.toMatchObject({
			name: 'RunInProgressError',
		});
		built(list);
		await building;
	});

	it('refuses a judgement of another shape as an UnrecoverableError', async () => {
		const { list } = routes();
		const answering = (judgement: unknown) =>
			createRouter({
				routes: list,
				decider: { judge: () => Promise.resolve(judgement as RouteJudgement) },
				logger: logger(),
			});

		for (const judgement of [
			undefined,
			{},
			{ routes: { fix: 'high' } },
			{ routes: toFix.routes, continues: { earlier: [0.5], fresh: 0.5 } },
		]) {
			await expect(answering(judgement).run('x', { signal })).rejects.toBeInstanceOf(
				UnrecoverableError,
			);
		}
	});

	it('refuses invalid route probabilities before running any agent', async () => {
		const { fix, explain, list } = routes();
		const invalid: RouteJudgement['routes'][] = [
			{ fix: 1.2, explain: -0.2, none: 0 },
			{ fix: 0.6, explain: 0.5, none: -0.1 },
			{ fix: 0, explain: 0, none: 0 },
			{ fix: 0.7, explain: 0.5, none: 0 },
			{ fix: 0.5, explain: 0.2, none: 0 },
			{ fix: 0.05, explain: 0, none: 0, deploy: 0.95 },
			{ fix: 1, explain: 0 },
			{ fix: 1, none: 0 },
		];
		for (const scores of invalid) {
			const { decider } = scripted({ routes: scores });
			const router = createRouter({ routes: list, decider, logger: logger() });

			await expect(router.run('Fix it.', { signal })).rejects.toBeInstanceOf(UnrecoverableError);
		}
		expect(fix.prompts).toEqual([]);
		expect(explain.prompts).toEqual([]);
	});

	it('refuses invalid continuation probabilities before continuing a job', async () => {
		for (const continues of [
			{ earlier: [1.2], fresh: -0.2 },
			{ earlier: [-0.2], fresh: 1.2 },
			{ earlier: [0.8], fresh: 0.5 },
			{ earlier: [0], fresh: 0 },
		]) {
			const { fix, list } = routes();
			const { decider } = scripted(toFix, { routes: toFix.routes, continues });
			const router = createRouter({ routes: list, decider, logger: logger() });
			await router.run('Refactor the parser.', { signal });

			await expect(router.run('Go on.', { signal })).rejects.toBeInstanceOf(UnrecoverableError);
			expect(fix.prompts).toHaveLength(1);
		}
	});

	it('reads scores rounded to two decimals that fall short of one by their rounding', async () => {
		const { fix, list } = routes();
		const review = routeAgent('Reviewed.');
		const docs = routeAgent('Documented.');
		const { decider } = scripted({
			// 0.9705, three of 0.0049 and 0.0148, rounded to two decimals.
			routes: { explain: 0, fix: 0.97, review: 0, docs: 0, none: 0.01 },
		});
		const router = createRouter({
			routes: [
				...list,
				{ name: 'review', description: 'Reviews a change.', agent: review.agent },
				{ name: 'docs', description: 'Writes documentation.', agent: docs.agent },
			],
			decider,
			logger: logger(),
		});

		const response = await router.run('Fix it.', { signal });

		expect(response.route).toMatchObject({ route: 'fix' });
		expect(fix.prompts).toEqual(['Fix it.']);
	});

	it('reads continuation scores over several earlier requests within their rounding, and no further', async () => {
		const fresh = (earlier: number) => ({
			routes: toFix.routes,
			continues: { earlier: Array<number>(earlier).fill(0), fresh: 1 },
		});
		const requests = ['One.', 'Two.', 'Three.', 'Four.', 'Five.'];
		const after = async (continues: { earlier: number[]; fresh: number }) => {
			const { fix, list } = routes();
			const { decider } = scripted(toFix, fresh(1), fresh(2), fresh(3), fresh(4), {
				routes: toFix.routes,
				continues,
			});
			const router = createRouter({ routes: list, decider, logger: logger() });
			for (const request of requests) await router.run(request, { signal });
			return { fix, run: router.run('Go on.', { signal }) };
		};

		// Four of 0.004, 0.964 and 0.02, rounded to two decimals: 0.98 over six probabilities.
		const rounded = await after({ earlier: [0, 0, 0, 0, 0.96], fresh: 0.02 });
		await rounded.run;
		expect(rounded.fix.prompts.at(-1)).toBe(continuing('Go on.', 'Five.', fixed));

		const short = await after({ earlier: [0, 0, 0, 0, 0.94], fresh: 0.02 });
		await expect(short.run).rejects.toBeInstanceOf(UnrecoverableError);
		expect(short.fix.prompts).toHaveLength(requests.length);
	});

	it('refuses a judgement without any of its routes', async () => {
		const { list } = routes();
		const router = createRouter({
			routes: list,
			decider: scripted({ routes: { deploy: 1 } }).decider,
			logger: logger(),
		});

		await expect(router.run('x', { signal })).rejects.toBeInstanceOf(UnrecoverableError);
	});

	it('runs no route once cancelled', async () => {
		const { fix, list } = routes();
		const controller = new AbortController();
		const decider: RouteDecider = {
			judge: () => {
				controller.abort();
				return Promise.resolve(toFix);
			},
		};
		const router = createRouter({ routes: list, decider, logger: logger() });

		await expect(router.run('x', { signal: controller.signal })).rejects.toMatchObject({
			name: 'AbortError',
		});
		expect(fix.prompts).toEqual([]);
	});

	it('rejects routes it could not tell apart', () => {
		const { agent } = routeAgent('');
		const route = (name: string, description = 'Does things.') => ({ name, description, agent });

		expect(() => createRouter({ routes: [] })).toThrow(InvalidAgentConfigError);
		expect(() => createRouter({ routes: [route('a'), route('a')] })).toThrow(/twice/);
		expect(() => createRouter({ routes: [route('none')] })).toThrow(InvalidAgentConfigError);
		expect(() => createRouter({ routes: [route(' ')] })).toThrow(InvalidAgentConfigError);
		expect(() => createRouter({ routes: [route('a', '')] })).toThrow(/description/);
	});

	it('times the whole run, the decision included', async () => {
		const slow: Agent = {
			run: (): Promise<AgentResponse> => Promise.resolve({ response: 'ok', duration: 0 }),
		};
		const decider: RouteDecider = {
			judge: () =>
				new Promise(resolve => {
					setTimeout(() => {
						resolve({ routes: { slow: 1, none: 0 } });
					}, 20);
				}),
		};
		const router = createRouter({
			routes: [{ name: 'slow', description: 'Slow.', agent: slow }],
			decider,
			logger: logger(),
		});

		const { duration } = await router.run('x', { signal });

		expect(duration).toBeGreaterThan(0.01);
	});
});

/** How likely each complexity is, the ones left out not at all. */
const likely = (
	given: Partial<Record<TaskComplexity, number>>,
): Record<TaskComplexity, number> => ({
	trivial: 0,
	simple: 0,
	complex: 0,
	very_complex: 0,
	...given,
});

describe('the complexity of a routed request', () => {
	const continuesFirst = { earlier: [1], fresh: 0 };

	it.each([
		['the likeliest', { trivial: 0.9, simple: 0.1 }, 'trivial'],
		['the hardest of a close call', { simple: 0.5, complex: 0.43, very_complex: 0.07 }, 'complex'],
		['the likeliest past the margin', { simple: 0.54, complex: 0.46 }, 'simple'],
	] as const)('is %s, and reaches the route', async (_, given, effective) => {
		const { fix, list } = routes();
		const estimate = likely(given);
		const { decider } = scripted({ ...toFix, complexity: estimate });
		const router = createRouter({ routes: list, decider, logger: logger() });

		const response = await router.run('Fix the parser.', { signal });

		expect(fix.options[0]?.complexity).toBe(effective);
		expect(response.route).toMatchObject({ route: 'fix', complexity: { estimate, effective } });
	});

	it('is at least that of the request it continues, through a chain and a fresh router', async () => {
		const { fix, list } = routes();
		const trivial = likely({ trivial: 1 });
		const { decider } = scripted(
			{ ...toFix, complexity: trivial },
			{ ...toFix, continues: continuesFirst, complexity: likely({ very_complex: 1 }) },
			{ ...toFix, continues: { earlier: [0, 1], fresh: 0 }, complexity: trivial },
			// A decider that says nothing leaves the one it continues.
			{ ...toFix, continues: { earlier: [0, 0, 1], fresh: 0 } },
			{ ...toFix, continues: { earlier: [0, 0, 0, 0], fresh: 1 }, complexity: trivial },
		);
		const first = createRouter({ routes: list, decider, logger: logger() });
		await first.run('Hello.', { signal });
		await first.run('Migrate the store.', { signal });

		const restore = JSON.parse(JSON.stringify(first.snapshot())) as RoutingSnapshot;
		const second = createRouter({ routes: list, decider, logger: logger(), restore });
		await second.run('Yes, go on.', { signal });
		const silent = await second.run('And then?', { signal });
		await second.run('Thanks.', { signal });

		expect(fix.options.map(({ complexity }) => complexity)).toEqual([
			'trivial',
			'very_complex',
			'very_complex',
			'very_complex',
			'trivial',
		]);
		expect(silent.route).toMatchObject({ complexity: { effective: 'very_complex' } });
		expect(silent.route).not.toHaveProperty('complexity.estimate');
	});

	it("is the caller's when the run's options give one, beside the estimate", async () => {
		const { fix, list } = routes();
		const estimate = likely({ very_complex: 1 });
		const { decider } = scripted({ ...toFix, complexity: estimate });
		const router = createRouter({ routes: list, decider, logger: logger() });

		const response = await router.run('Fix it.', { signal, complexity: 'simple' });

		expect(fix.options[0]?.complexity).toBe('simple');
		expect(response.route).toMatchObject({ complexity: { estimate, effective: 'simple' } });
	});

	it('is that of the judgement made once the user said which job', async () => {
		const { fix, list } = routes();
		const { decider } = scripted(
			toFix,
			{ ...toFix, continues: { earlier: [0], fresh: 1 } },
			{
				...toFix,
				continues: { earlier: [0.5, 0.5], fresh: 0 },
				complexity: likely({ trivial: 1 }),
			},
			{ ...toFix, continues: continuesFirst, complexity: likely({ complex: 1 }) },
		);
		const router = createRouter({ routes: list, decider, logger: logger() });
		await router.run('Fix the parser.', { signal });
		await router.run('Fix the lexer.', { signal });

		await router.run('Go on.', {
			signal,
			ask: questions => questions.map(({ options }) => options[0]?.label ?? ''),
		});

		expect(fix.options.at(-1)?.complexity).toBe('complex');
	});

	it('is absent from a run nothing said it for', async () => {
		const { fix, list } = routes();
		const { decider } = scripted(toFix);
		const router = createRouter({ routes: list, decider, logger: logger() });

		const response = await router.run('Fix it.', { signal });

		expect(fix.options[0]?.complexity).toBeUndefined();
		expect(response.route).not.toHaveProperty('complexity');
		expect((router.snapshot().exchanges[0] ?? {}) as object).not.toHaveProperty('complexity');
	});

	it.each([
		['leaves a complexity out', { trivial: 1 }],
		['does not total one', likely({ trivial: 0.5 })],
		['names another', { ...likely({ trivial: 1 }), hard: 0 }],
	])('refuses an estimate that %s', async (_, complexity) => {
		const { fix, list } = routes();
		const { decider } = scripted({ ...toFix, complexity } as RouteJudgement);
		const router = createRouter({ routes: list, decider, logger: logger() });

		await expect(router.run('Fix it.', { signal })).rejects.toBeInstanceOf(UnrecoverableError);
		expect(fix.prompts).toEqual([]);
	});

	it("refuses to have the consumer's own decider estimate it", () => {
		const { list } = routes();
		const { decider } = scripted();

		expect(() => createRouter({ routes: list, decider, estimateComplexity: true })).toThrow(
			InvalidAgentConfigError,
		);
	});
});

describe('JevRouteDecider', () => {
	const jevAnswer = (answers: Record<string, unknown>) =>
		new Response(
			JSON.stringify({
				model: 'jev-1.14.0',
				answers,
				usage: { input_tokens: 10, output_tokens: 1 },
			}),
			{ status: 200, headers: { 'content-type': 'application/json' } },
		);
	const choiceAnswer = (probabilities: Record<string, number>) => ({
		type: 'choice',
		choice: Object.entries(probabilities).sort(([, a], [, b]) => b - a)[0]?.[0],
		confidence: 0.9,
		probabilities,
	});
	const question: RouteQuestion = {
		request: 'Go on with that.',
		earlier: [
			{ request: 'Refactor the parser.', answer: 'Planned.' },
			{ request: 'Translate the README.', answer: 'Half done.', route: 'fix' },
		],
		routes: [
			{ name: 'explain', description: 'Explains code.' },
			{ name: 'fix', description: 'Changes code.' },
		],
	};

	it('asks Jev which route and which earlier request in one call, and reads their probabilities', async () => {
		const bodies: unknown[] = [];
		const decider = new JevRouteDecider({
			apiKey: 'test',
			compression: false,
			fetch: async (_url, init) => {
				bodies.push(await new Response(init?.body).json());
				return jevAnswer({
					route: choiceAnswer({ explain: 0.1, fix: 0.8, none: 0.1 }),
					continues: choiceAnswer({ earlier1: 0.5, earlier2: 0.3, new: 0.2 }),
				});
			},
		});

		const judgement = await decider.judge(question, signal);

		expect(judgement).toEqual({
			routes: { explain: 0.1, fix: 0.8, none: 0.1 },
			continues: { earlier: [0.5, 0.3], fresh: 0.2 },
		});
		expect(bodies[0]).toMatchObject({
			model: 'jev-1.14.0',
			state: {
				request: 'Go on with that.',
				earlier: [
					{ label: 'earlier1', request: 'Refactor the parser.', answer: 'Planned.' },
					{ label: 'earlier2', request: 'Translate the README.', answer: 'Half done.' },
				],
			},
			questions: {
				route: {
					type: 'choice',
					criteria: {
						explain: 'Explains code.',
						fix: 'Changes code.',
						none: 'None of the routes can do what the request asks.',
					},
				},
				continues: { type: 'choice' },
			},
		});
	});

	it('asks only which route without earlier exchanges', async () => {
		const bodies: { questions: Record<string, unknown> }[] = [];
		const decider = new JevRouteDecider({
			apiKey: 'test',
			compression: false,
			fetch: async (_url, init) => {
				bodies.push(
					(await new Response(init?.body).json()) as { questions: Record<string, unknown> },
				);
				return jevAnswer({ route: choiceAnswer({ explain: 0.7, fix: 0.2, none: 0.1 }) });
			},
		});

		const judgement = await decider.judge({ ...question, earlier: [] }, signal);

		expect(judgement).toEqual({ routes: { explain: 0.7, fix: 0.2, none: 0.1 } });
		expect(Object.keys(bodies[0]?.questions ?? {})).toEqual(['route']);
	});

	it('asks how hard the request is in the same call, when told to', async () => {
		const bodies: { questions: Record<string, unknown> }[] = [];
		const complexity = { trivial: 0.05, simple: 0.15, complex: 0.7, very_complex: 0.1 };
		const decider = new JevRouteDecider({
			estimateComplexity: true,
			apiKey: 'test',
			compression: false,
			fetch: async (_url, init) => {
				bodies.push(
					(await new Response(init?.body).json()) as { questions: Record<string, unknown> },
				);
				return jevAnswer({
					route: choiceAnswer({ explain: 0.1, fix: 0.8, none: 0.1 }),
					continues: choiceAnswer({ earlier1: 0.5, earlier2: 0.3, new: 0.2 }),
					complexity: choiceAnswer(complexity),
				});
			},
		});

		const judgement = await decider.judge(question, signal);

		expect(judgement).toEqual({
			routes: { explain: 0.1, fix: 0.8, none: 0.1 },
			continues: { earlier: [0.5, 0.3], fresh: 0.2 },
			complexity,
		});
		expect(bodies).toHaveLength(1);
		expect(Object.keys(bodies[0]?.questions ?? {})).toEqual(['route', 'continues', 'complexity']);
	});

	it('classifies what Jev fails with', async () => {
		const decider = new JevRouteDecider({
			apiKey: 'test',
			compression: false,
			retry: { maxRetries: 0 },
			fetch: () => Promise.resolve(new Response('{"detail":"down"}', { status: 500 })),
		});

		await expect(decider.judge(question, signal)).rejects.toBeInstanceOf(RecoverableError);
	});

	it('refuses an answer without probabilities', async () => {
		const decider = new JevRouteDecider({
			apiKey: 'test',
			compression: false,
			fetch: () => Promise.resolve(jevAnswer({ route: { type: 'choice', choice: 'fix' } })),
		});

		await expect(decider.judge({ ...question, earlier: [] }, signal)).rejects.toBeInstanceOf(
			UnrecoverableError,
		);
	});

	describe('as the default decider', () => {
		afterEach(() => {
			vi.unstubAllGlobals();
			vi.unstubAllEnvs();
		});

		it.each([
			['createRouter', undefined],
			['createRouter', true],
			['createRouter', false],
			['createDefaultRouter', undefined],
			['createDefaultRouter', true],
			['createDefaultRouter', false],
		])('estimates the complexity from %s with estimateComplexity %s', async (factory, estimate) => {
			const asked: string[][] = [];
			vi.stubEnv('TYPESAFE_API_KEY', 'test');
			vi.stubGlobal('fetch', async (_url: unknown, init: RequestInit) => {
				const sent = Buffer.from(await new Response(init.body).arrayBuffer());
				// The SDK compresses a body of 1 KiB or more.
				const compressed = new Headers(init.headers).get('content-encoding') === 'zstd';
				const text = compressed ? zstdDecompressSync(sent) : sent;
				const { questions } = JSON.parse(text.toString('utf8')) as {
					questions: { route: { criteria: Record<string, string> } };
				};
				asked.push(Object.keys(questions));
				const others = Object.keys(questions.route.criteria).filter(name => name !== 'fix');
				return jevAnswer({
					route: choiceAnswer({ fix: 1, ...Object.fromEntries(others.map(name => [name, 0])) }),
					complexity: choiceAnswer({ trivial: 0, simple: 0, complex: 1, very_complex: 0 }),
				});
			});
			const { fix, list } = routes();
			const options = {
				routes: list,
				logger: logger(),
				...(estimate === undefined ? {} : { estimateComplexity: estimate }),
			};
			const router =
				factory === 'createRouter'
					? createRouter(options)
					: await createDefaultRouter({
							...options,
							access: 'agent-sdk',
							coding: false,
						});

			await router.run('Fix the parser.', { signal });

			const estimated = estimate ?? true;
			expect(asked).toEqual([estimated ? ['route', 'complexity'] : ['route']]);
			expect(fix.options[0]?.complexity).toBe(estimated ? 'complex' : undefined);
		});
	});
});
