import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { JevRouteDecider } from '../src/routing/infrastructure/jevRouteDecider.ts';
import {
	loadRouterCases,
	problemsOf,
	scoreRouterCase,
	type RouterCaseResult,
} from './lib/router.ts';

const usage = `pnpm run evals:router [-- [--held-out] [--without-complexity]]

Decides each of router/cases.json with the router's default decider, Jev, without running the
route: one or two calls a case, billed to TYPESAFE_API_KEY. Held-out cases run only with
--held-out. Jev also estimates how hard each request is, in the same calls, as the router has it do
by default; --without-complexity leaves that out, to compare how many are decided right. Results go to evals/results/<time>-router/.
`;

// pnpm passes a `--` before the arguments through as one of them.
const args = process.argv.slice(2).filter(argument => argument !== '--');
if (args.some(argument => argument !== '--held-out' && argument !== '--without-complexity')) {
	process.stderr.write(usage);
	process.exit(1);
}
const heldOut = args.includes('--held-out');
const estimateComplexity = !args.includes('--without-complexity');
if (!process.env.TYPESAFE_API_KEY) {
	process.stderr.write('TYPESAFE_API_KEY is not set: the router decides with Jev.\n');
	process.exit(1);
}

const cases = loadRouterCases();
const problems = problemsOf(cases);
if (problems.length > 0) {
	process.stderr.write(`The cases do not hold together:\n${problems.join('\n')}\n`);
	process.exit(1);
}

const decider = new JevRouteDecider({ estimateComplexity });
const results: RouterCaseResult[] = [];
/** A case whose decision failed: counted as wrong, and kept with its error. */
const failures: { id: string; heldOut: boolean; expected: string; error: string }[] = [];
for (const each of cases.cases.filter(one => heldOut || !one.heldOut)) {
	const catalog = cases.catalogs[each.catalog] ?? [];
	try {
		const result = await scoreRouterCase(each, catalog, decider, AbortSignal.timeout(60_000));
		results.push(result);
		const { choice } = result;
		const got =
			choice.decision === 'route'
				? `${choice.route}${choice.asked ? ' (asked)' : ''}`
				: `not_applicable (${choice.reason})`;
		process.stderr.write(
			`${result.correct ? 'ok  ' : 'MISS'} ${each.id}: ${got}, confidence ${choice.confidence.toFixed(2)}, ${result.seconds.toFixed(2)} s\n`,
		);
		// What calibrating the thresholds needs: how likely the decider found each earlier request.
		const continues = result.judgements[0]?.continues;
		if (continues) {
			const earlier = continues.earlier.map(
				(probability, index) => `earlier${String(index + 1)} ${probability.toFixed(2)}`,
			);
			const line = [...earlier, `new ${continues.fresh.toFixed(2)}`].join(', ');
			process.stderr.write(`     continues: ${line}\n`);
		}
		if (choice.decision === 'route' && choice.complexity) {
			const { estimate, effective } = choice.complexity;
			const line = Object.entries(estimate ?? {}).map(
				([complexity, probability]) => `${complexity} ${probability.toFixed(2)}`,
			);
			process.stderr.write(`     complexity: ${effective} (${line.join(', ')})\n`);
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		failures.push({
			id: each.id,
			heldOut: each.heldOut,
			expected: each.expected.decision,
			error: message,
		});
		process.stderr.write(`FAIL ${each.id}: ${message}\n`);
	}
}

const correct = results.filter(result => result.correct).length;
const decided = results.length + failures.length;
process.stderr.write(
	`\n${String(correct)} of ${String(decided)} decided right; ${String(failures.length)} failed.\n`,
);
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const folder = join(import.meta.dirname, 'results', `${stamp}-router`);
mkdirSync(folder, { recursive: true });
writeFileSync(
	join(folder, 'router.json'),
	`${JSON.stringify({ estimateComplexity, results, failures }, null, '\t')}\n`,
);
process.stderr.write(`Results: ${folder}\n`);
