import { query } from '@anthropic-ai/claude-agent-sdk';
import { resolve } from 'node:path';
import type {
	NonNullableUsage,
	EffortLevel,
	Query,
	SDKAssistantMessage,
	SDKMessage,
	SDKResultSuccess,
	SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import {
	type Agent,
	type AgentResponse,
	type Callback,
	type ProgressEvent,
	type RunOptions,
	ignoreProgress,
} from '#src/agent/domain/agent';
import {
	InvalidAgentConfigError,
	RecoverableError,
	UnrecoverableError,
	withSpentTokens,
} from '#src/shared/domain/errors';
import {
	classifiedProviderStream,
	classifyHostFailure,
	classifyLocalFailure,
	classifyProviderFailure,
	treatErrors,
} from '#src/shared/domain/providerFailure';
import type { ILogger } from '#src/shared/domain/logger';
import type { Tokens } from '#src/shared/domain/tokens';
import { complexityOf, ConversationEffort } from '#src/agent/domain/complexity';
import { OneRunAtATime } from '#src/agent/domain/oneRunAtATime';
import { newSession, sessionOf } from '#src/agent/domain/session';
import { isOneOf } from '#src/shared/domain/isOneOf';
import { heldTo, readRoot } from './readRoot.ts';
import { claudeModelIds } from '#src/llm/infrastructure/claudeModelIds';
import { unrecoverableClaudeStatuses } from '#src/llm/infrastructure/claudeRejectedStatuses';

// The SDK types `model` as a plain string, so this list is maintained by hand. Each is sent as
// the ID `claudeModelIds` pins, not as the alias, which the Agent SDK would resolve its own way.
export const claudeModels = [
	'haiku',
	'sonnet',
	'opus',
	'fable',
] as const satisfies readonly (keyof typeof claudeModelIds)[];
export type ClaudeModel = (typeof claudeModels)[number];

export const claudeReasoningEfforts = [
	'low',
	'medium',
	'high',
	'xhigh',
	'max',
] as const satisfies readonly EffortLevel[];
export type ClaudeReasoningEffort = (typeof claudeReasoningEfforts)[number];

type SDKSystemMessage = Extract<SDKMessage, { type: 'system' }>;

interface PendingTool {
	name: string;
	input: Record<string, unknown>;
	server?: string;
}

interface ToolResultBlock {
	type: string;
	tool_use_id: string;
	is_error?: boolean;
	content?: unknown;
}

// Claude reports its cache counters apart from input_tokens already.
function toTokens(usage: NonNullableUsage): Tokens {
	return {
		inputTokens: usage.input_tokens,
		readCacheTokens: usage.cache_read_input_tokens,
		writtenCacheTokens: usage.cache_creation_input_tokens,
		outputTokens: usage.output_tokens,
	};
}

// Classified like the Messages API classifies the same HTTP status: a rejection a retry cannot
// fix is unrecoverable, and anything else, a missing status included, is a provider failure.
function failedTurn(message: SDKResultSuccess): RecoverableError | UnrecoverableError {
	const status = message.api_error_status;
	const options = {
		cause: message.result,
		// The failed turn still reports what it spent.
		tokens: toTokens(message.usage),
	};
	return typeof status === 'number' && unrecoverableClaudeStatuses.includes(status)
		? new UnrecoverableError('Claude rejected the request', options)
		: new RecoverableError('Claude sdk error', options);
}

function emitProgress(callback: Callback, event: ProgressEvent): void {
	try {
		callback(event);
	} catch (error) {
		throw classifyHostFailure(error, 'Claude progress callback failed');
	}
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function stringValue(value: unknown): string | undefined {
	return typeof value === 'string' ? value : undefined;
}

function toolResultBlock(value: unknown): ToolResultBlock | undefined {
	const block = asRecord(value);
	if (!block || typeof block.type !== 'string' || typeof block.tool_use_id !== 'string') {
		return undefined;
	}

	return block as unknown as ToolResultBlock;
}

function toolResultId(value: unknown): string | undefined {
	return toolResultBlock(value)?.tool_use_id;
}

function fileChange(
	name: 'Edit' | 'Write',
	tool: PendingTool,
	output: unknown,
): ProgressEvent | undefined {
	const inputPath = stringValue(tool.input.file_path);
	const outputPath = stringValue(asRecord(output)?.filePath);
	const path = outputPath ?? inputPath;
	if (!path) return undefined;

	const kind =
		name === 'Write' && stringValue(asRecord(output)?.type) === 'create' ? 'add' : 'update';
	return { type: 'fileChange', changes: [{ path, kind }] };
}

function todoList(tool: PendingTool): ProgressEvent | undefined {
	if (!Array.isArray(tool.input.todos)) return undefined;

	const items = tool.input.todos.flatMap(todo => {
		const item = asRecord(todo);
		const text = stringValue(item?.content);
		const status = stringValue(item?.status);
		return text && status ? [{ text, completed: status === 'completed' }] : [];
	});

	return { type: 'todoList', items };
}

function mcpTool(tool: PendingTool, result: ToolResultBlock): ProgressEvent | undefined {
	const server = tool.server;
	const toolName = tool.name.startsWith('mcp__')
		? tool.name.slice('mcp__'.length).split('__').slice(1).join('__')
		: tool.name;
	if (!server || !toolName) return undefined;

	return {
		type: 'mcpTool',
		server,
		tool: toolName,
		status: result.is_error ? 'failed' : 'completed',
	};
}

/** A call that found or read files. A Read that completed says which file it read. */
function readingTool(
	name: 'Read' | 'Glob' | 'Grep',
	id: string,
	tool: PendingTool,
	result: ToolResultBlock,
	cwd: string,
): ProgressEvent {
	const path = stringValue(tool.input.file_path);
	const summary =
		name === 'Read'
			? path
			: [tool.input.pattern, tool.input.path].map(stringValue).filter(Boolean).join(' in ');
	return {
		type: 'tool',
		id,
		name,
		...(summary ? { summary } : {}),
		status: result.is_error ? 'error' : 'completed',
		...(name === 'Read' && path && !result.is_error ? { file: resolve(cwd, path) } : {}),
	};
}

// Tools without narration (Task, Skill, ...) are a presentation choice, not an unknown:
// the tool set is open-ended, so warning here would only produce noise.
function describeCompletedTool(
	id: string,
	tool: PendingTool,
	result: ToolResultBlock,
	output: unknown,
	cwd: string,
): ProgressEvent | undefined {
	if (tool.name === 'Read' || tool.name === 'Glob' || tool.name === 'Grep') {
		return readingTool(tool.name, id, tool, result, cwd);
	}

	if (tool.name === 'Bash') {
		const exitCode = asRecord(output)?.exitCode ?? asRecord(output)?.exit_code;
		return {
			type: 'command',
			command: stringValue(tool.input.command) ?? '',
			...(typeof exitCode === 'number' ? { exitCode } : {}),
		};
	}

	if (tool.name === 'WebSearch') {
		const query = stringValue(tool.input.query);
		return query ? { type: 'search', query } : undefined;
	}

	if (tool.name === 'Edit' || tool.name === 'Write') {
		return result.is_error ? undefined : fileChange(tool.name, tool, output);
	}

	if (tool.name === 'TodoWrite') {
		return result.is_error ? undefined : todoList(tool);
	}

	if (tool.name.startsWith('mcp__') || tool.server) {
		return mcpTool(tool, result);
	}

	return undefined;
}

/** @throws {InvalidAgentConfigError} for an effort Claude does not support. */
function supportedEffort(effort: string): ClaudeReasoningEffort {
	if (!isOneOf(claudeReasoningEfforts, effort)) {
		throw new InvalidAgentConfigError(
			`"${effort}" is not a Claude reasoning effort; expected one of: ${claudeReasoningEfforts.join(', ')}`,
		);
	}
	return effort;
}

/** The built-in tools a read-only agent is given: those that find and read files. */
const readOnlyTools = ['Read', 'Glob', 'Grep'] as const;

export class ClaudeAgent implements Agent {
	private model: ClaudeModel;
	private autoApprove: boolean;
	private readOnly: boolean;
	/** The real path of the folder it is held to, when it is held to one. */
	private readonly root: string | undefined;
	private readonly effort: ConversationEffort<ClaudeReasoningEffort>;
	// The SDK's own session, which its runs resume; not the consumer's `Session`.
	private providerSessionId?: string;
	private readonly session = newSession();
	private logger: ILogger;
	// Its session goes on from one run to the next, so two at once would fork it.
	private readonly runs = new OneRunAtATime();

	// `model` and `reasoningEffort` are untyped on purpose: this adapter is the one that knows
	// what Claude supports, so it validates them instead of trusting the caller.
	constructor({
		model,
		autoApprove = false,
		readOnly = false,
		reasoningEffort = 'high',
		effortByComplexity,
		logger,
	}: {
		model: string;
		autoApprove?: boolean;
		/** See `CreateAgentOptions.readOnly`. */
		readOnly?: boolean | { root: string };
		reasoningEffort?: string;
		/** See `CreateAgentOptions.effortByComplexity`. */
		effortByComplexity?: unknown;
		logger: ILogger;
	}) {
		if (!isOneOf(claudeModels, model)) {
			throw new InvalidAgentConfigError(
				`"${model}" is not a Claude model; expected one of: ${claudeModels.join(', ')}`,
			);
		}

		this.model = model;
		this.autoApprove = autoApprove;
		this.readOnly = readOnly !== false;
		this.root = typeof readOnly === 'object' ? readRoot(readOnly.root) : undefined;
		this.effort = new ConversationEffort({
			configured: supportedEffort(reasoningEffort),
			policy: effortByComplexity,
			check: supportedEffort,
		});
		this.logger = logger;
	}

	/** @throws {RunInProgressError} when another run on it is still working. */
	run(prompt: string, options: RunOptions): Promise<AgentResponse> {
		return this.runs.run(() => this.runAlone(prompt, options));
	}

	private async runAlone(prompt: string, options: RunOptions): Promise<AgentResponse> {
		const { signal, onProgress: callback = ignoreProgress } = options;
		const session = sessionOf(options) ?? this.session;
		signal.throwIfAborted();
		const complexity = complexityOf(options);
		const effort = this.effort.next(complexity);
		const start = Date.now();

		if (complexity) {
			treatErrors(
				() => {
					callback({ type: 'effort', effort, complexity });
				},
				classifyHostFailure,
				'Claude progress callback failed',
			);
		}
		// The callback may have cancelled the run: no turn starts, and the effort does not rise.
		signal.throwIfAborted();
		// Kept now, not once the run ends: Claude Code's session holds a turn that failed too.
		this.effort.keep(effort);
		let stream: Query;

		try {
			stream = query({
				prompt,
				options: {
					effort,
					model: claudeModelIds[this.model],
					cwd: process.cwd(),
					resume: this.providerSessionId,
					// Only the tools that read are offered, so no permission mode can let it write.
					...(this.readOnly ? { tools: [...readOnlyTools] } : {}),
					...(this.autoApprove
						? {
								permissionMode: 'bypassPermissions' as const,
								allowDangerouslySkipPermissions: true,
							}
						: {}),
					// Last, so `autoApprove` does not lift the limit.
					...(this.root === undefined ? {} : heldTo(this.root)),
				},
			});
		} catch (error) {
			throw classifyProviderFailure(error, 'Claude refused the request');
		}

		const closeStream = () => {
			stream.close();
		};
		signal.addEventListener('abort', closeStream, { once: true });

		try {
			return {
				...(await this.parseResponse(stream, signal, callback, start)),
				session: { ...session },
			};
		} finally {
			signal.removeEventListener('abort', closeStream);
		}
	}

	private async parseResponse(
		stream: Query,
		signal: AbortSignal,
		callback: Callback,
		start: number,
	): Promise<AgentResponse> {
		const lines: string[] = [];
		let resultMessage: SDKResultSuccess | undefined;
		const pendingTools = new Map<string, PendingTool>();

		// Once Claude sent an assistant message, the provider answered: a failure after that
		// without usage leaves the run's count unknown, unlike one that never got an answer.
		let answered = false;

		try {
			const messages = classifiedProviderStream(stream, 'Claude stream ended unexpectedly');

			for await (const message of messages) {
				this.providerSessionId ??= message.session_id;

				try {
					switch (message.type) {
						case 'assistant':
							answered = true;
							this.handleAssistantMessage(message, pendingTools, callback);
							break;
						case 'user':
							this.handleUserMessage(message, pendingTools, callback);
							break;
						case 'result':
							if (message.subtype === 'success' && message.is_error) {
								// The SDK reports some failures, such as an invalid key or no credit, as a
								// `success` whose result is the error's text: it is not an answer.
								throw failedTurn(message);
							} else if (message.subtype === 'success') {
								lines.push(message.result);
								resultMessage = message;
							} else {
								throw new RecoverableError('Claude sdk error', {
									cause: [message.stop_reason, message.terminal_reason, ...message.errors].join(
										',',
									),
									// A failed result still reports what the turn spent.
									tokens: toTokens(message.usage),
								});
							}
							break;
						case 'system':
							this.handleSystemMessage(message, callback);
							break;
						// Known messages with nothing to narrate or report.
						case 'stream_event':
						case 'tool_progress':
						case 'tool_use_summary':
						case 'auth_status':
						case 'rate_limit_event':
						case 'prompt_suggestion':
						case 'conversation_reset':
							break;
						default: {
							// `never` breaks the build when an SDK upgrade adds a message type; the
							// warning covers a CLI binary that is newer than the types.
							const unknownMessage: never = message;
							this.warn(unknownMessage, 'Unknown Claude message type');
						}
					}
				} catch (error) {
					throw classifyLocalFailure(error, 'Claude failed while mapping progress');
				}
			}

			signal.throwIfAborted();

			if (!resultMessage) {
				// The turn's work stands; only its accounting is missing.
				this.warn('Claude ended a turn without a result message; its usage is unknown');
			}
		} catch (error) {
			// A failed result reports the turn's usage itself.
			const reported =
				(error instanceof RecoverableError || error instanceof UnrecoverableError) &&
				error.tokens !== undefined;
			throw answered && !reported ? withSpentTokens(error, undefined, true) : error;
		}

		return {
			response: lines.join('\n'),
			tokens: resultMessage && toTokens(resultMessage.usage),
			// Measured here, like the other engines, so it exists even without a result message.
			duration: (Date.now() - start) / 1000,
		};
	}

	private handleSystemMessage(message: SDKSystemMessage, callback: Callback): void {
		switch (message.subtype) {
			case 'compact_boundary':
				emitProgress(callback, {
					type: 'compaction',
					by: 'provider',
					reason: 'threshold',
					contextTokens: message.compact_metadata.pre_tokens,
				});
				return;
			// Failures the SDK handled without failing the turn: only a warning makes them visible.
			// `session_writes_lost` is a full disk that lost transcript lines, which a retry that
			// resumes the session would miss.
			case 'api_retry':
			case 'model_refusal_fallback':
			case 'model_refusal_no_fallback':
			case 'permission_denied':
			case 'mirror_error':
			case 'session_writes_lost':
				this.warn(message, 'Claude reported a failure without failing the turn');
				return;
			// Known messages with nothing to narrate or report.
			case 'init':
			case 'status':
			case 'control_request_progress':
			case 'local_command_output':
			case 'hook_started':
			case 'hook_progress':
			case 'hook_response':
			case 'plugin_install':
			case 'task_notification':
			case 'task_started':
			case 'task_updated':
			case 'task_progress':
			case 'background_tasks_changed':
			case 'thinking_tokens':
			case 'session_state_changed':
			case 'worker_shutting_down':
			case 'commands_changed':
			case 'notification':
			case 'files_persisted':
			case 'memory_recall':
			case 'elicitation_complete':
			case 'informational':
				return;
			default: {
				const unknownMessage: never = message;
				this.warn(unknownMessage, 'Unknown Claude system message');
			}
		}
	}

	private handleAssistantMessage(
		message: SDKAssistantMessage,
		pendingTools: Map<string, PendingTool>,
		callback: Callback,
	): void {
		for (const block of message.message.content) {
			switch (block.type) {
				case 'text':
					emitProgress(callback, { type: 'agentMessage', message: block.text });
					break;
				case 'thinking':
					emitProgress(callback, { type: 'reasoning', message: block.thinking });
					break;
				case 'tool_use':
				case 'server_tool_use':
				case 'mcp_tool_use': {
					const input = asRecord(block.input);
					if (input) {
						pendingTools.set(block.id, {
							name: block.name === 'web_search' ? 'WebSearch' : block.name,
							input,
							...('server_name' in block && typeof block.server_name === 'string'
								? { server: block.server_name }
								: parseMcpServer(block.name)),
						});
					}
					break;
				}
				case 'web_search_tool_result':
				case 'web_fetch_tool_result':
				case 'advisor_tool_result':
				case 'code_execution_tool_result':
				case 'bash_code_execution_tool_result':
				case 'text_editor_code_execution_tool_result':
				case 'tool_search_tool_result':
				case 'mcp_tool_result':
					this.handleCompletedTool(block, pendingTools, callback);
					break;
				// Known blocks with nothing to narrate.
				case 'redacted_thinking':
				case 'container_upload':
				case 'compaction':
				case 'fallback':
					break;
				default: {
					const unknownBlock: never = block;
					this.warn(unknownBlock, 'Unknown Claude content block');
				}
			}
		}
	}

	private handleUserMessage(
		message: SDKUserMessage,
		pendingTools: Map<string, PendingTool>,
		callback: Callback,
	): void {
		if (!Array.isArray(message.message.content)) return;

		for (const block of message.message.content) {
			this.handleCompletedTool(block, pendingTools, callback, message.tool_use_result);
		}
	}

	private handleCompletedTool(
		block: unknown,
		pendingTools: Map<string, PendingTool>,
		callback: Callback,
		output?: unknown,
	): void {
		const id = toolResultId(block);
		if (!id) return;

		const tool = pendingTools.get(id);
		if (!tool) return;

		pendingTools.delete(id);
		const result = toolResultBlock(block);
		if (!result) return;

		const description = describeCompletedTool(
			id,
			tool,
			result,
			output ?? result.content,
			this.root ?? process.cwd(),
		);
		if (description) emitProgress(callback, description);
	}

	private warn(...args: unknown[]): void {
		treatErrors(
			() => {
				this.logger.warn(...args);
			},
			classifyHostFailure,
			'Claude logger failed while reporting progress',
		);
	}
}

function parseMcpServer(name: string): { server: string } | undefined {
	if (!name.startsWith('mcp__')) return undefined;

	const server = name.slice('mcp__'.length).split('__')[0];
	return server ? { server } : undefined;
}
