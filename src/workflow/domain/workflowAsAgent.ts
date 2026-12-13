import type { Agent, AgentResponse, RunOptions } from '#src/agent/domain/agent';
import { classifyHostFailure } from '#src/shared/domain/providerFailure';
import type { Workflow, WorkflowResult } from './workflow.ts';

/** How `workflowAsAgent` turns a request into the workflow's input, and its result into text. */
export interface WorkflowAsAgentOptions<Input, Result> {
	/** The workflow's input for a request. */
	input: (request: string) => Input | PromiseLike<Input>;
	/**
	 * The agent's answer for the workflow's result: what a consumer shows, and what a router
	 * keeps for the next request. `status` is `stopped` when a stage ended the run early on
	 * purpose, `completed` otherwise.
	 */
	answer: (
		result: Result,
		status: WorkflowResult<Result>['status'],
	) => string | PromiseLike<string>;
}

/**
 * A workflow of `createWorkflow` as an `Agent`, such as a route of `createRouter`: it runs the
 * workflow on the request, with the run's options as they are, and answers with its result as
 * text, with the workflow's tokens, duration, run and session. A workflow that takes and gives
 * text needs no options: the request is its input and its result is the answer, stopped or
 * completed. A failure of `input` or `answer`, which are host code, ends the run as an
 * `UnrecoverableError`; the workflow's own failures pass as it rejected with them.
 *
 * It keeps no record of its own, as a workflow does not: `onRecord` reaches the workflow's
 * stages, each of which records its own run, and a failure of `input` or `answer` is in no
 * record. As a route of `createRouter` it needs none, since the router records the whole run.
 */
export function workflowAsAgent(workflow: Workflow<string, string>): Agent;
export function workflowAsAgent<Input, Result>(
	workflow: Workflow<Input, Result>,
	options: WorkflowAsAgentOptions<Input, Result>,
): Agent;
export function workflowAsAgent<Input, Result>(
	workflow: Workflow<Input, Result>,
	options?: WorkflowAsAgentOptions<Input, Result>,
): Agent {
	// Without options, the overload above holds the workflow to text in and text out.
	const { input, answer } =
		options ??
		({
			input: request => request,
			answer: result => result,
		} as WorkflowAsAgentOptions<string, string> as unknown as WorkflowAsAgentOptions<
			Input,
			Result
		>);
	return {
		run: async (request: string, runOptions: RunOptions): Promise<AgentResponse> => {
			const given = await host(() => input(request), 'could not build its input');
			const done = await workflow.run(given, runOptions);
			const response = await host(
				() => answer(done.result, done.status),
				'could not render its result',
			);
			if (typeof response !== 'string') {
				throw classifyHostFailure(
					new TypeError('answer must return a string'),
					'The workflow could not render its result',
				);
			}
			return {
				response,
				duration: done.duration,
				...(done.tokens ? { tokens: done.tokens } : {}),
				...(done.runId === undefined ? {} : { runId: done.runId }),
				...(done.session ? { session: done.session } : {}),
			};
		},
	};
}

async function host<T>(work: () => T | PromiseLike<T>, what: string): Promise<T> {
	try {
		return await work();
	} catch (error) {
		throw classifyHostFailure(error, `The workflow ${what}`);
	}
}
