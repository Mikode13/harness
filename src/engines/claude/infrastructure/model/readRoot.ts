import type { HookCallback, Options } from '@anthropic-ai/claude-agent-sdk';
import { realpathSync, statSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { InvalidAgentConfigError } from '#src/shared/domain/errors';

/**
 * The real path of the folder a read-only agent is held to.
 *
 * @throws {InvalidAgentConfigError} when it is not a folder that can be reached.
 */
export function readRoot(root: unknown): string {
	if (typeof root !== 'string' || root === '') {
		throw new InvalidAgentConfigError('`readOnly.root` must be the path of a folder');
	}
	try {
		const real = realpathSync(root);
		if (statSync(real).isDirectory()) return real;
	} catch (error) {
		throw new InvalidAgentConfigError(`Could not reach the folder "${root}" to read`, {
			cause: error,
		});
	}
	throw new InvalidAgentConfigError(`"${root}" is not a folder`);
}

/**
 * What holds Claude Code to `root`, a folder someone else may have written. It loads no settings
 * file, so neither the folder's hooks, MCP servers, skills and `CLAUDE.md` nor the user's own apply.
 * It works in the folder and is never granted a permission, so it refuses to read outside of it by
 * itself. The hook checks every call again, so the limit does not rest on what Claude Code allows by
 * default; `block` refuses a call the hook could not check.
 */
export function heldTo(root: string): Options {
	return {
		cwd: root,
		settingSources: [],
		strictMcpConfig: true,
		permissionMode: 'dontAsk',
		hooks: { PreToolUse: [{ hooks: [insideOnly(root)], onFailure: 'block' }] },
	};
}

function insideOnly(root: string): HookCallback {
	return async input => {
		if (input.hook_event_name !== 'PreToolUse') return {};

		const refusal = await refusalOf(root, input.tool_name, input.tool_input);
		if (refusal === undefined) return {};
		return {
			hookSpecificOutput: {
				hookEventName: 'PreToolUse',
				permissionDecision: 'deny',
				permissionDecisionReason: refusal,
			},
		};
	};
}

/** Why a call may not run, or undefined when all it can reach is inside `root`. */
async function refusalOf(root: string, tool: string, input: unknown): Promise<string | undefined> {
	const { file_path: file, path, pattern } = (input ?? {}) as Record<string, unknown>;
	switch (tool) {
		case 'Read':
			return outside(root, file);
		case 'Grep':
			return path === undefined ? undefined : outside(root, path);
		case 'Glob': {
			const refusal = path === undefined ? undefined : await outside(root, path);
			return refusal ?? (await patternOutside(root, pattern));
		}
		default:
			return `This agent only reads files, so it cannot use ${tool}`;
	}
}

async function outside(root: string, path: unknown): Promise<string | undefined> {
	if (typeof path !== 'string') return 'The path must be a text';
	let real: string;
	try {
		real = await realpath(resolve(root, path));
	} catch {
		return `Could not find "${path}" in ${root}, the only folder this agent may read`;
	}
	const below = relative(root, real);
	return below === '..' || below.startsWith(`..${sep}`) || isAbsolute(below)
		? `"${path}" is outside of ${root}, the only folder this agent may read`
		: undefined;
}

/** A pattern names a folder of its own when it is absolute, and leaves its folder through `..`. */
async function patternOutside(root: string, pattern: unknown): Promise<string | undefined> {
	if (typeof pattern !== 'string') return 'The pattern must be a text';
	if (pattern.split(/[/\\{},]/u).includes('..')) {
		return `The pattern "${pattern}" may not use "..": give the folder to search as \`path\``;
	}
	if (!isAbsolute(pattern)) return undefined;
	// The folder before the first part that matches more than one name.
	const fixed = pattern.split(/[*?[{]/u, 1)[0] ?? '';
	return outside(root, dirname(`${fixed}_`));
}
