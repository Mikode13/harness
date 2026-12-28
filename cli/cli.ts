#!/usr/bin/env node

import {
	createHistory,
	createLLMOrchestrator,
	createOrchestrator,
	rememberApprovals,
	type ProgressEvent,
	type Transcript,
	type UserQuestion,
} from '../src/index.ts';
import { ConversationLoop } from './conversationLoop.ts';
import { ProgressEventFormatter } from './progressEventFormatter.ts';
import { appendFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { Output } from './adapters/output.ts';
import { PromptEmitter } from './adapters/promptEmitter.ts';
import { approvalKey, createTerminalApprover } from './terminalApprover.ts';
import { createTerminalAsker } from './terminalAsker.ts';
import { loadUserConfig, userConfigPath } from './userConfig.ts';
import { HistoryCommands } from './historyCommands.ts';
import { Spinner } from './spinner.ts';
import { DebugRecorder } from './debugRecorder.ts';
import { createPromptQueue } from './promptQueue.ts';
import { startupNotice } from './startupNotice.ts';

const spinner = new Spinner();
// The Agent SDK engines ask no one here, so they run with their permission bypass. The model
// API agents ask the terminal before a destructive call, as the harness does by default.
const autoApprove = true;

const output = new Output();

// `--llm` runs all three roles on the model APIs, which need ANTHROPIC_API_KEY and OPENAI_API_KEY.
const { values: flags } = parseArgs({
	options: {
		llm: { type: 'boolean', default: false },
		'thinking-headings': { type: 'boolean', default: false },
		// A file that gets one JSON line per call to the model: what it sent and what it cost.
		steps: { type: 'string' },
		// A folder that gets, for this session, every progress event and, with `--llm`, what the
		// model saw in every run of every agent.
		debug: { type: 'string' },
	},
});
const notice = startupNotice({ llm: flags.llm });
if (notice) output.print(notice);
const stepsFile = flags.steps;
// Opened now, so a path that cannot be written fails before any call to the model is billed.
if (stepsFile) appendFileSync(stepsFile, '');
let recordingSteps = stepsFile !== undefined;
const debug =
	flags.debug === undefined
		? undefined
		: new DebugRecorder(flags.debug, error => {
				output.printError(error);
			});
if (debug) output.print(`Recording for debugging in ${debug.folder}`);
const progressFormatter = new ProgressEventFormatter({
	thinkingHeadings: flags['thinking-headings'],
});

// The commands the agents may run here, their step limits, when their providers compact and
// what formats the files they write, from the user's own file.
const { commands, maxSteps, compactAt, compaction, formatter } = flags.llm
	? await loadUserConfig(process.cwd())
	: {};
if (commands) {
	output.print(`Commands from ${userConfigPath()}: ${Object.keys(commands).join(', ')}`);
}

const orchestratorAgent = flags.llm
	? await createLLMOrchestrator({
			// The executor changes files here; every change goes to the history /undo moves through.
			workspace: { roots: [{ path: process.cwd(), access: 'write' }] },
			...(commands ? { commands } : {}),
			...(maxSteps === undefined ? {} : { maxSteps }),
			...(compactAt === undefined ? {} : { compactAt }),
			...(compaction === undefined ? {} : { compaction }),
			...(formatter ? { formatter } : {}),
			...(debug
				? {
						onTranscript: (transcript: Transcript) => {
							debug.transcript(transcript);
						},
					}
				: {}),
		})
	: createOrchestrator({ autoApprove });
// The history of what the harness's own write tools changed in this folder.
const history = await createHistory({ root: process.cwd() });

// After every await: readline reads its input as soon as it exists, and a line that arrives
// before the first question is asked is lost.
const promptEmitter = new PromptEmitter();

let turnActive = false;

// One memory for the whole session: "always" holds until the CLI exits. The spinner would
// overwrite the question, so it stops while the user answers. Agents working at once take turns
// at the terminal, and an approval waiting its turn finds an "always" given meanwhile.
const askInTerminal = createTerminalApprover(promptEmitter, output);
const questionsInTerminal = createTerminalAsker(promptEmitter, output);
const queued = createPromptQueue();
// While the user answers, what agents still working narrate waits, so neither its lines nor the
// spinner overwrite the question; it is printed once the answer is given. What was typed before the
// question is dropped before anything about it is printed.
let asking = false;
const held: string[] = [];
async function whileAsking<Answer>(answer: () => Promise<Answer>): Promise<Answer> {
	spinner.stopSpinner();
	promptEmitter.dropTyped();
	asking = true;
	try {
		return await answer();
	} finally {
		asking = false;
		for (const message of held.splice(0)) output.printStyled(message);
		// Cancelled while it was asked, the turn is over and nothing would stop the spinner.
		if (turnActive) spinner.startSpinner(progressFormatter.spinnerDescription());
	}
}
const ask = queued((questions: UserQuestion[], signal: AbortSignal) =>
	whileAsking(() => questionsInTerminal(questions, signal)),
);
const approve = queued(
	rememberApprovals((request, signal) => whileAsking(() => askInTerminal(request, signal)), {
		key: approvalKey,
	}),
);

const loop = new ConversationLoop(
	orchestratorAgent,
	(item: ProgressEvent) => {
		debug?.event(item);
		if (item.type === 'turnStarted') {
			turnActive = true;
			progressFormatter.reset();
			spinner.startSpinner();
			return;
		}
		if (item.type === 'turnEnded') {
			turnActive = false;
			progressFormatter.reset();
			spinner.stopSpinner();
			return;
		}

		// A subagent's steps arrive inside the `subagent` events that say which agents led to it.
		if (innermost(item).type === 'step') {
			if (!stepsFile || !recordingSteps) return;
			try {
				appendFileSync(stepsFile, `${JSON.stringify({ at: new Date().toISOString(), ...item })}\n`);
			} catch (error) {
				// Measuring must never end the run it measures: say so once, and stop recording.
				recordingSteps = false;
				output.printError(
					new Error(`Could not write to ${stepsFile}; steps are no longer recorded`, {
						cause: error,
					}),
				);
			}
			return;
		}

		const message = progressFormatter.format(item);
		if (asking) {
			if (message) held.push(message);
			return;
		}
		if (item.type === 'tool' && item.status === 'in_progress') {
			// Starts are state for the spinner, never a completed terminal line.
			spinner.startSpinner(progressFormatter.spinnerDescription());
			return;
		}

		spinner.stopSpinner();
		if (message) {
			output.printStyled(message);
		}
		spinner.startSpinner(progressFormatter.spinnerDescription());
	},
	promptEmitter,
	output,
	approve,
	new HistoryCommands(history, promptEmitter, output),
	ask,
);

const exitConfirmationWindowMs = 3000;
let cancelRequestedAt: number | undefined;

function onCancel(): void {
	if (turnActive) {
		loop.cancel();
		return;
	}

	const now = Date.now();
	if (cancelRequestedAt !== undefined && now - cancelRequestedAt < exitConfirmationWindowMs) {
		cancelRequestedAt = undefined;
		loop.cancel();
		return;
	}

	cancelRequestedAt = now;
	output.print('Press Ctrl+C again to exit.');
}

promptEmitter.onInterrupt(onCancel);

// Whoever read the output is gone, such as a `tee` that the same Ctrl+C ended: nobody would see
// another prompt, so the session closes. Kept after it ends, since its last line can fail too.
process.stdout.on('error', (error: NodeJS.ErrnoException) => {
	if (error.code !== 'EPIPE') throw error;
	loop.cancel();
	promptEmitter.close();
});

if ((await loop.start()) === 'failed') process.exitCode = 1;
loop.close();

/** The event a subagent narrated, inside however many `subagent` events carry it. */
function innermost(event: ProgressEvent): ProgressEvent {
	return event.type === 'subagent' ? innermost(event.event) : event;
}
