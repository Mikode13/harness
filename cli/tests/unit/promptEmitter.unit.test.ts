import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { PromptEmitter } from '../../adapters/promptEmitter.ts';
import { isAbortError } from '../../../src/index.ts';

const signal = new AbortController().signal;

function emitter() {
	const input = new PassThrough();
	return { input, prompts: new PromptEmitter({ input, output: new PassThrough() }) };
}

/** A person at a terminal of 20 columns, with everything the terminal was sent. */
function terminal({ stdin = true, stdout = true } = {}) {
	const input = Object.assign(new PassThrough(), { isTTY: stdin, setRawMode: () => undefined });
	const output = Object.assign(new PassThrough(), { isTTY: stdout, columns: 20 });
	let sent = '';
	output.on('data', (chunk: Buffer) => (sent += chunk.toString()));
	return { input, output, prompts: new PromptEmitter({ input, output }), sent: () => sent };
}

const settled = () => new Promise(resolve => setImmediate(resolve));

describe('PromptEmitter', () => {
	it('answers a question with the line typed', async () => {
		const { input, prompts } = emitter();
		const answer = prompts.emit('> ', signal);

		input.write('hello\n');

		await expect(answer).resolves.toBe('hello');
		prompts.close();
	});

	it('answers later questions with the piped lines that arrived before them, then stops', async () => {
		const { input, prompts } = emitter();
		input.end('/history\n/undo\n');
		// Let readline read it all while no question is asked.
		await new Promise(resolve => setImmediate(resolve));

		await expect(prompts.emit('> ', signal)).resolves.toBe('/history');
		await expect(prompts.emit('> ', signal)).resolves.toBe('/undo');
		await expect(prompts.emit('> ', signal)).rejects.toSatisfy(isAbortError);
	});

	it('takes a person to be at a terminal only when both the input and the output are one', () => {
		const sessions = [
			terminal(),
			terminal({ stdout: false }),
			terminal({ stdin: false }),
			terminal({ stdin: false, stdout: false }),
		];

		expect(sessions.map(({ prompts }) => prompts.interactive)).toEqual([true, false, false, false]);
		for (const { prompts } of sessions) prompts.close();
	});

	it.each([
		['a terminal', true],
		['redirected', false],
	])(
		'drops what was typed while no question was asked, with the output %s',
		async (_case, stdout) => {
			const { input, prompts } = terminal({ stdout });
			input.write('y\r');
			await settled();

			const answer = prompts.emit('Allow it? ', signal);
			input.write('n\r');

			await expect(answer).resolves.toBe('n');
			prompts.close();
		},
	);

	it('drops what a terminal typed without Enter before a question, wherever the cursor is', async () => {
		const { input, prompts } = terminal();
		const left = '\u001b[D';
		input.write(`yes${left}${left}`);
		await settled();

		const answer = prompts.emit('Allow it? ', signal);
		input.write('n\r');

		await expect(answer).resolves.toBe('n');
		prompts.close();
	});

	it('leaves on screen what was printed after a typed line of several rows', async () => {
		const { input, output, prompts, sent } = terminal();
		// Readline only learns that the line takes several rows when it draws it again, as on Backspace.
		input.write(`${'typed ahead '.repeat(5)}\u007f`);
		await settled();

		const before = sent().length;
		output.write('The call to approve\n');
		const answer = prompts.emit('Allow it? ', signal);
		input.write('n\r');

		await expect(answer).resolves.toBe('n');
		// Moving the cursor up is what would clear the call.
		// eslint-disable-next-line no-control-regex -- matching a control sequence is the point
		expect(sent().slice(before)).not.toMatch(/\u001b\[\d*A/u);
		prompts.close();
	});

	it('keeps a piped line that has not ended yet when the output is a terminal', async () => {
		const { input, prompts } = terminal({ stdin: false });
		const first = prompts.emit('> ', signal);
		input.write('one\ntw');
		await expect(first).resolves.toBe('one');

		const second = prompts.emit('> ', signal);
		input.end('o');

		await expect(second).resolves.toBe('two');
	});

	it.each([
		['redirected', { stdout: false }, 1],
		['at the terminal, where readline reports the key', {}, 0],
		['at the terminal and the input piped', { stdin: false }, 0],
	])('takes the signal of Ctrl+C with the output %s: %#', (_case, ends, listeners) => {
		const { prompts } = terminal(ends);
		const before = process.listenerCount('SIGINT');
		const pressed = () => undefined;

		prompts.onInterrupt(pressed);
		expect(process.listenerCount('SIGINT') - before).toBe(listeners);

		prompts.close();
		expect(process.listeners('SIGINT')).not.toContain(pressed);
	});

	it('leaves no piped line to answer a later question once closed', async () => {
		const { input, prompts } = emitter();
		input.write('one\ntwo\n');
		await settled();

		prompts.close();

		await expect(prompts.emit('> ', signal)).rejects.toSatisfy(isAbortError);
	});

	it('withdraws a question when its signal aborts, and keeps answering later ones', async () => {
		const { input, prompts } = emitter();
		const controller = new AbortController();
		const withdrawn = prompts.emit('> ', controller.signal);

		controller.abort();
		await expect(withdrawn).rejects.toSatisfy(isAbortError);
		const next = prompts.emit('> ', signal);
		input.write('hello\n');

		await expect(next).resolves.toBe('hello');
		prompts.close();
	});

	it('stops the question it is asking when the input ends, as the user stopping', async () => {
		const { input, prompts } = emitter();
		const answer = prompts.emit('> ', signal);

		input.end();

		await expect(answer).rejects.toSatisfy(isAbortError);
	});

	it('stops every question asked after the input ended', async () => {
		const { input, prompts } = emitter();
		input.end();
		await expect(prompts.emit('> ', signal)).rejects.toSatisfy(isAbortError);

		await expect(prompts.emit('> ', signal)).rejects.toSatisfy(isAbortError);
	});
});
