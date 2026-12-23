import OpenAI, { APIError } from 'openai';
import type { ReasoningEffort } from 'openai/resources/shared';
import type {
	ApplyPatchTool,
	FunctionTool,
	Response,
	ResponseApplyPatchToolCall,
	ResponseCompactionItemParam,
	ResponseInputItem,
	ResponseOutputItem,
	ResponseReasoningItem,
	ResponseUsage,
} from 'openai/resources/responses/responses';
import {
	InvalidAgentConfigError,
	RecoverableError,
	UnrecoverableError,
	withSpentTokens,
} from '#src/shared/domain/errors';
import {
	classifyHostFailure,
	classifyLocalFailure,
	classifyProviderFailure,
	describeFailure,
	treatErrors,
} from '#src/shared/domain/providerFailure';
import { isOneOf } from '#src/shared/domain/isOneOf';
import type { ILogger } from '#src/shared/domain/logger';
import type { Tokens } from '#src/shared/domain/tokens';
import { MaxContextError } from '../domain/errors.ts';
import type { LLMClient, LLMResponse, StopReason } from '../domain/llm.ts';
import { type Message, type MessagePart, sentContext } from '../domain/message.ts';
import { type NativeTool, nativeOf, type ToolDefinition } from '../domain/tool.ts';

// The SDK types `model` as a plain string, so this list is maintained by hand.
export const openAIModels = [
	'gpt-6.2-sol',
	'gpt-6-luna',
	'gpt-6-astra',
	'gpt-5.6-sol',
	'gpt-5.6-luna',
	'gpt-5.6-terra',
] as const;
export type OpenAIModel = (typeof openAIModels)[number];

// The efforts both the Responses API and Codex's model catalog list for the models above.
export const openAIReasoningEfforts = [
	'low',
	'medium',
	'high',
	'xhigh',
	'max',
] as const satisfies readonly NonNullable<ReasoningEffort>[];
export type OpenAIReasoningEffort = (typeof openAIReasoningEfforts)[number];

// The request itself is wrong or not allowed, so sending it again cannot succeed.
const unrecoverableStatuses = [400, 401, 403, 404, 422];

// Out of credit or over a spend limit. These arrive as a 429 like a rate limit, but the account
// stays blocked however often the request is sent.
const exhaustedQuotaCodes = [
	'insufficient_quota',
	'credit_balance_exhausted',
	'project_spend_limit_exceeded',
];

// The codes OpenAI gives a failed response that a new attempt can succeed past.
const transientResponseErrorCodes = ['server_error', 'rate_limit_exceeded'];

// This client's label on the reasoning items it keeps for replay; see `ProviderDataPart`.
const openAISource = 'openai';

// Marks a failed call's output, which would otherwise read the same as a successful one.
const failedToolPrefix = 'The tool call failed: ';

/**
 * OpenAI takes a flat list of items, so every part becomes its own, in order. Reasoning crosses
 * back only as the encrypted item this client kept, which OpenAI requires beside the tool calls
 * that followed it; a reasoning part is its summary, kept for narration. A call to the tool
 * offered as `apply_patch`, named `applyPatch` here, and its result go back as that tool's own
 * items.
 */
