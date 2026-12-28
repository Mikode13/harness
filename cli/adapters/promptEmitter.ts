import type { IPromptEmitter } from '../promptEmitter.ts';
import * as readline from 'node:readline';

/**
 * The end of the input, such as Ctrl+D or the end of piped input, read as the user stopping:
 * every consumer already ends cleanly on an `AbortError`, as on Ctrl+C at an idle prompt.
 */
function inputClosed(): DOMException {
	return new DOMException('The input was closed', 'AbortError');
}

/** Why a question was withdrawn: the signal's reason, which a plain `abort()` makes an `AbortError`. */
function abortReason(signal: AbortSignal): Error {
	return signal.reason instanceof Error
		? signal.reason
		: new DOMException('The operation was aborted', 'AbortError');
}

interface Waiting {
	resolve: (line: string) => void;
	reject: (error: Error) => void;
}

export class PromptEmitter implements IPromptEmitter {
	private readonly rl: readline.Interface;
	private closed = false;
	/**
	 * Piped lines that arrived while no question was asked, answered in order by the next ones.
	 * A terminal's are dropped instead, with or without Enter: a "y" typed during a run must never answer
	 * the approval of a destructive call asked after it. Piped input never answers an approval
	 * at all: the approver denies when nobody is at a terminal.
	 */
	private readonly lines: string[] = [];
	readonly interactive: boolean;
	/** Whether a person types the input, wherever the output goes. */
	private readonly typed: boolean;
	private waiting: Waiting | undefined;

	constructor({
		input = process.stdin,
		output = process.stdout,
	}: { input?: NodeJS.ReadableStream; output?: NodeJS.WritableStream } = {}) {
		this.rl = readline.createInterface({ input, output });
		// Readline edits the line only when the output is a terminal too. Without that, what was typed
		// before a question cannot be dropped, so nothing typed may answer an approval.
		this.typed = (input as { isTTY?: boolean }).isTTY === true;
		this.interactive = this.typed && this.rl.terminal;
		this.rl.on('line', line => {
			const waiting = this.waiting;
			this.waiting = undefined;
			if (waiting) waiting.resolve(line);
			else if (!this.typed) this.lines.push(line);
		});
		this.rl.on('close', () => {
			this.closed = true;
			const waiting = this.waiting;
			this.waiting = undefined;
			waiting?.reject(inputClosed());
		});
	}

	emit(prompt: string, signal: AbortSignal): Promise<string> {
		if (signal.aborted) return Promise.reject(abortReason(signal));
		const line = this.lines.shift();
		if (line !== undefined) return Promise.resolve(line);
		// After the lines already read: piped input that ended still answers what it holds.
		if (this.closed) return Promise.reject(inputClosed());

		return new Promise((resolve, reject) => {
			const onAbort = () => {
				if (this.waiting !== waiting) return;
				this.waiting = undefined;
				// The question is withdrawn: what was typed so far at a terminal is not an answer.
				this.dropTyped();
				reject(abortReason(signal));
			};
			const waiting: Waiting = {
				resolve: answer => {
					signal.removeEventListener('abort', onAbort);
					resolve(answer);
				},
				reject: error => {
					signal.removeEventListener('abort', onAbort);
					reject(error);
				},
			};
			// Typed before the question was shown, so it is no part of its answer.
			this.dropTyped();
			this.waiting = waiting;
			signal.addEventListener('abort', onAbort, { once: true });
			this.rl.setPrompt(prompt);
			// Keeps the cursor after a piped line that has not ended yet.
			this.rl.prompt(true);
		});
	}

	/**
	 * Drops the line being typed at a terminal while no question is asked. Call it before printing
	 * what a question is about. The line is ended with Enter, which nobody waits for, because
	 * erasing it makes readline clear the rows below, where something may have been printed since.
	 * The dropped line stays in the history, one arrow up.
	 */
	dropTyped(): void {
		if (!this.interactive || this.closed || this.rl.line === '') return;
		this.rl.write(null, { name: 'return' });
	}

	/**
	 * Calls `listener` on Ctrl+C, in place of ending the process. Readline reports the key only when it
	 * edits the line. With the output redirected, the terminal sends the process a signal instead, so
	 * each press arrives once. Piped input keeps Node's default: a Ctrl+C there ends everything, rather
	 * than going on with the next line.
	 */
	onInterrupt(listener: () => void): () => void {
		this.rl.on('SIGINT', listener);
		if (this.typed && !this.rl.terminal) process.on('SIGINT', listener);
		const stop = () => {
			this.rl.off('SIGINT', listener);
			process.off('SIGINT', listener);
		};
		// Without a session to interrupt, Ctrl+C ends the process again.
		this.rl.on('close', stop);
		return stop;
	}

	/** Ends the session: unlike the end of the input, it leaves no line to answer a later question. */
	close(): void {
		this.lines.length = 0;
		this.rl.close();
	}
}
