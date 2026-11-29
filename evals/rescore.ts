import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runMutants, type TaskResult } from './lib/runners.ts';
import { type RunSummary, summaryOf } from './lib/summary.ts';
import { loadTask } from './lib/tasks.ts';

// Scores the agents' tests again against the mutants, in the workspaces a measurement kept with
// --keep-workspaces, after a change to how they are scored. Nothing else of the runs changes, and
// no model is called.

const [folder] = process.argv.slice(2).filter(argument => argument !== '--');
if (folder === undefined) {
	process.stderr.write(
		'pnpm run evals:rescore -- evals/results/<time>-<profile>-<path>\n\nThe measurement must have kept its workspaces, with --keep-workspaces.\n',
	);
	process.exit(1);
}

const readJson = (path: string): unknown => JSON.parse(readFileSync(path, 'utf8'));
const summaries = readJson(join(folder, 'summary.json')) as Record<string, RunSummary[]>;
let rescored = 0;
for (const [name, runs] of Object.entries(summaries)) {
	const task = loadTask(name);
	if (task.mutants === undefined) continue;
	for (const [index, summary] of runs.entries()) {
		const path = join(folder, name, `run-${String(index + 1)}`, 'result.json');
		const result = readJson(path) as TaskResult;
		if (!existsSync(result.workspace)) {
			process.stdout.write(
				`${name} #${String(index + 1)}: its workspace is gone, left as it was\n`,
			);
			continue;
		}
		const mutants = runMutants(task, result.workspace);
		if (mutants === undefined) continue;
		const updated: TaskResult = { ...result, mutants };
		writeFileSync(path, JSON.stringify(updated, null, '\t'));
		const { mutantsKilled } = summaryOf(updated);
		runs[index] = { ...summary, ...(mutantsKilled === undefined ? {} : { mutantsKilled }) };
		rescored++;
		process.stdout.write(
			`${name} #${String(index + 1)}: ${String(summary.mutantsKilled)} → ${String(mutantsKilled)}, judged by ${String(mutants.judging ?? 0)} tests, ${String(mutants.leftOut?.length ?? 0)} left out\n`,
		);
	}
}
writeFileSync(join(folder, 'summary.json'), JSON.stringify(summaries, null, '\t'));
const metaPath = join(folder, 'meta.json');
const meta = readJson(metaPath) as Record<string, unknown>;
const commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
writeFileSync(
	metaPath,
	JSON.stringify(
		{ ...meta, mutantsRescored: { commit, at: new Date().toISOString() } },
		null,
		'\t',
	),
);
process.stdout.write(`${String(rescored)} runs scored again\n`);
