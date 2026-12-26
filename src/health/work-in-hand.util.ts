/** Per process, as the stop is: a processor deep in a service needs no access to the module that waits for it. */
const inHand = new Set<Promise<unknown>>();

/**
 * Makes a stop of the server wait for this piece of work, while the database and Redis are still open.
 *
 * For work that would be done twice if the process ended before its result was written down, such as a message handed to
 * a provider. It has to be short: the wait ends with the server's own limit, `stopLimitMs`. Work that failed counts as
 * finished; whoever started it handles the failure.
 *
 * Tell the work to end early as well (`onModuleDestroy`): this only waits.
 */
export const finishBeforeStop = (work: Promise<unknown>): void => {
    const settled = work.then(
        () => undefined,
        () => undefined,
    );

    inHand.add(settled);
    void settled.then(() => inHand.delete(settled));
};

/** Whether everything in hand ended within the limit. Work begun during the wait is waited for as well. */
export const workInHandEnded = async (limitMs: number): Promise<boolean> => {
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), limitMs);
    });
    const ended = async (): Promise<true> => {
        while (inHand.size > 0) await Promise.all(inHand);

        return true;
    };

    try {
        return await Promise.race([ended(), limit]);
    } finally {
        clearTimeout(timer);
    }
};
