import type { Tokens } from '../../src/index.ts';

/**
 * List prices in USD per million tokens, standard tier, as the providers published them on
 * 2026-11-26, but GPT-5.6 Sol's, as from 2026-12-01:
 *
 * - Anthropic: https://platform.claude.com/docs/en/about-claude/pricing. A five-minute cache write
 *   is the `write` price; a cache hit is `cachedInput`. Haiku 5.5 costs more past 100,000 tokens
 *   of prompt, counting cache reads and writes.
 * - OpenAI: https://developers.openai.com/api/docs/pricing. `write` is the 30-minute cache write,
 *   1.25 times the input. GPT-5.6 Sol's promotional $4 in and $20 out ends on 2026-11-30. From
 *   2026-12-01 it is back at its price before the promotion, $5 in, $0.50 cached and $30 out, as
 *   OpenAI's email to customers says (https://runtimewire.com/article/gpt-5-6-sol-promo-pricing-november-30-customer-email):
 *   the pricing page no longer lists GPT-5.6's prices.
 *
 * A comparison is only fair at the same prices, so each result keeps its tokens by model, and
 * `compare.ts` prices both sides with this table as it is when it compares. Which calls go under
 * `model@long` is decided when a run is recorded, by the `long.above` of the table then: a
 * threshold added or moved needs the baseline measured again.
 */
export interface Price {
	input: number;
	cachedInput: number;
	write: number;
	output: number;
	/** Prices past `above` tokens of prompt, for a model that has them. */
	long?: { above: number; input: number; cachedInput: number; write: number; output: number };
}

export const prices: Record<string, Price> = {
	opus: { input: 4, cachedInput: 0.2, write: 5, output: 20 },
	sonnet: { input: 2, cachedInput: 0.1, write: 2.5, output: 10 },
	haiku: {
		input: 0.1,
		cachedInput: 0.01,
		write: 0.125,
		output: 0.5,
		long: { above: 100_000, input: 0.5, cachedInput: 0.05, write: 0.625, output: 2.5 },
	},
	fable: { input: 10, cachedInput: 0.25, write: 12.5, output: 50 },
	// GPT-6.2 Sol standard rates checked 2026-11-29, with 30-minute cache writes.
	'gpt-6.2-sol': {
		input: 2,
		cachedInput: 0.1,
		write: 2.5,
		output: 10,
		long: { above: 272_000, input: 4, cachedInput: 0.2, write: 5, output: 15 },
	},
	// GPT-6 Luna standard rates checked 2026-11-30 on its model page: 2 times the input and cache
	// rates and 1.5 times the output past 272,000 tokens of prompt.
	'gpt-6-luna': {
		input: 0.1,
		cachedInput: 0.01,
		write: 0.125,
		output: 0.5,
		long: { above: 272_000, input: 0.2, cachedInput: 0.02, write: 0.25, output: 0.75 },
	},
	'gpt-6-astra': { input: 10, cachedInput: 1, write: 12.5, output: 50 },
	'gpt-5.6-sol': { input: 5, cachedInput: 0.5, write: 6.25, output: 30 },
	// Its cached price is the 90% discount OpenAI gives GPT-5.6's other models.
	'gpt-5.6-terra': { input: 2, cachedInput: 0.2, write: 2.5, output: 12 },
	'gpt-5.6-luna': { input: 0.2, cachedInput: 0.02, write: 0.25, output: 1.2 },
};

// Anthropic's hour-long cache write costs twice the input price, where the five-minute one, each
// model's `write`, costs 1.25 times: https://platform.claude.com/docs/en/about-claude/pricing.
// Reads cost the same. Each Claude model has its hour-long prices under `model@1h`, so the steps
// of an agent that keeps its cache for an hour are priced, and compared, apart.
const hourLongSuffix = '@1h';
const claudeModels = ['opus', 'sonnet', 'haiku', 'fable'] as const;
for (const model of claudeModels) {
	const price = prices[model];
	if (price === undefined) continue;
	prices[hourLongKey(model)] = {
		...price,
		write: price.input * 2,
		...(price.long ? { long: { ...price.long, write: price.long.input * 2 } } : {}),
	};
}

/** The key the steps of `model` are priced under when its cache is kept for an hour. */
export function hourLongKey(model: string): string {
	return `${model}${hourLongSuffix}`;
}

const longSuffix = '@long';

/**
 * The key one call's tokens are kept under: its model, or `model@long` for a call priced at the
 * model's long-prompt rates, so tokens summed over many calls can still be priced.
 */
export function priceKey(model: string, tokens: Tokens): string {
	const long = prices[model]?.long;
	const prompt = tokens.inputTokens + tokens.readCacheTokens + tokens.writtenCacheTokens;
	return long && prompt > long.above ? `${model}${longSuffix}` : model;
}

/** What `tokens` kept under `key` cost, or `undefined` for a model the table lacks. */
export function costOfKey(key: string, tokens: Tokens): number | undefined {
	const long = key.endsWith(longSuffix);
	const price = prices[long ? key.slice(0, -longSuffix.length) : key];
	if (price === undefined) return undefined;
	const rate = long ? (price.long ?? price) : price;
	return (
		(tokens.inputTokens * rate.input +
			tokens.readCacheTokens * rate.cachedInput +
			tokens.writtenCacheTokens * rate.write +
			tokens.outputTokens * rate.output) /
		1_000_000
	);
}

/** What tokens kept by key cost in all, or `undefined` when one key's model has no price. */
export function costOfKeys(byKey: Readonly<Record<string, Tokens>>): number | undefined {
	let total = 0;
	for (const [key, tokens] of Object.entries(byKey)) {
		const cost = costOfKey(key, tokens);
		if (cost === undefined) return undefined;
		total += cost;
	}
	return total;
}

/** What `tokens` of one call to `model` cost, or `undefined` for a model the table lacks. */
export function costOf(model: string, tokens: Tokens): number | undefined {
	const price = prices[model];
	if (price === undefined) return undefined;
	const prompt = tokens.inputTokens + tokens.readCacheTokens + tokens.writtenCacheTokens;
	const rate = price.long && prompt > price.long.above ? price.long : price;
	return (
		(tokens.inputTokens * rate.input +
			tokens.readCacheTokens * rate.cachedInput +
			tokens.writtenCacheTokens * rate.write +
			tokens.outputTokens * rate.output) /
		1_000_000
	);
}
