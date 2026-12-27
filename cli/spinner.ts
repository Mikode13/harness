import { clearLine, cursorTo } from 'node:readline';

// What a terminal shows in two cells: East Asian wide characters and emoji. Node exports no measure of
// its own, and counting one too many only cuts the line a little earlier.
const wideCharacter =
	/[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6\u{1f000}-\u{1faff}\u{20000}-\u{3fffd}]|\p{Emoji_Presentation}/u;

/**
 * One spinner frame, cut to the terminal's width: a longer one would wrap, and clearing the line
 * would leave its first part behind. An unknown width is left unbounded, since there is no safe
 * limit to apply.
 */
export function formatSpinnerLine(
	icon: string,
	description: string | undefined,
	columns: number | undefined,
): string {
	const line = description ? `${icon} ${description}` : icon;
	if (columns === undefined) return line;

	const width = Number.isFinite(columns) ? Math.max(0, Math.floor(columns)) : 0;
	let cells = 0;
	let shown = '';
	for (const character of line) {
		cells += wideCharacter.test(character) ? 2 : 1;
		if (cells > width) break;
		shown += character;
	}
	return shown;
}

/** Animates only at a terminal: a redirected output would keep every frame. */
export class Spinner {
	private spinnerFrames: string[];
	private spinnerFrame: number;
	private spinnerInterval: NodeJS.Timeout | undefined;
	private description: string | undefined;

	constructor(spinnerFrames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']) {
		this.spinnerFrames = spinnerFrames;
		this.spinnerFrame = 0;
	}

	/** Starts the spinner, or changes what a running one describes. */
	startSpinner(description?: string): void {
		if (!process.stdout.isTTY) return;
		this.description = description;
		this.spinnerInterval ??= setInterval(() => {
			cursorTo(process.stdout, 0);
			clearLine(process.stdout, 0);
			process.stdout.write(
				formatSpinnerLine(
					this.spinnerFrames[this.spinnerFrame % this.spinnerFrames.length] ?? '',
					this.description,
					process.stdout.columns,
				),
			);
			this.spinnerFrame++;
		}, 80);
	}

	stopSpinner(): void {
		if (!process.stdout.isTTY) return;
		clearInterval(this.spinnerInterval);
		this.spinnerInterval = undefined;
		this.description = undefined;
		cursorTo(process.stdout, 0);
		clearLine(process.stdout, 0);
	}
}
