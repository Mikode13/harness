import { type Effort, effortOrder } from '#src/shared/domain/effort';
import { InvalidAgentConfigError, UnrecoverableError } from '#src/shared/domain/errors';
import { isOneOf } from '#src/shared/domain/isOneOf';

/** How hard a task is, the easiest first. */
export const taskComplexities = ['trivial', 'simple', 'complex', 'very_complex'] as const;
export type TaskComplexity = (typeof taskComplexities)[number];

/**
 * The reasoning effort an agent uses for a task of each complexity it names. One it leaves out
 * keeps the agent's configured effort. From one complexity to the next the effort never falls.
 */
export type EffortByComplexity<Level extends string = Effort> = Partial<
	Record<TaskComplexity, Level>
>;

export function higherComplexity(a: TaskComplexity, b: TaskComplexity): TaskComplexity {
	return taskComplexities.indexOf(a) >= taskComplexities.indexOf(b) ? a : b;
}

/**
 * The complexity a run's options give, if any.
 *
 * @throws {UnrecoverableError} for one that is not a `TaskComplexity`, which a JavaScript
 * consumer can pass.
 */
export function complexityOf(options: {
	complexity?: TaskComplexity | undefined;
}): TaskComplexity | undefined {
	const { complexity } = options as { complexity?: unknown };
	if (complexity === undefined) return undefined;
	if (typeof complexity !== 'string' || !isOneOf(taskComplexities, complexity)) {
		throw new UnrecoverableError('The run was given a complexity that does not exist', {
			cause: `RunOptions.complexity, when given, is one of: ${taskComplexities.join(', ')}.`,
		});
	}
	return complexity;
}

/**
 * The reasoning effort of one agent's conversation, run by run. Without a policy it is always the
 * configured one. With one, it follows the complexity of each run but only rises: a change of
 * effort makes the provider write the whole conversation to its cache again, which costs more than
 * a lower effort saves. A run with no complexity asks for the configured effort.
 */
export class ConversationEffort<Level extends Effort> {
	private readonly configured: Level;
	private readonly policy: Record<TaskComplexity, Level> | undefined;
	private highest: Level | undefined;

	/**
	 * @param policy untyped, as a configuration file can give it.
	 * @param check throws for an effort the agent's provider or model does not support.
	 * @param reached the effort the conversation had reached, when it is restored.
	 * @throws {InvalidAgentConfigError} for a policy that is not an object of known complexities,
	 * names an effort `check` refuses, or lowers the effort as the complexity rises.
	 */
	constructor({
		configured,
		policy,
		check,
		reached,
	}: {
		configured: Level;
		policy: unknown;
		check: (effort: string) => Level;
		reached?: Level | undefined;
	}) {
		this.configured = configured;
		this.policy = policy === undefined ? undefined : readPolicy(policy, configured, check);
		this.highest = this.policy && reached;
	}

	/** The effort of the next run, for a task of `complexity`. It is not kept until `keep`. */
	next(complexity: TaskComplexity | undefined): Level {
		if (!this.policy) return this.configured;
		const wanted = complexity === undefined ? this.configured : this.policy[complexity];
		return this.highest !== undefined && rank(this.highest) > rank(wanted) ? this.highest : wanted;
	}

	/** Records the effort of a run the conversation holds: no later run goes below it. */
	keep(effort: Level): void {
		if (this.policy) this.highest = effort;
	}

	/** The effort no later run goes below, once a run was kept under a policy. */
	get reached(): Level | undefined {
		return this.highest;
	}
}

function rank(effort: Effort): number {
	return effortOrder.indexOf(effort);
}

function readPolicy<Level extends Effort>(
	given: unknown,
	configured: Level,
	check: (effort: string) => Level,
): Record<TaskComplexity, Level> {
	if (typeof given !== 'object' || given === null || Array.isArray(given)) {
		throw new InvalidAgentConfigError(
			'effortByComplexity must be an object of efforts by complexity, such as { "trivial": "low" }',
		);
	}
	const unknown = Object.keys(given).filter(key => !isOneOf(taskComplexities, key));
	if (unknown.length > 0) {
		throw new InvalidAgentConfigError(
			`effortByComplexity names complexities that do not exist: ${unknown.join(', ')}; expected ${taskComplexities.join(', ')}`,
		);
	}
	const read = (complexity: TaskComplexity): Level => {
		const effort = (given as Record<string, unknown>)[complexity];
		// A complexity given as `undefined`, which untyped input can do, is one left out.
		if (effort === undefined) return configured;
		if (typeof effort !== 'string') {
			throw new InvalidAgentConfigError(
				`effortByComplexity.${complexity} must be a reasoning effort, such as "high"`,
			);
		}
		return check(effort);
	};
	const policy = {
		trivial: read('trivial'),
		simple: read('simple'),
		complex: read('complex'),
		very_complex: read('very_complex'),
	};
	for (const [index, harder] of taskComplexities.entries()) {
		const easier = taskComplexities[index - 1];
		if (easier !== undefined && rank(policy[easier]) > rank(policy[harder])) {
			throw new InvalidAgentConfigError(
				`effortByComplexity lowers the effort from "${policy[easier]}" for ${easier} to "${policy[harder]}" for ${harder}; one left out keeps the configured "${configured}"`,
			);
		}
	}
	return policy;
}
