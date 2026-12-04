import { FunctionsFetchError } from '@supabase/supabase-js';

const RETRY_DELAY_MS = 1000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null;

const containsFunctionsFetchError = (result: unknown): boolean =>
    isRecord(result) && result.error instanceof FunctionsFetchError;

export const invokeVoiceFunctionWithRetry = async <T>(
    invoke: () => Promise<T>,
    signal?: AbortSignal,
): Promise<T> => {
    const firstResult = await invoke();
    if (!containsFunctionsFetchError(firstResult) || signal?.aborted) return firstResult;

    console.warn('[Voice] Supabase network request failed; retrying once.');
    await new Promise(resolve => setTimeout(resolve, RETRY_DELAY_MS));
    if (signal?.aborted) return firstResult;

    return invoke();
};