function toOpenAIItems(
	part: MessagePart,
	role: 'user' | 'assistant',
	applyPatch: string | undefined,
): ResponseInputItem[] {
	switch (part.type) {
		case 'text':
			return part.text ? [{ role, content: part.text }] : [];
		case 'toolCall':
			if (part.name === applyPatch) {
				return [
					{
						type: 'apply_patch_call',
						call_id: part.id,
						// Kept as OpenAI sent it: the conversation holds the operation unchanged.
						operation: part.input as ResponseApplyPatchToolCall['operation'],
						status: 'completed',
					},
				];
			}
			return [
				{
					type: 'function_call',
					call_id: part.id,
					name: part.name,
					// A string is arguments that did not parse, sent back as the model wrote them.
					arguments: typeof part.input === 'string' ? part.input : JSON.stringify(part.input),
				},
			];
		case 'toolResult':
			if (part.name === applyPatch) {
				return [
					{
						type: 'apply_patch_call_output',
						call_id: part.callId,
						status: part.isError ? 'failed' : 'completed',
						output: part.output,
					},
				];
			}
			return [
				{
					type: 'function_call_output',
					call_id: part.callId,
					// OpenAI has no error flag, so the text says it; the conversation keeps the output as it was.
					output: part.isError ? `${failedToolPrefix}${part.output}` : part.output,
				},
			];
		case 'providerData':
			// Another provider's item would be rejected; losing it only costs that provider's reasoning.
			return part.source === openAISource ? [part.data as ResponseReasoningItem] : [];
		case 'compaction':
			// Another provider's summary means nothing here; this client sends the turns it replaced.
			return part.source === openAISource ? [part.data as ResponseCompactionItemParam] : [];
		case 'reasoning':
			return [];
		case 'contextSummary':
			// Never sent: the agent sends the context derived from it.
			return [];
	}
}

function toOpenAIInput(message: Message, applyPatch: string | undefined): ResponseInputItem[] {
	// A tool message holds only results, which carry no role.
	const role = message.role === 'assistant' ? 'assistant' : 'user';
	return message.content.flatMap(part => toOpenAIItems(part, role, applyPatch));
}

/**
 * Strict: the API constrains the model to the schema, so its arguments always parse and match.
 * A schema outside what strict mode supports fails the request with a 400. The native
 * `apply_patch` has OpenAI's own schema.
 */
function toOpenAITool(definition: ToolDefinition): FunctionTool | ApplyPatchTool {
	const native = nativeOf(definition);
	if (native === 'applyPatch') return { type: 'apply_patch' };
	if (native !== undefined) {
		throw new InvalidAgentConfigError(`OpenAI has no native tool "${native}"`);
	}
	const { name, description, inputSchema } = definition;
	return { type: 'function', name, description, parameters: inputSchema, strict: true };
}

/** The name the tool offered as `apply_patch` has in the conversation, if one is offered. */
function applyPatchName(tools: ToolDefinition[]): string | undefined {
	return tools.find(tool => nativeOf(tool) === 'applyPatch')?.name;
}

/**
 * Strict mode makes arguments that do not parse rare: a response cut short mid-call ends as
 * `truncated` before any tool runs. Should one arrive, the tool gets the raw string and its
 * rejection lets the model correct itself, instead of the run failing.
 */
function parseArguments(serialized: string): unknown {
	try {
		return JSON.parse(serialized);
	} catch {
		return serialized;
	}
}

function describeItem(
	item: ResponseOutputItem,
	logger: ILogger,
	applyPatch: string | undefined,
): MessagePart[] {
	switch (item.type) {
		case 'message':
			// A refusal is not an answer: it only sets the stop reason.
			return item.content.flatMap(content =>
				content.type === 'output_text' ? [{ type: 'text' as const, text: content.text }] : [],
			);
		case 'reasoning': {
			// The summary is the readable part; the encrypted item is what OpenAI reads back.
			const text = item.summary.map(summary => summary.text).join('\n');
			const parts: MessagePart[] = text ? [{ type: 'reasoning', text }] : [];
			// Without its encrypted content the item cannot be replayed: OpenAI stores nothing.
			if (item.encrypted_content) {
				const encrypted: ResponseReasoningItem = {
					type: 'reasoning',
					id: item.id,
					summary: item.summary,
					encrypted_content: item.encrypted_content,
				};
				parts.push({ type: 'providerData', source: openAISource, data: encrypted });
			}
			return parts;
		}
		case 'compaction': {
			// Encrypted: OpenAI's summary of the context before it, which it alone reads back.
			const compaction: ResponseCompactionItemParam = {
				type: 'compaction',
				id: item.id,
				encrypted_content: item.encrypted_content,
			};
			return [{ type: 'compaction', source: openAISource, data: compaction }];
		}
		case 'function_call':
			return [
				{
					type: 'toolCall',
					id: item.call_id,
					name: item.name,
					input: parseArguments(item.arguments),
				},
			];
		case 'apply_patch_call':
			// Only when `apply_patch` was offered; otherwise it is unexpected, as below.
			if (applyPatch !== undefined) {
				return [{ type: 'toolCall', id: item.call_id, name: applyPatch, input: item.operation }];
			}
			return unmapped(item, logger);
		default:
			return unmapped(item, logger);
	}
}

