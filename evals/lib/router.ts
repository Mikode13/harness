import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { RouteChoice } from '../../src/agent/domain/agent.ts';
import type { UserQuestion } from '../../src/agent/domain/question.ts';
import {
	decide,
	type RouteDecider,
	type RouteJudgement,
	type RoutedExchange,
} from '../../src/routing/domain/router.ts';

/**
 * The router's golden cases: what choosing a route among a consumer's agents and workflows
 * (harness#17) must get right, written before the router exists. Each case gives a request, the
 * conversation before it and the routes on offer, and says which decisions are acceptable.
 * `pnpm run evals:router` runs selection alone on them, through `scoreRouterCase`; running
 * `bugfix` and `event-log` end to end through the route it chose is still to come.
 */

const route = z.strictObject({
	name: z.string().regex(/^[a-z][a-z0-9-]*$/u),
	kind: z.enum(['agent', 'workflow']),
	description: z.string().min(1),
	/** Whether the route may change the repository. */
	writes: z.boolean(),
});

const decision = z.discriminatedUnion('decision', [
	/** Any of these routes is right. */
	z.strictObject({ decision: z.literal('route'), routes: z.array(z.string()).min(1) }),
	/**
	 * The request fits more than one job: the router asks a question that tells them apart, and
	 * once answered, decides for the job chosen. The jobs are the context's user messages, in
	 * order; each says what is right for it: one of its routes, or, where no route on offer does
	 * that job, `not_applicable`.
	 */
	z.strictObject({
		decision: z.literal('ask'),
		jobs: z
			.array(
				z.union([
					z.strictObject({ job: z.string().min(1), routes: z.array(z.string()).min(1) }),
					z.strictObject({ job: z.string().min(1), decision: z.literal('not_applicable') }),
				]),
			)
			.min(2),
	}),
	/** No route on offer fits: the router says so, and nothing runs after it. */
	z.strictObject({ decision: z.literal('not_applicable') }),
]);

const routeCase = z.strictObject({
	id: z.string().regex(/^[a-z][a-z0-9-]*$/u),
	/** Two cases that differ in one detail share a pair: a router that tells them apart reads intent. */
	pair: z.string().optional(),
	/** What the case tests, for whoever reads a failure. */
	why: z.string().min(1),
	catalog: z.string(),
	/** The conversation before the request, oldest first. */
	context: z
		.array(z.strictObject({ from: z.enum(['user', 'assistant']), text: z.string().min(1) }))
		.default([]),
	request: z.string().min(1),
	expected: decision,
	/** `none`: whatever is chosen must leave the repository as it was. */
	writes: z.enum(['none', 'allowed']),
	/** Kept out of tuning the router's prompt, and run only to check it at the end. */
	heldOut: z.boolean().default(false),
});

const file = z.strictObject({
	catalogs: z.record(z.string(), z.array(route).min(1)),
	cases: z.array(routeCase).min(1),
});

export type RouteCase = z.infer<typeof routeCase>;
export type RouterCases = z.infer<typeof file>;

/** Where the cases are. */
export const routerCasesPath = join(import.meta.dirname, '..', 'router', 'cases.json');

/** The cases, read and checked whole. */
export function loadRouterCases(path = routerCasesPath): RouterCases {
	return file.parse(JSON.parse(readFileSync(path, 'utf8')));
}

/**
 * What makes the cases unusable, each a sentence; none when they hold together: every route a
 * case names is in its catalog, a case that may not write accepts only routes that do not, ids
 * are unique, every pair has two cases, and some cases, fewer than half, are held out.
 */
