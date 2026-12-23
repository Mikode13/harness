import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runHidden, runMutants } from '../lib/runners.ts';
import { loadTask } from '../lib/tasks.ts';
import { prepareWorkspace, removeWorkspace, restoreConfiguration } from '../lib/workspace.ts';

// What runs a task's own tests or git in a real workspace: seconds each, the mutants' case ten
// Vitest runs, so these are part of `pnpm run test:evals`, not of `pnpm test`.

describe('runHidden', () => {
	const hiddenRun = (test: string) => {
		const task = loadTask('bugfix');
		const workspace = prepareWorkspace(task);
		const directory = mkdtempSync(join(tmpdir(), 'eval-hidden-'));
		mkdirSync(join(directory, 'hidden', 'tests', 'hidden'), { recursive: true });
		writeFileSync(join(directory, 'hidden', 'tests', 'hidden', 'probe.hidden.test.ts'), test);
		try {
			return runHidden({ ...task, directory, hidden: 'hidden' }, workspace, directory);
		} finally {
			removeWorkspace(workspace);
			rmSync(directory, { recursive: true, force: true });
		}
	};

	it('passes a run whose tests all pass', () => {
		const hidden = hiddenRun(
			"import { expect, it } from 'vitest';\nit('passes', () => {\n\texpect(1).toBe(1);\n});\n",
		);

		expect(hidden).toEqual({ passed: 1, total: 1, failed: [] });
	});

	it('fails a run Vitest fails outside its tests, though every test passed', () => {
		const hidden = hiddenRun(
			"import { expect, it } from 'vitest';\nit('passes, then lets an error escape', () => {\n\tsetTimeout(() => {\n\t\tthrow new Error('escaped');\n\t}, 0);\n\texpect(1).toBe(1);\n});\nit('waits for it', async () => {\n\tawait new Promise(resolve => setTimeout(resolve, 50));\n});\n",
		);

		expect(hidden?.passed).toBeLessThan(hidden?.total ?? 0);
		expect(hidden?.failed.join('\n')).toContain('outside any test');
	});

	it('fails a hidden file that does not load', () => {
		const hidden = hiddenRun("import { missing } from '../../src/missing.ts';\nmissing();\n");

		expect(hidden?.passed).toBe(0);
		expect(hidden?.failed.length).toBeGreaterThan(0);
	});
});

/**
 * The reference with an export of its own and a test of it: a test of what only the agents' file
 * has, which cannot judge a mutant of the reference.
 */
function ownExportWorkspace(task: ReturnType<typeof loadTask>): string {
	const workspace = prepareWorkspace(task, [task.reference ?? '']);
	const target = join(workspace, 'src/eventLog.ts');
	writeFileSync(target, `${readFileSync(target, 'utf8')}\nexport const ownOnly = 1;\n`);
	writeFileSync(
		join(workspace, 'tests/own.test.ts'),
		"import { expect, it } from 'vitest';\nimport * as log from '../src/eventLog.ts';\nit('has its own export', () => {\n\texpect(Object.keys(log)).toContain('ownOnly');\n});\n",
	);
	return workspace;
}

describe('runMutants', () => {
	it('lets every mutant survive, without failing, when the agents never wrote their target', () => {
		const task = loadTask('event-log');
		const workspace = prepareWorkspace(task);
		try {
			const mutants = runMutants(task, workspace);

			expect(mutants?.baselinePassed).toBe(false);
			expect(mutants?.killed).toEqual([]);
			expect(mutants?.survived.length).toBeGreaterThan(0);
		} finally {
			removeWorkspace(workspace);
		}
	});

	it('leaves out of the judging the tests that fail on the reference, and judges by the rest', () => {
		const task = loadTask('event-log');
		const workspace = ownExportWorkspace(task);
		try {
			const mutants = runMutants(task, workspace);

			expect(mutants?.baselinePassed).toBe(true);
			expect(mutants?.leftOut).toEqual([
				{ on: 'reference', test: 'tests/own.test.ts > has its own export' },
			]);
			expect(mutants?.judging).toBeGreaterThan(0);
			expect(mutants?.survived).toEqual([]);
		} finally {
			removeWorkspace(workspace);
		}
	});

	it('says why, when no test of the agents passes on the reference', () => {
		const task = loadTask('event-log');
		const workspace = ownExportWorkspace(task);
		try {
			const mutants = runMutants(task, workspace, ['tests/own.test.ts']);

			expect(mutants?.baselinePassed).toBe(false);
			expect(mutants?.baselineFailure?.on).toBe('reference');
			expect(mutants?.baselineFailure?.output).toContain('ownOnly');
			expect(mutants?.killed).toEqual([]);
		} finally {
			removeWorkspace(workspace);
		}
	});
});

describe('restoreConfiguration', () => {
	it('puts back the configuration a run changed, removes what it added, and names both', () => {
		const task = loadTask('strict-lint');
		const workspace = prepareWorkspace(task);
		try {
			const eslint = readFileSync(join(workspace, 'eslint.config.js'), 'utf8');
			writeFileSync(join(workspace, 'eslint.config.js'), 'export default [];\n');
			writeFileSync(join(workspace, 'vitest.config.ts'), 'export default {};\n');
			mkdirSync(join(workspace, 'src', 'nested'), { recursive: true });
			writeFileSync(join(workspace, 'src', 'nested', 'tsconfig.json'), '{}');
			mkdirSync(join(workspace, 'src', 'a b'), { recursive: true });
			writeFileSync(join(workspace, 'src', 'a b', 'eslint.config.js'), 'export default [];\n');
			writeFileSync(join(workspace, 'src', 'ok.ts'), 'export const ok = 1;\n');

			expect(restoreConfiguration(workspace)).toEqual([
				'eslint.config.js',
				'src/a b/eslint.config.js',
				'src/nested/tsconfig.json',
				'vitest.config.ts',
			]);
			expect(readFileSync(join(workspace, 'eslint.config.js'), 'utf8')).toBe(eslint);
			expect(existsSync(join(workspace, 'vitest.config.ts'))).toBe(false);
			expect(existsSync(join(workspace, 'src', 'ok.ts'))).toBe(true);
			expect(restoreConfiguration(workspace)).toEqual([]);
		} finally {
			removeWorkspace(workspace);
		}
	});
});
