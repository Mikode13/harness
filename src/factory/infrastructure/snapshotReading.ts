import type { z } from 'zod';
import { InvalidSnapshotError, UnsupportedSnapshotVersionError } from '#src/agent/domain/snapshot';
import type { Session } from '#src/shared/domain/session';

/** A kind of snapshot, as its reader checks it and its errors name it. */
export interface SnapshotKind {
	/** What the errors call it, such as `conversation`. */
	name: string;
	/** What it is a snapshot of, such as `an agent's conversation`. */
	of: string;
	format: string;
	/** The versions this release restores. */
	versions: readonly number[];
}

export function invalidSnapshot({ name }: SnapshotKind, cause: string): InvalidSnapshotError {
	return new InvalidSnapshotError(`The ${name} snapshot cannot be restored`, { cause });
}

/**
 * `value` as an object of `kind`'s format, in a version this release restores. The rest of it is
 * not checked.
 *
 * @throws {UnsupportedSnapshotVersionError} for a snapshot of another version.
 * @throws {InvalidSnapshotError} for anything else.
 */
export function readEnvelope(value: unknown, kind: SnapshotKind): Record<string, unknown> {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		throw invalidSnapshot(kind, 'It is not an object.');
	}
	const snapshot = value as Record<string, unknown>;
	const { format, version } = snapshot;
	if (format !== kind.format) {
		throw invalidSnapshot(
			kind,
			`Its format is ${describe(format)}, not "${kind.format}": it is not a snapshot of ${kind.of}.`,
		);
	}
	// A version that is no whole number is no version a release could have written.
	if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
		throw invalidSnapshot(kind, `Its version is ${describe(version)}, not a version number.`);
	}
	if (!kind.versions.includes(version)) {
		throw new UnsupportedSnapshotVersionError(
			`The ${kind.name} snapshot is of a version this release cannot restore`,
			{
				cause: `Its version is ${describe(version)}; this release restores version ${kind.versions.join(', ')}. A later release of the harness may restore it.`,
				version,
			},
		);
	}
	return snapshot;
}

/**
 * `value`, checked whole by `schema`, as storage gives it back: a key whose value is `undefined`
 * is gone, as JSON drops it. It is that JSON, not what the schema parsed: every key was checked,
 * and its keys keep their order.
 *
 * @throws {InvalidSnapshotError} for a value JSON cannot hold, or one `schema` rejects.
 */
export function readContent<Schema extends z.ZodType>(
	value: unknown,
	schema: Schema,
	kind: SnapshotKind,
): z.infer<Schema> {
	let json: unknown;
	try {
		json = JSON.parse(JSON.stringify(value));
	} catch (error) {
		throw invalidSnapshot(
			kind,
			`It is not plain JSON: ${error instanceof Error ? error.message : String(error)}.`,
		);
	}
	const parsed = schema.safeParse(json);
	if (!parsed.success) {
		throw invalidSnapshot(
			kind,
			parsed.error.issues
				.slice(0, 5)
				.map(issue => `${issue.path.map(String).join('.') || 'the snapshot'}: ${issue.message}`)
				.join('; '),
		);
	}
	return json as z.infer<Schema>;
}

/**
 * What `read` reads from a part of a snapshot, such as one agent's conversation, whose failure
 * keeps its class and names the part, as in `The planner's conversation: …`.
 */
export function readPart<Part>(name: string, read: () => Part): Part {
	try {
		return read();
	} catch (error) {
		if (!(error instanceof InvalidSnapshotError)) throw error;
		const cause = `${name}: ${error.cause}`;
		throw error instanceof UnsupportedSnapshotVersionError
			? new UnsupportedSnapshotVersionError(error.message, { cause, version: error.version })
			: new InvalidSnapshotError(error.message, { cause });
	}
}

/** A blank name is none, as `RunOptions.session` takes it. */
export function readSessionName({ id, name }: { id: string; name?: string | undefined }): Session {
	return name === undefined || name.trim() === '' ? { id } : { id, name };
}

/** `value` as an error names it. One JSON cannot hold, such as a BigInt or a cycle, by its type. */
export function describe(value: unknown): string {
	if (value === undefined) return 'missing';
	// A function or a symbol gives no JSON, without throwing.
	if (typeof value === 'function' || typeof value === 'symbol') return `a ${typeof value}`;
	try {
		return JSON.stringify(value);
	} catch {
		return `a ${typeof value} JSON cannot hold`;
	}
}
