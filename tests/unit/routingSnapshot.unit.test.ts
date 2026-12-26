import { describe, expect, it, vi } from 'vitest';
import type { Agent, RunOptions } from '../../src/agent/domain/agent.ts';
import { RunInProgressError } from '../../src/agent/domain/oneRunAtATime.ts';
import { createRouter } from '../../src/factory/infrastructure/routerFactory.ts';
import {
	InvalidSnapshotError,
	type Route,
	type RouteDecider,
	type RouteJudgement,
	type RouteQuestion,
	type RoutingAgent,
	type RoutingSnapshot,
	UnrecoverableError,
	UnsupportedSnapshotVersionError,
} from '../../src/index.ts';

const signal = new AbortController().signal;
const logger = { warn: vi.fn() };

/** What a run left behind: every prompt a route ran, by route, and every question the decider got. */
interface Seen {
	ran: [route: string, prompt: string][];
	asked: RouteQuestion[];
}

/**
 * The routes and the decider, deterministic: `explain: …` goes to `explain`, everything else to
 * `fix`, and `… (n)` continues the earlier request at the index `n`, a negative one from the end.
 */
function setup(seen: Seen, names = ['explain', 'fix']): { routes: Route[]; decider: RouteDecider } {
	const agent = (name: string): Agent => ({
		run: (prompt, options) => {
			seen.ran.push([name, prompt]);
			if (prompt.startsWith('Break')) {
				return Promise.reject(new UnrecoverableError('The provider refused', { cause: 'No key.' }));
			}
			if (prompt.startsWith('Wait')) {
				return new Promise((_, reject) => {
					options.signal.addEventListener('abort', () => {
						reject(options.signal.reason as Error);
					});
				});
			}
			return Promise.resolve({ response: `${name} answered: ${prompt}`, duration: 0 });
		},
	});
	const decider: RouteDecider = {
		judge: question => {
			seen.asked.push(structuredClone(question));
			const wanted = question.request.startsWith('explain') ? 'explain' : 'fix';
			const listed = question.routes.map(({ name }) => name);
			const chosen = listed.includes(wanted) ? wanted : listed[0];
			const judgement: RouteJudgement = {
				routes: Object.fromEntries(
					[...listed, 'none'].map(name => [name, name === chosen ? 1 : 0]),
				),
			};
			const { length } = question.earlier;
			if (length === 0) return Promise.resolve(judgement);
			const index = /\((-?\d+)\)$/.exec(question.request)?.[1];
			const continued = index === undefined ? undefined : (Number(index) + length) % length;
			return Promise.resolve({
				...judgement,
				continues: {
					earlier: question.earlier.map((_, at) => (at === continued ? 1 : 0)),
					fresh: continued === undefined ? 1 : 0,
				},
			});
		},
	};
	return {
		routes: names.map(name => ({ name, description: `${name}s things`, agent: agent(name) })),
		decider,
	};
}

const nothing = (): Seen => ({ ran: [], asked: [] });

/** The snapshot as a consumer's storage gives it back. */
const stored = (router: RoutingAgent) =>
	JSON.parse(JSON.stringify(router.snapshot())) as RoutingSnapshot;

/** A new router for each request, as a process per turn would build it. */
async function inFreshRouters(requests: string[], seen: Seen): Promise<RoutingSnapshot> {
	let restore: RoutingSnapshot | undefined;
	for (const request of requests) {
		const router = createRouter({ ...setup(seen), logger, ...(restore ? { restore } : {}) });
		await router.run(request, { signal }).catch(() => undefined);
		restore = stored(router);
	}
	if (!restore) throw new Error('no request');
	return restore;
}

async function oneRouter(requests: string[], seen: Seen): Promise<RoutingAgent> {
	const router = createRouter({ ...setup(seen), logger });
	for (const request of requests) await router.run(request, { signal }).catch(() => undefined);
	return router;
}

const valid: RoutingSnapshot = {
	format: 'mikode-harness/routing',
	version: 1,
	session: { id: 'calm-owl-1234' },
	exchanges: [{ request: 'Fix the parser.', answer: 'Fixed.', route: 'fix' }],
};

