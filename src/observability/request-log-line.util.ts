/** What of a request pino-http's own serializer hands on. Whatever else it holds stays as it was. */
export interface LoggedRequest {
    url?: string;
    query?: unknown;
    params?: unknown;
    headers?: Record<string, unknown>;
}

export interface RequestLogLineOptions {
    /** Rewrites the path, already without its query, where a path itself holds a secret such as a link's token. */
    path?: (path: string) => string;
}

/**
 * pino-http's `req` serializer: a request line says where a request went, and never what somebody searched for.
 *
 * Left out are the query, the matched parameters (they repeat what `path` may just have hidden) and the `referer`, which is
 * the address of a page and so may hold the same query. pino-http writes all of them by default.
 */
export const requestLogLine =
    ({ path }: RequestLogLineOptions = {}) =>
    <T extends LoggedRequest>(request: T): Omit<T, 'query' | 'params'> => {
        const { query: _query, params: _params, ...rest } = request;
        const line: LoggedRequest = rest;

        if (request.url !== undefined) {
            const [withoutQuery = ''] = request.url.split('?', 1);
            line.url = path === undefined ? withoutQuery : path(withoutQuery);
        }

        if (request.headers !== undefined) {
            const { referer: _referer, ...headers } = request.headers;
            line.headers = headers;
        }

        return rest;
    };
