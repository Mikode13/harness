import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { JevRouteDecider } from '../src/routing/infrastructure/jevRouteDecider.ts';
import {
	loadRouterCases,
	problemsOf,
	scoreRouterCase,
	type RouterCaseResult,
} from './lib/router.ts';

const usage = `pnpm run evals:router [-- --held-out]

Decides each of router/cases.json with the router's default decider, Jev, without running the
route: one or two calls a case, billed to TYPESAFE_API_KEY. Held-out cases run only with
--held-out. Results go to evals/results/<time>-router/.
`;

// pnpm passes a `--` before the arguments through as one of them.
const args = process.argv.slice(2).filter(argument => argument !== '--');
if (args.some(argument => argument !== '--held-out')) {
	process.stderr.write(usage);
	process.exit(1);
}
const heldOut = args.includes('--held-out');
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

const decider = new JevRouteDecider();
const results: RouterCaseResult[] = [];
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
	} catch (error) {
		process.stderr.write(
			`FAIL ${each.id}: ${error instanceof Error ? error.message : String(error)}\n`,
		);
	}
}

const correct = results.filter(result => result.correct).length;
process.stderr.write(`\n${String(correct)} of ${String(results.length)} decided right.\n`);
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const folder = join(import.meta.dirname, 'results', `${stamp}-router`);
mkdirSync(folder, { recursive: true });
writeFileSync(join(folder, 'router.json'), `${JSON.stringify(results, null, '\t')}\n`);
process.stderr.write(`Results: ${folder}\n`);
