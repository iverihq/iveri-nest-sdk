import { describe, expect, it } from 'vitest';

import { requestLogLine } from './request-log-line.util.js';

const request = {
    id: 'r-1',
    method: 'GET',
    url: '/api/v1/messages/search?q=%2B995500000001&limit=20',
    query: { q: '+995500000001', limit: '20' },
    params: { token: 'aB3dE6gH9k' },
    headers: { host: 'localhost', referer: 'http://localhost/inbox?q=%2B995500000001' },
};

describe('requestLogLine', () => {
    it('says where a request went and nothing of its query, parameters or the page it came from', () => {
        expect(requestLogLine()(request)).toEqual({
            id: 'r-1',
            method: 'GET',
            url: '/api/v1/messages/search',
            headers: { host: 'localhost' },
        });
    });

    it('leaves the request it was given as it was', () => {
        const given = structuredClone(request);

        requestLogLine()(given);

        expect(given).toEqual(request);
    });

    it('hands a path without its query to the service that hides a token in it', () => {
        const line = requestLogLine({ path: (path) => path.replace(/\/stop\/[^/]+$/u, '/stop/:token') });

        expect(line({ url: '/public/stop/aB3dE6gH9k?number=1' })).toEqual({ url: '/public/stop/:token' });
    });

    it('adds nothing a request does not have', () => {
        expect(requestLogLine()({})).toEqual({});
    });
});
