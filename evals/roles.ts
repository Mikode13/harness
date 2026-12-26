import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RunEntry, Tokens } from '../src/index.ts';
import { type AgentModels, metricsOf, type RunMetrics } from './lib/metrics.ts';
import { modelsOf, type RunSettings } from './lib/runners.ts';
import { loadTask } from './lib/tasks.ts';

// Where each role's tokens went, task by task, from the records a measurement kept: its rounds,
// steps, tokens, cost, largest prompt and tools, on average per run. No model is called.

const [folder] = process.argv.slice(2).filter(argument => argument !== '--');
if (folder === undefined) {
	process.stderr.write('pnpm run evals:roles -- evals/results/<time>-<profile>-<path>\n');
	process.exit(1);
}

const meta = JSON.parse(readFileSync(join(folder, 'meta.json'), 'utf8')) as Pick<
	RunSettings,
	'profile' | 'roles'
>;
const models = modelsOf(meta);
// A reviewer run alone, in a review task, names no role: its events are the `agent`'s.
const reviewModels: AgentModels = {
	agent: models.reviewer ?? '',
	'agent/explorer': models['reviewer/explorer'] ?? '',
};
// The workflow's stages each role's rounds are counted from.
const roleOfStage: Record<string, string> = {
	plan: 'planner',
	replan: 'planner',
	execute: 'executor',
	review: 'reviewer',
};

interface Totals {
	steps: number;
	rounds: number;
	tokens: Tokens;
	cost: number | undefined;
	largestPrompt: number;
	tools: Record<string, number>;
}

const zero = (): Totals => ({
	steps: 0,
	rounds: 0,
	tokens: { inputTokens: 0, readCacheTokens: 0, writtenCacheTokens: 0, outputTokens: 0 },
	cost: 0,
	largestPrompt: 0,
	tools: {},
});

const entriesOf = (file: string): RunEntry[] =>
	readFileSync(file, 'utf8')
		.split('\n')
		.filter(line => line.trim() !== '')
		.map(line => JSON.parse(line) as RunEntry);

const k = (tokens: number): string => `${(tokens / 1000).toFixed(1)}k`;

for (const name of readdirSync(folder).sort()) {
	const taskFolder = join(folder, name);
	if (!existsSync(join(taskFolder, 'run-1'))) continue;
	const review = loadTask(name).kind === 'review';
	const runs = readdirSync(taskFolder).filter(run => run.startsWith('run-'));
	const byRole: Record<string, Totals> = {};
	const totalsOf = (role: string): Totals => (byRole[role] ??= zero());
	// A record with unreported usage, such as a call that failed with no step of its own, cannot
	// say which role spent it: as in the evals, every role's cost is then unknown, not understated.
	let unreportedRecords = 0;
	for (const run of runs) {
		const records = readdirSync(join(taskFolder, run)).filter(
			file => file.startsWith('record-') && file.endsWith('.jsonl'),
		);
		for (const record of records) {
			const metrics: RunMetrics = metricsOf(
				entriesOf(join(taskFolder, run, record)),
				review ? reviewModels : models,
			);
			if (metrics.unreported) unreportedRecords++;
			const roleOf = (agent: string): string =>
				review ? agent.replace(/^agent/u, 'reviewer') : agent;
			for (const [agent, usage] of Object.entries(metrics.byAgent)) {
				const totals = totalsOf(roleOf(agent));
				totals.steps += usage.steps;
				totals.tokens = {
					inputTokens: totals.tokens.inputTokens + usage.tokens.inputTokens,
					readCacheTokens: totals.tokens.readCacheTokens + usage.tokens.readCacheTokens,
					writtenCacheTokens: totals.tokens.writtenCacheTokens + usage.tokens.writtenCacheTokens,
					outputTokens: totals.tokens.outputTokens + usage.tokens.outputTokens,
				};
				totals.cost =
					totals.cost === undefined || usage.cost === undefined
						? undefined
						: totals.cost + usage.cost;
				totals.largestPrompt = Math.max(totals.largestPrompt, usage.largestPrompt);
			}
			for (const [agent, tools] of Object.entries(metrics.toolCallsByAgent)) {
				const totals = totalsOf(roleOf(agent));
				for (const [tool, calls] of Object.entries(tools)) {
					totals.tools[tool] = (totals.tools[tool] ?? 0) + calls;
				}
			}
			for (const [stage, times] of Object.entries(metrics.stages)) {
				const role = roleOfStage[stage];
				if (role !== undefined) totalsOf(role).rounds += times;
			}
			// A reviewer run alone makes one round per case.
			if (review) totalsOf('reviewer').rounds += 1;
		}
	}
	const n = runs.length;
	process.stdout.write(
		`${name} (${String(n)} runs), per run${unreportedRecords === 0 ? '' : `, costs unknown: usage unreported in ${String(unreportedRecords)} of its records`}:\n`,
	);
	for (const [role, totals] of Object.entries(byRole).sort()) {
		if (unreportedRecords > 0) totals.cost = undefined;
		const { inputTokens, readCacheTokens, writtenCacheTokens, outputTokens } = totals.tokens;
		const tools = Object.entries(totals.tools)
			.sort(([, a], [, b]) => b - a)
			.slice(0, 6)
			.map(([tool, calls]) => `${tool} ${(calls / n).toFixed(1)}`)
			.join(', ');
		process.stdout.write(
			`  ${role}: ${totals.cost === undefined ? '$?' : `$${(totals.cost / n).toFixed(3)}`}, ${(totals.rounds / n).toFixed(1)} rounds, ${(totals.steps / n).toFixed(1)} steps; in ${k(inputTokens / n)}, read ${k(readCacheTokens / n)}, written ${k(writtenCacheTokens / n)}, out ${k(outputTokens / n)}; largest prompt ${k(totals.largestPrompt)}${tools === '' ? '' : `; tools: ${tools}`}\n`,
		);
	}
}
