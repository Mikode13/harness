import type { ToolCallPart } from '#src/llm/domain/message';

/** `value` with the keys of every object sorted, so equal inputs serialize alike. */
function canonical(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(canonical);
	if (typeof value !== 'object' || value === null) return value;
	return Object.fromEntries(
		Object.entries(value)
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
			.map(([key, inner]) => [key, canonical(inner)]),
	);
}

/**
 * How many steps in a row have asked for exactly the same tool calls, with the same input. A
 * model that keeps asking is likely stuck: it already has what they return.
 */
export class RepeatedCalls {
	private last: string | undefined;
	private times = 0;

	/** The user let the run go on: the count starts again. */
	reset(): void {
		this.times = 0;
	}

	count(calls: readonly ToolCallPart[]): number {
		// Keys sorted at every level: the same input with its properties in another order is the
		// same call. Arrays, and the order of the calls, keep theirs.
		const key = JSON.stringify(calls.map(call => [call.name, canonical(call.input)]));
		this.times = key === this.last ? this.times + 1 : 1;
		this.last = key;
		return this.times;
	}
}

/** A call by its tool and input, its properties in any order. */
export function callKey(call: ToolCallPart): string {
	return JSON.stringify([call.name, canonical(call.input)]);
}

// How a call the user is asked about is shown: its tool and input, cut short.
const shownCallCharacters = 300;

/** A call as the user is shown it. */
export function describeCall(call: ToolCallPart): string {
	const text = `${call.name} ${JSON.stringify(canonical(call.input))}`;
	return text.length > shownCallCharacters ? `${text.slice(0, shownCallCharacters)}…` : text;
}
