/** `%`, `_` and `\` are pattern syntax, and a search for "100%" must not match everything. */
export const escapeLike = (text: string): string => text.replace(/[\\%_]/g, (character) => `\\${character}`);

/**
 * Text as a search compares it: lower case, whatever locale the database was created with.
 *
 * Without a collation of its own `lower()` follows the database, and one created with the `C` locale lowers only
 * a-z, as does `ILIKE`: a search for "выставка" then never finds "Выставка". ICU's root collation knows every script
 * and is in every Postgres built with ICU, the official images and managed services included.
 *
 * An index is used only by a query that writes the same expression, so both write it through this. `expression` is
 * only ever a literal from the codebase: a column, or the name of a bound parameter.
 */
export const foldedSql = (expression: string): string => `lower((${expression}) COLLATE "und-x-icu")`;

/**
 * `expression LIKE pattern`, ignoring case in every script: what a search over names, titles and messages writes in
 * place of `ILIKE`. Both arguments are SQL; the pattern is a bound parameter (`:term`, `$3`) whose text went
 * through {@link escapeLike}.
 */
export const foldedLikeSql = (expression: string, pattern: string): string =>
    `${foldedSql(expression)} LIKE ${foldedSql(pattern)} ESCAPE '\\'`;