/** An item this client does not map, which it reports and leaves out. */
function unmapped(item: ResponseOutputItem, logger: ILogger): MessagePart[] {
	// No other built-in tool is offered, so any other item is output this client does not expect.
	treatErrors(
		() => {
			logger.warn(item, 'OpenAI returned an output item the client does not map');
		},
		classifyHostFailure,
		'OpenAI client logger failed while mapping a response',
	);
	return [];
}

// The threshold that compacts a context now: far below what any of its models holds, so a
// context that no longer fits has long passed it.
const compactNowAt = 50_000;

function toStopReason(response: Response): StopReason {
	if (response.status === 'incomplete') {
		return response.incomplete_details?.reason === 'content_filter' ? 'refused' : 'truncated';
	}
	if (response.status !== 'completed') {
		const cause =
			response.error?.message ??
			`The response ended with status "${response.status ?? 'unknown'}".`;
		// The same failure is retried when it arrives as an SDK error, so it must be here too.
		if (response.error && transientResponseErrorCodes.includes(response.error.code)) {
			throw new RecoverableError('The OpenAI response failed', { cause });
		}
		throw new UnrecoverableError('The OpenAI response did not complete', { cause });
	}

	const refused = response.output.some(
		item => item.type === 'message' && item.content.some(content => content.type === 'refusal'),
	);
	return refused ? 'refused' : 'completed';
}

/** OpenAI counts both cache reads and cache writes inside `input_tokens`. */
function toTokens(usage: ResponseUsage | undefined, logger: ILogger): Tokens | undefined {
	if (!usage) {
		// Zeros would report a call that may have been billed as free.
		treatErrors(
			() => {
				logger.warn('OpenAI returned a response without usage; it cannot be accounted for');
			},
			classifyHostFailure,
			'OpenAI client logger failed while reading usage',
		);
		return undefined;
	}

	const { cached_tokens, cache_write_tokens } = usage.input_tokens_details;
	return {
		inputTokens: usage.input_tokens - cached_tokens - cache_write_tokens,
		readCacheTokens: cached_tokens,
		writtenCacheTokens: cache_write_tokens,
		outputTokens: usage.output_tokens,
	};
}

function toLLMResponse(
	response: Response,
	logger: ILogger,
	applyPatch: string | undefined,
): LLMResponse {
	let usage: Tokens | undefined;

	try {
		// Inside the try: it warns when the usage is missing, and that warning can throw too.
		usage = toTokens(response.usage, logger);
		return {
			message: {
				role: 'assistant',
				content: response.output.flatMap(item => describeItem(item, logger, applyPatch)),
			},
			usage,
			stopReason: toStopReason(response),
			// OpenAI reports the call that compacted with its whole input, the context before it.
			...(response.usage && response.output.some(item => item.type === 'compaction')
				? { compactedContextTokens: response.usage.input_tokens }
				: {}),
		};
	} catch (error) {
		// The call was billed whether the response failed or a logger did while mapping it, and
		// an answer without usage leaves the run's count unknown.
		throw withSpentTokens(error, usage, !response.usage);
	}
}

function classifyOpenAIFailure(error: unknown): Error {
	if (error instanceof APIError) {
		if (error.code === 'context_length_exceeded') {
			return new MaxContextError('The context no longer fits the OpenAI model', {
				cause: describeFailure(error),
			});
		}
		if (
			exhaustedQuotaCodes.some(code => code === error.code) ||
			unrecoverableStatuses.some(status => status === error.status)
		) {
			return new UnrecoverableError('OpenAI rejected the request', {
				cause: describeFailure(error),
			});
		}
	}

	return classifyProviderFailure(error, 'The OpenAI request failed');
}

