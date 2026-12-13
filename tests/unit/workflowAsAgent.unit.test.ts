import { describe, expect, it, vi } from 'vitest';
import {
	type Agent,
	createRouter,
	createWorkflow,
	defineWorkflowStages,
	type RouteQuestion,
	UnrecoverableError,
	workflowAsAgent,
} from '../../src/index.ts';

const signal = new AbortController().signal;
const logger = () => ({ warn: vi.fn() });

/** A workflow that analyses an interview transcript in one code stage, or stops on an empty one. */
function interviewWorkflow() {
	const inputs: string[] = [];
	const stage = defineWorkflowStages<{ analyse: string }, string>();
	const workflow = createWorkflow({
		initialStage: 'analyse',
		stages: {
			analyse: stage.code('analyse', {
				run: transcript => {
					inputs.push(transcript);
					return transcript.trim() === 'Transcript:'
						? { type: 'stop', result: 'The transcript is empty.' }
						: { type: 'complete', result: 'Practise system design and estimation.' };
				},
			}),
		},
		logger: logger(),
	});
	return { workflow, inputs };
}

describe('workflowAsAgent', () => {
	it('runs a text workflow on the request and answers with its result', async () => {
		const { workflow, inputs } = interviewWorkflow();
		const session = { id: 'chat-1' };

		const response = await workflowAsAgent(workflow).run('Analyse this interview.', {
			signal,
			session,
		});

		expect(inputs).toEqual(['Analyse this interview.']);
		expect(response).toMatchObject({
			response: 'Practise system design and estimation.',
			session,
		});
		expect(response.duration).toBeGreaterThanOrEqual(0);
	});

	it('maps the request to the input, and renders a stopped run as the consumer says', async () => {
		const { workflow, inputs } = interviewWorkflow();
		const agent = workflowAsAgent(workflow, {
			input: request => `Transcript: ${request.replace('Analyse:', '').trim()}`,
			answer: (result, status) => (status === 'stopped' ? `Stopped: ${result}` : result),
		});

		const response = await agent.run('Analyse:', { signal });

		expect(inputs).toEqual(['Transcript: ']);
		expect(response.response).toBe('Stopped: The transcript is empty.');
	});

	it('ends as an UnrecoverableError when its input or answer throws', async () => {
		const { workflow } = interviewWorkflow();
		const failing = workflowAsAgent(workflow, {
			input: () => {
				throw new Error('no transcript');
			},
			answer: result => result,
		});

		await expect(failing.run('x', { signal })).rejects.toBeInstanceOf(UnrecoverableError);
	});
});

describe('a workflow as a route', () => {
	it("runs only the chosen workflow, and a follow-up gets its answer and no other job's", async () => {
		const { workflow, inputs } = interviewWorkflow();
		const coding = vi.fn<Agent['run']>(() =>
			Promise.resolve({ response: 'Renamed the parser module.', duration: 0 }),
		);
		const asked: RouteQuestion[] = [];
		const router = createRouter({
			routes: [
				{ name: 'fix', description: 'Changes code.', agent: { run: coding } },
				{
					name: 'interview-analysis',
					description: 'Analyses an interview transcript and suggests topics to practise.',
					agent: workflowAsAgent(workflow),
				},
			],
			decider: {
				judge: question => {
					asked.push(question);
					const renaming = question.request.startsWith('Rename');
					const earlier = question.earlier.map(({ route }) =>
						!renaming && route === 'interview-analysis' ? 1 : 0,
					);
					return Promise.resolve({
						routes: renaming
							? { fix: 0.9, 'interview-analysis': 0.05, none: 0.05 }
							: { fix: 0.05, 'interview-analysis': 0.9, none: 0.05 },
						...(earlier.length > 0
							? { continues: { earlier, fresh: earlier.includes(1) ? 0 : 1 } }
							: {}),
					});
				},
			},
			logger: logger(),
		});

		const first = await router.run('Analyse my interview.', { signal });
		await router.run('Rename the parser module.', { signal });
		const followUp = await router.run('What should I practise first?', { signal });

		expect(first).toMatchObject({
			response: 'Practise system design and estimation.',
			route: { decision: 'route', route: 'interview-analysis' },
		});
		expect(followUp.route).toMatchObject({ route: 'interview-analysis', asked: false });
		expect(coding).toHaveBeenCalledTimes(1);
		expect(inputs).toHaveLength(2);
		expect(inputs[1]).toContain('What should I practise first?');
		expect(inputs[1]).toContain('Practise system design and estimation.');
		expect(inputs[1]).not.toContain('Renamed the parser module.');
		expect(asked[2]?.earlier).toEqual([
			{
				request: 'Analyse my interview.',
				answer: 'Practise system design and estimation.',
				route: 'interview-analysis',
			},
			{
				request: 'Rename the parser module.',
				answer: 'Renamed the parser module.',
				route: 'fix',
			},
		]);
	});
});
