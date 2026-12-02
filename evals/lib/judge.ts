import { query } from '@anthropic-ai/claude-agent-sdk';
import Anthropic from '@anthropic-ai/sdk';
import { Codex } from '@openai/codex-sdk';
import OpenAI from 'openai';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';

// The variables a command line needs to start and find the account it is logged into, and no
// other: no API key, so each signs in on the maintainer's subscription, not on API credits, and no
// token of another service, which Astra's read-only shell could otherwise read.
const neededVariables = [
	'PATH',
	'HOME',
	'USER',
	'LOGNAME',
	'SHELL',
	'TMPDIR',
	'LANG',
	'LC_ALL',
	'TERM',
	'XDG_CONFIG_HOME',
	'CLAUDE_CONFIG_DIR',
	'CODEX_HOME',
	'SystemRoot',
];

function subscriptionEnvironment(): Record<string, string> {
	return Object.fromEntries(
		neededVariables.flatMap(name => {
			const value = process.env[name];
			return value === undefined ? [] : [[name, value]];
		}),
	);
}

/** Runs `ask` in an empty folder of its own, which the judge has no reason to read. */
async function inEmptyFolder<T>(ask: (folder: string) => Promise<T>): Promise<T> {
	const folder = mkdtempSync(join(tmpdir(), 'eval-judge-'));
	try {
		return await ask(folder);
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
}

/**
 * The judges grade quality from outside the harness: each calls its provider's own agent SDK
 * directly, never the harness, its tools or its prompts, so no change to the harness can change how
 * a result is graded. They answer from the prompt, in an empty folder, with only the variables a
 * command line needs, on the subscription each command line is logged into. Opus has no tools.
 * Astra keeps Codex's shell, which its SDK cannot turn off, in a read-only sandbox with no network,
 * and reads the Codex home its login lives in: its `config.toml`, MCP servers included, and its
 * global `AGENTS.md`. Opus reads none of the user's settings. Two families, so a result one of them
 * favors because it is its own kind of answer shows as a disagreement.
 */
export const judges = {
	'opus-sdk': (prompt: string): Promise<string> =>
		inEmptyFolder(async folder => {
			let answer: string | undefined;
			for await (const message of query({
				prompt,
				options: {
					model: 'claude-opus-5-5',
					tools: [],
					maxTurns: 1,
					cwd: folder,
					settingSources: [],
					env: subscriptionEnvironment(),
				},
			})) {
				if (message.type !== 'result') continue;
				if (message.subtype !== 'success') {
					throw new Error(`Opus gave no answer: ${message.subtype}`);
				}
				// Such as a command line not logged in, or a subscription's limit reached.
				if (message.is_error) throw new Error(`Opus failed: ${message.result}`);
				answer = message.result;
			}
			if (answer === undefined) throw new Error('Opus ended without a result');
			return answer;
		}),
	'astra-sdk': (prompt: string): Promise<string> =>
		inEmptyFolder(async folder => {
			const thread = new Codex({ env: subscriptionEnvironment() }).startThread({
				model: 'gpt-6-astra',
				modelReasoningEffort: 'medium',
				sandboxMode: 'read-only',
				approvalPolicy: 'never',
				networkAccessEnabled: false,
				webSearchMode: 'disabled',
				workingDirectory: folder,
				skipGitRepoCheck: true,
			});
			return (await thread.run(prompt)).finalResponse;
		}),
	// The same judges on the model APIs, billed to the API keys, for when a subscription is not
	// at hand. Only asked for by name, never by default.
	'opus-llm': async (prompt: string): Promise<string> => {
		const message = await new Anthropic().messages.create({
			model: 'claude-opus-5-5',
			max_tokens: 16_000,
			messages: [{ role: 'user', content: prompt }],
		});
		return message.content.flatMap(block => (block.type === 'text' ? [block.text] : [])).join('');
	},
	'astra-llm': async (prompt: string): Promise<string> => {
		const response = await new OpenAI().responses.create({
			model: 'gpt-6-astra',
			input: prompt,
			reasoning: { effort: 'medium' },
		});
		return response.output_text;
	},
} as const satisfies Record<string, (prompt: string) => Promise<string>>;

/** The judges a measurement asks unless told otherwise: those on the subscriptions. */
export const defaultJudges = [
	'opus-sdk',
	'astra-sdk',
] as const satisfies readonly (keyof typeof judges)[];

/** The judges billed to an API key, and whose. */
export const llmJudgeKeys: Partial<Record<keyof typeof judges, 'anthropic' | 'openai'>> = {
	'opus-llm': 'anthropic',
	'astra-llm': 'openai',
};

export type JudgeName = keyof typeof judges;

/** One judge's answer, or why it gave none. */
export type Judged<Verdict> =
	{ judge: JudgeName; verdict: Verdict } | { judge: JudgeName; error: string };

/** One item of a rubric or a checklist: `id: what it asks`, one per line of its file. */
export interface Item {
	id: string;
	text: string;
}

/** The items of a rubric or a checklist file. */
export function itemsOf(text: string): Item[] {
	return text.split('\n').flatMap(line => {
		const match = /^([a-z][a-z0-9-]*):\s+(.+)$/u.exec(line.trim());
		return match?.[1] && match[2] ? [{ id: match[1], text: match[2] }] : [];
	});
}

const lastJson = (text: string): unknown => {
	const start = text.indexOf('{');
	const end = text.lastIndexOf('}');
	if (start === -1 || end < start) throw new Error(`No JSON in the answer: ${text.slice(0, 200)}`);
	return JSON.parse(text.slice(start, end + 1)) as unknown;
};

/** Asks every judge `prompt`, and reads each answer with `schema`. A judge that fails says why. */
async function askAll<Verdict>(
	prompt: string,
	schema: z.ZodType<Verdict>,
	only: readonly JudgeName[],
): Promise<Judged<Verdict>[]> {
	return Promise.all(
		only.map(async (judge): Promise<Judged<Verdict>> => {
			try {
				return { judge, verdict: schema.parse(lastJson(await judges[judge](prompt))) };
			} catch (error) {
				return { judge, error: error instanceof Error ? error.message : String(error) };
			}
		}),
	);
}

// The API judges grade only when named: by default, the subscriptions' alone.
const allJudges: readonly JudgeName[] = defaultJudges;

const scores = z.strictObject({
	items: z.array(
		z.strictObject({ id: z.string(), score: z.number().int().min(0).max(2), reason: z.string() }),
	),
});
export type RubricVerdict = z.infer<typeof scores>;

/** Grades a change against a rubric: 0, 1 or 2 for each item, with a reason. */
export function gradeRubric(
	request: string,
	rubric: readonly Item[],
	diff: string,
	only: readonly JudgeName[] = allJudges,
): Promise<Judged<RubricVerdict>[]> {
	const prompt = [
		'You grade the quality of a code change a coding agent made for a request. You do not know which agent or model made it, and it does not matter. Grade only what the diff shows.',
		`The request:\n---\n${request}\n---`,
		`The change, as a diff from where the task started:\n---\n${diff.slice(0, 150_000)}\n---`,
		`Grade each item of this rubric 0 (not met), 1 (partly met) or 2 (met), with one sentence of reason:\n${rubric.map(item => `- ${item.id}: ${item.text}`).join('\n')}`,
		'Answer with JSON only: {"items":[{"id":"...","score":0,"reason":"..."}]}, one entry per rubric item, with its id.',
	].join('\n\n');
	return askAll(prompt, scores, only);
}

const coverage = z.strictObject({
	items: z.array(z.strictObject({ id: z.string(), covered: z.boolean(), reason: z.string() })),
});
export type PlanVerdict = z.infer<typeof coverage>;

/** Checks a plan against what a good plan for the request covers, item by item. */
export function gradePlan(
	request: string,
	checklist: readonly Item[],
	plan: string,
	only: readonly JudgeName[] = allJudges,
): Promise<Judged<PlanVerdict>[]> {
	const prompt = [
		'You check a plan a planning agent wrote for a coding request, before anyone carried it out. You do not know which agent or model wrote it. A point counts as covered only when the plan says it explicitly enough that an executor reading only the plan would do it.',
		`The request:\n---\n${request}\n---`,
		`The plan:\n---\n${plan}\n---`,
		`For each item, say whether the plan covers it, with one sentence of reason:\n${checklist.map(item => `- ${item.id}: ${item.text}`).join('\n')}`,
		'Answer with JSON only: {"items":[{"id":"...","covered":true,"reason":"..."}]}, one entry per item, with its id.',
	].join('\n\n');
	return askAll(prompt, coverage, only);
}

/**
 * A rubric verdict's score from 0 to 1, over the rubric's own items: each counted once, by its
 * id, and an item the judge left out as 0, so a judge that skips or repeats items cannot raise it.
 */
export function rubricScore(verdict: RubricVerdict, rubric: readonly Item[]): number {
	if (rubric.length === 0) return 0;
	const scores = new Map<string, number>();
	for (const item of verdict.items) if (!scores.has(item.id)) scores.set(item.id, item.score);
	return rubric.reduce((sum, item) => sum + (scores.get(item.id) ?? 0), 0) / (2 * rubric.length);
}

/** A plan verdict's share of the checklist covered, its items counted as `rubricScore` counts them. */
export function planCoverage(verdict: PlanVerdict, checklist: readonly Item[]): number {
	if (checklist.length === 0) return 0;
	const covered = new Map<string, boolean>();
	for (const item of verdict.items) if (!covered.has(item.id)) covered.set(item.id, item.covered);
	return checklist.filter(item => covered.get(item.id) === true).length / checklist.length;
}

const finding = z.strictObject({ found: z.boolean(), reason: z.string() });
export type FeedbackVerdict = z.infer<typeof finding>;

/** Whether a reviewer's feedback names a known bug, however it words it. */
export function gradeFeedback(
	key: string,
	feedback: string,
	only: readonly JudgeName[] = allJudges,
): Promise<Judged<FeedbackVerdict>[]> {
	const prompt = [
		'A reviewer rejected a code change with the feedback below. The change has one known bug. Say whether the feedback identifies that bug, as its cause or its effect, so that someone fixing what the feedback says would fix it. Feedback that only names other problems does not.',
		`The known bug:\n---\n${key}\n---`,
		`The feedback:\n---\n${feedback}\n---`,
		'Answer with JSON only: {"found":true,"reason":"one sentence"}.',
	].join('\n\n');
	return askAll(prompt, finding, only);
}

/**
 * Why each of `chosen` judges on a subscription cannot answer now, asked once with a prompt of a
 * few tokens: a command line not logged in, or a subscription's limit reached, is found before the
 * roles spend anything. A judge on the model APIs is checked with the keys instead.
 */
export async function judgeProblems(
	chosen: readonly JudgeName[],
	ask: (judge: JudgeName, prompt: string) => Promise<string> = (judge, prompt) =>
		judges[judge](prompt),
): Promise<string[]> {
	const answers = await Promise.all(
		chosen
			.filter(judge => !(judge in llmJudgeKeys))
			.map(async judge => {
				try {
					const answer = await ask(judge, 'Answer with {"ready": true} and nothing else.');
					return answer.includes('ready')
						? undefined
						: `${judge} did not answer as asked: ${answer.slice(0, 200)}`;
				} catch (error) {
					return `${judge} cannot answer: ${(error instanceof Error ? error.message : String(error)).slice(0, 300)}`;
				}
			}),
	);
	return answers.flatMap(problem => (problem === undefined ? [] : [problem]));
}