describe('a routing snapshot', () => {
	it('lets a fresh router per request decide and prompt as one long-lived router does', async () => {
		const requests = [
			'Analyse the interview.',
			'explain: what should I practise first? (-1)',
			'Break the build.',
			'Go on with it. (-1)',
			// Enough of one job for its first request to leave the eight exchanges that are kept.
			...Array.from({ length: 8 }, (_, turn) => `Step ${String(turn)}. (-1)`),
			'explain: and now? (-1)',
			'explain: something else.',
		];
		const kept = nothing();
		const fresh = nothing();

		const router = await oneRouter(requests, kept);
		const last = await inFreshRouters(requests, fresh);

		expect(fresh).toEqual(kept);
		expect(last.exchanges).toEqual(stored(router).exchanges);
		// The root left the latest eight, and the last continuation still names it.
		const { earlier } = fresh.asked[12] ?? { earlier: [] };
		expect(earlier).toHaveLength(8);
		expect(earlier.some(({ request }) => request === 'Break the build.')).toBe(false);
		const [route, prompt] = fresh.ran[12] ?? [];
		expect(route).toBe('explain');
		expect(prompt).toContain('This continues an earlier request: Break the build.');
	});

	it('holds the requests as judged, their answers, routes and jobs, and shares nothing', async () => {
		const router = await oneRouter(['Fix it.', 'explain: why? (-1)'], nothing());

		const snapshot = router.snapshot();

		expect(snapshot).toEqual({
			format: 'mikode-harness/routing',
			version: 1,
			session: { id: expect.any(String) as string },
			exchanges: [
				{ request: 'Fix it.', answer: 'fix answered: Fix it.', route: 'fix' },
				{
					request: 'explain: why? (-1)\n\nThis continues an earlier request: Fix it.',
					answer: expect.stringContaining('explain answered: explain: why? (-1)') as string,
					route: 'explain',
					job: 'Fix it.',
				},
			],
		});
		snapshot.exchanges.length = 0;
		snapshot.session.id = 'changed';
		expect(router.snapshot().exchanges).toHaveLength(2);
		expect(router.snapshot().session.id).not.toBe('changed');
	});

	it('goes on in the session of the router it was taken from', async () => {
		const first = createRouter({ ...setup(nothing()), logger });
		const { session } = await first.run('Fix it.', { signal });

		const second = createRouter({ ...setup(nothing()), logger, restore: stored(first) });

		expect((await second.run('Fix it more.', { signal })).session).toEqual(session);
	});

	it('restores without running or judging anything, on the new router’s routes alone', async () => {
		const first = await oneRouter(['Fix the parser.'], nothing());
		const seen = nothing();

		const router = createRouter({
			...setup(seen, ['explain']),
			logger,
			restore: stored(first),
		});
		expect(seen).toEqual(nothing());

		// `fix` ran the earlier request and is not available any more.
		const { route } = await router.run('Go on. (-1)', { signal });

		expect(route).toMatchObject({ route: 'explain' });
		expect(seen.asked[0]?.routes.map(({ name }) => name)).toEqual(['explain']);
		expect(seen.ran).toEqual([['explain', expect.stringContaining('Fix the parser.')]]);
	});

	it('starts an empty conversation without one, even in the session of an earlier router', async () => {
		const session = { id: 'the-user-session' };
		const first = createRouter({ ...setup(nothing()), logger });
		await first.run('Fix it.', { signal, session });
		const seen = nothing();

		const router = createRouter({ ...setup(seen), logger });
		await router.run('Go on.', { signal, session });

		expect(seen.asked[0]?.earlier).toEqual([]);
	});

	it('keeps what completed before a cancelled run, and what stopped a failed one', async () => {
		const router = createRouter({ ...setup(nothing()), logger });
		await router.run('Fix it.', { signal });
		const completed = stored(router);

		const controller = new AbortController();
		const waiting = router.run('Wait for me.', { signal: controller.signal });
		await new Promise(resolve => setImmediate(resolve));
		expect(() => router.snapshot()).toThrow(RunInProgressError);
		controller.abort();
		await expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
		expect(stored(router)).toEqual(completed);

		await expect(router.run('Break it.', { signal })).rejects.toThrow('The provider refused');
		expect(stored(router).exchanges).toEqual([
			...completed.exchanges,
			{
				request: 'Break it.',
				answer: 'The run stopped before it finished: The provider refused. No key.',
				route: 'fix',
			},
		]);
	});

	it.each<[string, unknown, string]>([
		['nothing a database found', null, 'not an object'],
		['another snapshot', { ...valid, format: 'mikode-harness/session' }, 'Its format is'],
		['no version', { ...valid, version: undefined }, 'Its version is missing'],
		['a key of its own', { ...valid, routes: [] }, 'routes'],
		['a session without an id', { ...valid, session: { id: ' ' } }, 'session.id'],
		['exchanges that are not a list', { ...valid, exchanges: {} }, 'exchanges'],
		[
			'an exchange without its route',
			{ ...valid, exchanges: [{ request: 'Fix it.', answer: 'Fixed.' }] },
			'exchanges.0.route',
		],
		[
			'an answer that is not text',
			{ ...valid, exchanges: [{ request: 'Fix it.', answer: 1, route: 'fix' }] },
			'exchanges.0.answer',
		],
	])('refuses %s before any request is judged', (_, restore, cause) => {
		const seen = nothing();
		const build = () =>
			createRouter({ ...setup(seen), logger, restore: restore as RoutingSnapshot });

		expect(build).toThrow(InvalidSnapshotError);
		expect(build).toThrow(
			expect.objectContaining({
				message: 'The routing snapshot cannot be restored',
				cause: expect.stringContaining(cause) as string,
			}) as Error,
		);
		expect(seen).toEqual(nothing());
	});

	it('refuses a version of a later release, with the version', () => {
		const restore = { ...valid, version: 2 } as unknown as RoutingSnapshot;

		const build = () => createRouter({ ...setup(nothing()), logger, restore });

		expect(build).toThrow(UnsupportedSnapshotVersionError);
		expect(build).toThrow(expect.objectContaining({ version: 2 }) as Error);
	});

	it('serves a consumer that keeps its conversations in memory, a router per request', async () => {
		// As the README's example does with the default router, on the public API alone.
		const conversations = new Map<string, string>();
		const seen = nothing();
		const answer = async (conversation: string, request: string, options: RunOptions) => {
			const saved = conversations.get(conversation);
			const router = createRouter({
				...setup(seen),
				logger,
				...(saved ? { restore: JSON.parse(saved) as RoutingSnapshot } : {}),
			});
			try {
				return await router.run(request, options);
			} finally {
				conversations.set(conversation, JSON.stringify(router.snapshot()));
			}
		};

		await answer('interview', 'Analyse the interview.', { signal });
		await answer('other', 'Fix the parser.', { signal });
		await answer('interview', 'explain: what first? (-1)', { signal });

		expect(seen.asked[1]?.earlier).toEqual([]);
		expect(seen.ran[2]?.[1]).toContain('fix answered: Analyse the interview.');
	});
});