/**
 * A stateless `LLMClient` on the OpenAI Responses API. With `store: false` OpenAI keeps
 * nothing between calls, so every call carries the whole context: the conversation is
 * MiKode's, not the provider's.
 */
export class OpenAILLMClient implements LLMClient {
	private readonly client: OpenAI;
	private readonly model: OpenAIModel;
	readonly reasoningEffort: OpenAIReasoningEffort;
	readonly systemPrompt: string;
	readonly providerDataSource = openAISource;
	private readonly logger: ILogger;

	// `model` and `reasoningEffort` are untyped on purpose: this adapter is the one that knows
	// what OpenAI supports.
	constructor({
		model,
		reasoningEffort = 'high',
		systemPrompt,
		logger,
	}: {
		model: string;
		reasoningEffort?: string;
		systemPrompt: string;
		logger: ILogger;
	}) {
		if (!isOneOf(openAIModels, model)) {
			throw new InvalidAgentConfigError(
				`"${model}" is not an OpenAI model; expected one of: ${openAIModels.join(', ')}`,
			);
		}
		const effort = this.checkEffort(reasoningEffort);
		try {
			// The SDK's default retries stay on: they back off and honour `Retry-After`, which
			// `RetryingAgent` does not. See "The provider SDKs keep their transport retries" in decisions.md.
			this.client = new OpenAI();
		} catch (error) {
			// A missing API key, for example: building the client again cannot fix it.
			throw new UnrecoverableError('The OpenAI client could not be set up', {
				cause: describeFailure(error),
			});
		}

		this.model = model;
		this.reasoningEffort = effort;
		this.systemPrompt = systemPrompt;
		this.logger = logger;
	}

	checkEffort(effort: string): OpenAIReasoningEffort {
		if (!isOneOf(openAIReasoningEfforts, effort)) {
			throw new InvalidAgentConfigError(
				`"${effort}" is not an OpenAI reasoning effort; expected one of: ${openAIReasoningEfforts.join(', ')}`,
			);
		}
		return effort;
	}

	supportsNative(tool: NativeTool): boolean {
		return tool === 'applyPatch';
	}

	checkCompactAt(compactAt: number): void {
		if (!(Number.isInteger(compactAt) && compactAt > 0)) {
			throw new InvalidAgentConfigError(
				`compactAt must be a positive whole number of tokens, not ${String(compactAt)}`,
			);
		}
	}

	async send(
		{ context, tools, compactAt, reasoningEffort }: Parameters<LLMClient['send']>[0],
		signal: AbortSignal,
	): Promise<LLMResponse> {
		const effort =
			reasoningEffort === undefined ? this.reasoningEffort : this.checkEffort(reasoningEffort);
		const threshold = compactAt === 'now' ? compactNowAt : compactAt;
		let response: Response;
		const applyPatch = applyPatchName(tools);

		try {
			response = await this.client.responses.create(
				{
					model: this.model,
					instructions: this.systemPrompt,
					// The latest compaction carries everything before it, which OpenAI would only ignore.
					input: sentContext(context, openAISource).flatMap(message =>
						toOpenAIInput(message, applyPatch),
					),
					// Left out when empty, so a request without tools stays as it always was.
					...(tools.length > 0 && { tools: tools.map(toOpenAITool) }),
					// OpenAI compacts inside the call that passes it, and answers with the compaction first.
					...(threshold !== undefined && {
						context_management: [{ type: 'compaction', compact_threshold: threshold }],
					}),
					store: false,
					reasoning: { effort, summary: 'concise' },
					// With `store: false` this is the only way to send the reasoning back.
					include: ['reasoning.encrypted_content'],
				},
				{ signal },
			);
		} catch (error) {
			// The SDK's abort error is named 'Error', so it would pass for a provider failure.
			signal.throwIfAborted();
			throw classifyOpenAIFailure(error);
		}

		return treatErrors(
			() => toLLMResponse(response, this.logger, applyPatch),
			classifyLocalFailure,
			'OpenAI response mapping failed',
		);
	}
}
