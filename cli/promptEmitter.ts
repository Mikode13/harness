export interface IPromptEmitter {
	/**
	 * Whether a person answers, with both the input and the output at a terminal. Piped input is
	 * not one: its lines were written before any question was asked. Missing counts as not interactive.
	 */
	readonly interactive?: boolean;
	emit(prompt: string, signal: AbortSignal): Promise<string>;
	close(): void;
}