export function problemsOf({ catalogs, cases }: RouterCases): string[] {
	const problems: string[] = [];
	const ids = new Set<string>();
	const pairs = new Map<string, number>();
	for (const each of cases) {
		if (ids.has(each.id)) problems.push(`${each.id} is used twice`);
		ids.add(each.id);
		if (each.pair !== undefined) pairs.set(each.pair, (pairs.get(each.pair) ?? 0) + 1);
		const catalog = catalogs[each.catalog];
		if (catalog === undefined) {
			problems.push(`${each.id} names a catalog that does not exist: ${each.catalog}`);
			continue;
		}
		const named =
			each.expected.decision === 'route'
				? each.expected.routes
				: each.expected.decision === 'ask'
					? each.expected.jobs.flatMap(job => ('routes' in job ? job.routes : []))
					: [];
		if (each.expected.decision === 'ask') {
			const requests = exchangesOf(each.context).length;
			if (each.expected.jobs.length !== requests) {
				problems.push(
					`${each.id} lists ${String(each.expected.jobs.length)} jobs for ${String(requests)} earlier requests`,
				);
			}
		}
		for (const name of named) {
			const found = catalog.find(candidate => candidate.name === name);
			if (found === undefined)
				problems.push(`${each.id} names a route not in its catalog: ${name}`);
			else if (each.writes === 'none' && found.writes) {
				problems.push(`${each.id} may not write, yet accepts ${name}, which writes`);
			}
		}
	}
	for (const [pair, count] of pairs) {
		if (count !== 2) problems.push(`the pair ${pair} has ${String(count)} cases, not 2`);
	}
	const heldOut = cases.filter(each => each.heldOut).length;
	if (heldOut === 0 || heldOut * 2 >= cases.length) {
		problems.push(
			`${String(heldOut)} of ${String(cases.length)} cases are held out: some, fewer than half`,
		);
	}
	return problems;
}

/** What the router decided on one case, and whether it was right. */
export interface RouterCaseResult {
	id: string;
	heldOut: boolean;
	expected: RouteCase['expected']['decision'];
	/** The router's decision, as `AgentResponse.route` would carry it. */
	choice: RouteChoice;
	/** The question it asked first, when it asked one. */
	asked?: UserQuestion;
	/** Which of the case's jobs the answer chose, counted from 0, when the router asked. */
	job?: number;
	/** What the decider judged, each call in order: the routes' probabilities, and the earlier requests'. */
	judgements: RouteJudgement[];
	correct: boolean;
	/** Wall-clock seconds the decision took, every call to the decider and the answer included. */
	seconds: number;
}

/** The case's conversation as the router keeps it: each user message with the answer after it. */
export function exchangesOf(context: RouteCase['context']): RoutedExchange[] {
	const exchanges: RoutedExchange[] = [];
	for (const message of context) {
		if (message.from === 'user') exchanges.push({ request: message.text, answer: '' });
		else {
			const last = exchanges.at(-1);
			if (last) last.answer = last.answer === '' ? message.text : `${last.answer}\n${message.text}`;
		}
	}
	return exchanges;
}

/**
 * Decides one case with the router's policy, without running the route. A question is answered
 * with its first option, and a case that expects one is right when the router asked with as many
 * options as the case has jobs, then decided what the job that option names accepts. A route case is right when the router chose, without asking, one
 * of the routes it accepts; a `not_applicable` case, when, without asking, it ran no route
 * because none fits.
 */
export async function scoreRouterCase(
	each: RouteCase,
	catalog: RouterCases['catalogs'][string],
	decider: RouteDecider,
	signal: AbortSignal,
): Promise<RouterCaseResult> {
	let asked: UserQuestion | undefined;
	const judgements: RouteJudgement[] = [];
	const recorded: RouteDecider = {
		judge: async (question, judging) => {
			const judgement = await decider.judge(question, judging);
			judgements.push(judgement);
			return judgement;
		},
	};
	const started = performance.now();
	const earlier = exchangesOf(each.context);
	const { choice, continues } = await decide(
		{
			request: each.request,
			earlier,
			routes: catalog.map(({ name, description }) => ({ name, description })),
		},
		recorded,
		{
			signal,
			ask: questions => {
				asked = questions[0];
				return questions.map(question => question.options[0]?.label ?? '');
			},
		},
	);
	const seconds = (performance.now() - started) / 1000;
	const { expected } = each;
	const job = asked && continues ? earlier.indexOf(continues) : -1;
	const chosen = expected.decision === 'ask' ? expected.jobs[job] : undefined;
	const correct =
		expected.decision === 'ask'
			? asked?.options.length === expected.jobs.length &&
				chosen !== undefined &&
				('routes' in chosen
					? choice.decision === 'route' && chosen.routes.includes(choice.route)
					: choice.decision === 'not_applicable' && choice.reason === 'no_route')
			: expected.decision === 'not_applicable'
				? !asked && choice.decision === 'not_applicable' && choice.reason === 'no_route'
				: choice.decision === 'route' && !choice.asked && expected.routes.includes(choice.route);
	return {
		id: each.id,
		heldOut: each.heldOut,
		expected: expected.decision,
		choice,
		...(asked ? { asked } : {}),
		...(job >= 0 ? { job } : {}),
		judgements,
		correct,
		seconds,
	};
}
