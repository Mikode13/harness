import type { HookInput, HookJSONOutput, Options } from '@anthropic-ai/claude-agent-sdk';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	fileRead,
	heldTo,
	readRoot,
} from '../../src/engines/claude/infrastructure/model/readRoot.ts';
import { InvalidAgentConfigError } from '../../src/shared/domain/errors.ts';

let base: string;
let root: string;
let options: Options;

beforeAll(async () => {
	base = await realpath(await mkdtemp(join(tmpdir(), 'read-root-')));
	root = join(base, 'repo');
	await mkdir(join(root, 'src'), { recursive: true });
	await mkdir(join(base, 'repo-other'));
	// Folders that make a path Claude Code reads in its own way look like one inside.
	await mkdir(join(root, '~/notes'), { recursive: true });
	await mkdir(join(root, `\u0020${base}/repo-other`), { recursive: true });
	await mkdir(join(root, 'outside '));
	await writeFile(join(root, 'src/a.ts'), 'a');
	await writeFile(join(base, 'repo-other/secret.txt'), 'secret');
	await symlink('src/a.ts', join(root, 'inside.ts'));
	await symlink('../repo-other/secret.txt', join(root, 'outside.txt'));
	await symlink('../repo-other', join(root, 'outside'));
	await symlink('../../repo-other', join(root, 'src/deep'));
	await symlink(root, join(base, 'linked-root'));
	options = heldTo(readRoot(root));
});

afterAll(async () => {
	await rm(base, { recursive: true, force: true });
});

/** The reason the hook gives for refusing the call, or undefined when it lets it through. */
async function refusal(tool: string, input: unknown): Promise<string | undefined> {
	const hook = options.hooks?.PreToolUse?.[0]?.hooks[0];
	if (!hook) throw new Error('No hook checks the calls');
	const answer: HookJSONOutput = await hook(
		{ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input } as HookInput,
		'call-1',
		{ signal: new AbortController().signal },
	);
	if (!('hookSpecificOutput' in answer)) return undefined;
	expect(answer.hookSpecificOutput).toMatchObject({ permissionDecision: 'deny' });
	return (answer.hookSpecificOutput as { permissionDecisionReason?: string })
		.permissionDecisionReason;
}

describe('a Claude agent held to a folder', () => {
	it('works in it, loads no settings, memory or server, and is never granted a permission', () => {
		expect(options).toMatchObject({
			cwd: root,
			settingSources: [],
			settings: { autoMemoryEnabled: false },
			strictMcpConfig: true,
			permissionMode: 'dontAsk',
			hooks: { PreToolUse: [{ onFailure: 'block' }] },
		});
	});

	it.each([
		['Read', () => ({ file_path: join(root, 'src/a.ts') })],
		['Read', () => ({ file_path: 'src/a.ts' })],
		['Read', () => ({ file_path: join(root, 'inside.ts') })],
		['Grep', () => ({ pattern: '../secret' })],
		['Grep', () => ({ pattern: 'a', path: join(root, 'src') })],
		['Glob', () => ({ pattern: '**/*.ts' })],
		['Glob', () => ({ pattern: 'src/*.ts' })],
		['Glob', () => ({ pattern: 'a.ts', path: join(root, 'src') })],
		['Glob', () => ({ pattern: join(root, 'src/*.ts') })],
		['Glob', () => ({ pattern: join(root, '**/*.{ts,tsx}'), path: root })],
	])('lets %s reach what is inside: case %#', async (tool, input) => {
		await expect(refusal(tool, input())).resolves.toBeUndefined();
	});

	it.each([
		['Read', () => ({ file_path: join(base, 'repo-other/secret.txt') })],
		['Read', () => ({ file_path: '../repo-other/secret.txt' })],
		['Read', () => ({ file_path: join(root, 'outside.txt') })],
		['Read', () => ({ file_path: join(root, 'outside/secret.txt') })],
		['Grep', () => ({ pattern: 'a', path: base })],
		['Grep', () => ({ pattern: 'a', path: join(root, 'outside') })],
		['Glob', () => ({ pattern: '*', path: base })],
		['Glob', () => ({ pattern: join(base, 'repo-other/*') })],
		['Glob', () => ({ pattern: join(root, 'outside/*') })],
		['Glob', () => ({ pattern: 'outside/*' })],
		['Glob', () => ({ pattern: './outside/**/*.txt' })],
		['Glob', () => ({ pattern: 'outside/*', path: root })],
		['Glob', () => ({ pattern: 'deep/*', path: join(root, 'src') })],
	])('refuses %s what is outside, through a link or not: case %#', async (tool, input) => {
		await expect(refusal(tool, input())).resolves.toContain('the only folder this agent may read');
	});

	it.each([
		['Grep', () => ({ pattern: 'a', path: '~/notes' })],
		['Glob', () => ({ pattern: '*', path: '~' })],
		['Grep', () => ({ pattern: 'a', path: `\u0020${base}/repo-other` })],
		['Glob', () => ({ pattern: '*', path: join(root, 'outside ') })],
	])('refuses %s a path Claude Code would read as another: case %#', async (tool, input) => {
		await expect(refusal(tool, input())).resolves.toContain('may not start with "~"');
	});

	it.each(['../repo-other/*', 'src/../../repo-other/*', '{..,src}/*'])(
		'refuses the pattern %s, which leaves the folder',
		async pattern => {
			await expect(refusal('Glob', { pattern })).resolves.toContain('may not use ".."');
		},
	);

	it('says a file is missing instead of failing', async () => {
		await expect(refusal('Read', { file_path: 'src/missing.ts' })).resolves.toContain(
			'Could not find "src/missing.ts"',
		);
	});

	it.each([
		['Bash', { command: 'ls' }],
		['Write', { file_path: 'src/a.ts' }],
		['mcp__files__read', { path: 'src/a.ts' }],
		['Read', {}],
		['Glob', undefined],
	])('refuses %s with %j', async (tool, input) => {
		await expect(refusal(tool, input)).resolves.toBeTypeOf('string');
	});

	it.runIf(process.platform === 'darwin')(
		'takes a root written in another letter case as the disk names it',
		() => {
			expect(readRoot(root.toUpperCase())).toBe(root);
		},
	);

	it('takes a root given through a link as the folder it leads to', () => {
		expect(readRoot(join(base, 'linked-root'))).toBe(root);
	});

	it.each([
		['a missing folder', () => join(base, 'missing')],
		['a file', () => join(root, 'src/a.ts')],
		['an empty path', () => ''],
		['no path', () => undefined],
	])('refuses %s as its root', (_case, path) => {
		expect(() => readRoot(path())).toThrow(InvalidAgentConfigError);
	});
});

describe('the file a Read reads', () => {
	it.each([
		['src/a.ts', '/repo/src/a.ts'],
		['/etc/hosts', '/etc/hosts'],
		[' src/a.ts', '/repo/src/a.ts'],
		['~/notes.md', join(homedir(), 'notes.md')],
		['~', homedir()],
		['~draft.md', '/repo/~draft.md'],
	])('is, for %j, %s', (path, file) => {
		expect(fileRead('/repo', path)).toBe(file);
	});
});
