import { afterEach, describe, expect, it, vi } from 'vitest';
import { Spinner, formatSpinnerLine } from '../../spinner.ts';

describe('formatSpinnerLine', () => {
	it('does not truncate when the terminal width is unavailable', () => {
		expect(formatSpinnerLine('⠋', 'a long tool description', undefined)).toBe(
			'⠋ a long tool description',
		);
	});

	it('counts the icon and separating space within a narrow terminal width', () => {
		expect(formatSpinnerLine('⠋', 'abcdefgh', 5)).toBe('⠋ abc');
		expect(formatSpinnerLine('⠋', 'abcdefgh', 2)).toBe('⠋ ');
		expect(formatSpinnerLine('⠋', 'abcdefgh', 1)).toBe('⠋');
	});

	it('counts a wide character as the two cells it takes', () => {
		expect(formatSpinnerLine('⠋', '日本語の説明', 8)).toBe('⠋ 日本語');
		expect(formatSpinnerLine('⠋', '日本語の説明', 7)).toBe('⠋ 日本');
		expect(formatSpinnerLine('⠋', '🚀🚀 go', 6)).toBe('⠋ 🚀🚀');
	});

	it('handles the minimum widths and a spinner without a description', () => {
		expect(formatSpinnerLine('⠋', 'abcdefgh', 0)).toBe('');
		expect(formatSpinnerLine('⠋', undefined, 1)).toBe('⠋');
		expect(formatSpinnerLine('⠋', undefined, 0)).toBe('');
	});

	it('uses the current width for each frame calculation', () => {
		const description = 'a changing terminal width';

		expect(formatSpinnerLine('⠋', description, 30)).toBe('⠋ a changing terminal width');
		expect(formatSpinnerLine('⠋', description, 10)).toBe('⠋ a changi');
	});
});

describe('Spinner', () => {
	const { isTTY } = process.stdout;

	afterEach(() => {
		process.stdout.isTTY = isTTY;
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	function written(terminal: boolean): string {
		vi.useFakeTimers();
		process.stdout.isTTY = terminal;
		const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
		const spinner = new Spinner(['*']);

		spinner.startSpinner('reading');
		vi.advanceTimersByTime(200);
		spinner.stopSpinner();

		return write.mock.calls.map(([text]) => String(text)).join('');
	}

	it('draws its frames at a terminal', () => {
		expect(written(true)).toContain('* reading');
	});

	it('writes nothing when the output is redirected', () => {
		expect(written(false)).toBe('');
	});
});
