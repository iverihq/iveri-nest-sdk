import type { Nullable } from '@iveri/contracts';

/**
 * The row a cursor points at: a timestamp plus the id that breaks ties on it.
 *
 * `timestamp` is the column **as Postgres printed it**, from `created_at::text`. A `Date` holds milliseconds and the
 * column holds microseconds, so a cursor built from one would skip every row written in the same millisecond as the last
 * one on the page, and rows written together share one `now()`.
 *
 * `id` is a plain `string`, not `UUID`. A decoded cursor is caller-supplied input that has not been proven to be a UUID,
 * and typing it as one would launder that assumption through the type system into a query parameter. It is only ever
 * compared, never trusted.
 */
export interface CursorPosition {
    timestamp: string;
    id: string;
}

/** Separator between the two halves. A timestamp and a UUID both contain `-`, neither contains `|`. */
const CURSOR_SEPARATOR = '|';

/** What Postgres prints, and the ISO form that cursors carried before, which an open tab may still hold. */
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}(:?\d{2})?)$/;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Encodes a keyset cursor.
 *
 * base64url rather than the raw pair, purely so it *looks* opaque: the contract says callers pass it back verbatim and
 * never parse it. It is obfuscation, not protection — the values are the caller's own rows.
 */
export const encodeCursor = (position: CursorPosition): string =>
    Buffer.from(`${position.timestamp}${CURSOR_SEPARATOR}${position.id}`, 'utf8').toString('base64url');

/**
 * Decodes a cursor, or returns `null` when it is not one.
 *
 * Returns rather than throws: a cursor arrives from a URL a user can edit, a stale bookmark, or a truncated copy-paste.
 */
export const decodeCursor = (cursor: string): Nullable<CursorPosition> => {
    const decoded = Buffer.from(cursor, 'base64url').toString('utf8');
    const separatorIndex = decoded.indexOf(CURSOR_SEPARATOR);

    if (separatorIndex < 0) return null;

    const timestamp = decoded.slice(0, separatorIndex);
    const id = decoded.slice(separatorIndex + 1);

    // The shape alone lets a thirteenth month through, which Postgres would refuse with an error.
    const isTimestamp = TIMESTAMP.test(timestamp) && !Number.isNaN(Date.parse(timestamp));

    return isTimestamp && UUID.test(id) ? { timestamp, id } : null;
};
