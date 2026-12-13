import { choice, TypeSafeClient, type TypeSafeClientConfig } from '@typesafe-ai/sdk';
import {
	noRoute,
	type RouteDecider,
	type RouteJudgement,
	type RouteQuestion,
} from '#src/routing/domain/router';
import { UnrecoverableError } from '#src/shared/domain/errors';
import { classifyProviderFailure, describeFailure } from '#src/shared/domain/providerFailure';

/** Pinned, as the context triage's is, so a new Jev release does not change routes unannounced. */
const jevModel = 'jev-1.14.0';

// Jev bounds the state at 32k tokens without its slower long context: each part is cut well within it.
const requestCharacters = 8_000;
const exchangeCharacters = 2_000;

const routeInstructions =
	'Which route should handle this request? Choose none when no route can do what the request asks.';
const noRouteDescription = 'None of the routes can do what the request asks.';
const continueInstructions =
	'Does this request continue one of the earlier requests, and which? Choose new when it starts something of its own.';
const freshLabel = 'new';
const freshDescription = 'A request of its own, which continues none of the earlier ones.';

/**
 * Jev's judgement of a request against the routes, in one request: a `choice` among the routes
 * and `none`, and, with earlier exchanges, a `choice` of the one the request continues, or `new`.
 * The client is created on the first judgement, so a missing `TYPESAFE_API_KEY` fails that run,
 * never the router's construction. Jev's usage is not in the run's `Tokens`, as the context
 * triage's is not.
 */
export class JevRouteDecider implements RouteDecider {
	private client: TypeSafeClient | undefined;
	private readonly config: Pick<TypeSafeClientConfig, 'apiKey' | 'fetch' | 'retry' | 'compression'>;

	/** @param config for the tests: the SDK's `apiKey`, `fetch`, `retry` and `compression`. */
	constructor(
		config: Pick<TypeSafeClientConfig, 'apiKey' | 'fetch' | 'retry' | 'compression'> = {},
	) {
		this.config = config;
	}

	async judge(
		{ request, earlier, routes }: RouteQuestion,
		signal: AbortSignal,
	): Promise<RouteJudgement> {
		const client = this.connect();
		const routeCriteria: Record<string, string> = Object.fromEntries(
			routes.map(({ name, description }) => [name, description]),
		);
		routeCriteria[noRoute] = noRouteDescription;
		const earlierLabels = earlier.map((_, index) => `earlier${String(index + 1)}`);
		const continueCriteria: Record<string, string> = Object.fromEntries(
			earlier.map(({ request: asked, answer }, index) => [
				`earlier${String(index + 1)}`,
				shorten(`${asked}\nAnswered: ${answer}`, exchangeCharacters),
			]),
		);
		continueCriteria[freshLabel] = freshDescription;

		const state = {
			request: shorten(request, requestCharacters),
			...(earlier.length > 0
				? {
						earlier: earlier.map(({ request: asked, answer }, index) => ({
							label: `earlier${String(index + 1)}`,
							request: shorten(asked, exchangeCharacters),
							answer: shorten(answer, exchangeCharacters),
						})),
					}
				: {}),
		};
		const routeQuestion = choice(routeInstructions, routeCriteria);
		let answers;
		try {
			({ answers } = await client.systemOne(
				{
					model: jevModel,
					state,
					questions:
						earlier.length > 0
							? { route: routeQuestion, continues: choice(continueInstructions, continueCriteria) }
							: { route: routeQuestion },
				},
				{ signal },
			));
		} catch (error) {
			// The SDK's abort error is not named 'AbortError', so it would pass for a provider failure.
			signal.throwIfAborted();
			throw classifyProviderFailure(error, 'Jev could not judge the route');
		}

		const routeProbabilities = probabilitiesOf(answers.route, [
			...routes.map(r => r.name),
			noRoute,
		]);
		if (!('continues' in answers)) return { routes: routeProbabilities };
		const continues = probabilitiesOf(answers.continues, [...earlierLabels, freshLabel]);
		return {
			routes: routeProbabilities,
			continues: {
				earlier: earlierLabels.map(label => continues[label] ?? 0),
				fresh: continues[freshLabel] ?? 0,
			},
		};
	}

	private connect(): TypeSafeClient {
		try {
			// Its logger writes to the console, which belongs to the consumer.
			this.client ??= new TypeSafeClient({ ...this.config, logLevel: 'off' });
		} catch (error) {
			throw new UnrecoverableError('Jev is not configured', { cause: describeFailure(error) });
		}
		return this.client;
	}
}

/** Each label's probability from a `choice` answer, zero for a label it left out. */
function probabilitiesOf(answer: unknown, labels: string[]): Record<string, number> {
	const reported =
		typeof answer === 'object' && answer !== null && 'probabilities' in answer
			? answer.probabilities
			: undefined;
	const read = (label: string): number => {
		if (typeof reported !== 'object' || reported === null) return 0;
		const value: unknown = (reported as Record<string, unknown>)[label];
		return typeof value === 'number' && Number.isFinite(value) ? value : 0;
	};
	if (labels.every(label => read(label) === 0)) {
		throw new UnrecoverableError('Jev answered the route without probabilities', {
			cause: 'Each choice answer carries a probability for each of its labels.',
		});
	}
	return Object.fromEntries(labels.map(label => [label, read(label)]));
}

function shorten(text: string, max: number): string {
	return text.length <= max ? text : `${text.slice(0, max)}…`;
}
