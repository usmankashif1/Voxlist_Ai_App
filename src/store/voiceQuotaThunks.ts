import type { AppDispatch, RootState } from './store';
import {
    selectVoiceQuotaRevision,
    setCachedVoiceQuota,
    setServerVoiceQuota,
    setVoiceQuotaHydrating,
} from './slices/voiceQuotaSlice';
import {
    fetchVoiceQuota,
    persistVoiceQuota,
    readVoiceQuotaCache,
    type VoiceQuotaSnapshot,
} from '../core/api/voiceQuotaService';

const REFRESH_THROTTLE_MS = 3 * 60 * 1000;
const refreshInFlight = new Map<string, Promise<VoiceQuotaSnapshot | null>>();
const lastSuccessfulRefresh = new Map<string, number>();

export const markVoiceQuotaServerUpdated = (userId: string): void => {
    lastSuccessfulRefresh.set(userId, Date.now());
};

const persistCurrentQuota = (userId: string) => async (
    _dispatch: AppDispatch,
    getState: () => RootState,
): Promise<void> => {
    const quota = getState().voiceQuota.byUserId[userId];
    if (quota) await persistVoiceQuota(quota);
};

const storeServerQuota = (quota: VoiceQuotaSnapshot) => async (
    dispatch: AppDispatch,
): Promise<void> => {
    dispatch(setServerVoiceQuota(quota));
    try {
        await persistVoiceQuota(quota);
    } catch (error) {
        console.error('[Voice quota] Could not persist the server quota.', error);
    }
};

export const hydrateVoiceQuota = (userId: string) => async (
    dispatch: AppDispatch,
    getState: () => RootState,
): Promise<void> => {
    const startedAt = Date.now();
    const revision = selectVoiceQuotaRevision(getState(), userId);
    dispatch(setVoiceQuotaHydrating({ userId, hydrating: true }));
    console.log('[VOICE_TIMING] quota hydration started');

    try {
        const cached = await readVoiceQuotaCache(userId);
        if (
            cached
            && !refreshInFlight.has(userId)
            && selectVoiceQuotaRevision(getState(), userId) === revision
        ) {
            dispatch(setCachedVoiceQuota(cached));
        }
    } catch (error) {
        console.error('[Voice quota] Could not hydrate the local quota cache.', error);
    } finally {
        dispatch(setVoiceQuotaHydrating({ userId, hydrating: false }));
        console.log(`[VOICE_TIMING] quota hydration completed in ${Date.now() - startedAt}ms`);
    }
};

export const refreshVoiceQuota = (
    userId: string,
    force = false,
) => async (
    dispatch: AppDispatch,
    getState: () => RootState,
): Promise<VoiceQuotaSnapshot | null> => {
    const pending = refreshInFlight.get(userId);
    if (pending) return pending;

    const lastRefreshAt = lastSuccessfulRefresh.get(userId) ?? 0;
    if (!force && Date.now() - lastRefreshAt < REFRESH_THROTTLE_MS) return null;

    const refresh = (async () => {
        const revision = selectVoiceQuotaRevision(getState(), userId);
        const delays = [1000, 2500];

        for (let attempt = 0; attempt <= delays.length; attempt += 1) {
            try {
                const quota = await fetchVoiceQuota(userId);
                if (selectVoiceQuotaRevision(getState(), userId) !== revision) return null;
                await dispatch(storeServerQuota(quota));
                lastSuccessfulRefresh.set(userId, Date.now());
                return quota;
            } catch (error) {
                if (attempt === delays.length) {
                    console.error('[Voice quota] Background refresh failed after retries.', error);
                    return null;
                }
                await new Promise(resolve => setTimeout(resolve, delays[attempt]));
            }
        }
        return null;
    })();

    refreshInFlight.set(userId, refresh);
    try {
        return await refresh;
    } finally {
        if (refreshInFlight.get(userId) === refresh) refreshInFlight.delete(userId);
    }
};

export const fetchVoiceQuotaForTap = (
    userId: string,
    timeoutMs?: number,
) => async (
    dispatch: AppDispatch,
    getState: () => RootState,
): Promise<VoiceQuotaSnapshot> => {
    let request = refreshInFlight.get(userId);
    if (!request) {
        const revision = selectVoiceQuotaRevision(getState(), userId);
        const directRequest = (async (): Promise<VoiceQuotaSnapshot | null> => {
            const quota = await fetchVoiceQuota(userId);
            if (selectVoiceQuotaRevision(getState(), userId) === revision) {
                await dispatch(storeServerQuota(quota));
                lastSuccessfulRefresh.set(userId, Date.now());
            }
            return quota;
        })();
        request = directRequest;
        refreshInFlight.set(userId, directRequest);
        const clearRequest = () => {
            if (refreshInFlight.get(userId) === directRequest) {
                refreshInFlight.delete(userId);
            }
        };
        void directRequest.then(clearRequest, clearRequest);
    }

    const sharedRequest = request.then(quota => {
        if (!quota) throw new Error('The in-flight quota refresh did not succeed.');
        return quota;
    });
    let timeout: ReturnType<typeof setTimeout> | null = null;

    if (timeoutMs === undefined) return sharedRequest;

    const timeoutRequest = new Promise<VoiceQuotaSnapshot>((_resolve, reject) => {
        timeout = setTimeout(
            () => reject(new Error('Voice quota refresh timed out.')),
            timeoutMs,
        );
    });

    try {
        return await Promise.race([sharedRequest, timeoutRequest]);
    } finally {
        if (timeout) clearTimeout(timeout);
    }
};

export const persistVoiceQuotaCache = (userId: string) => async (
    dispatch: AppDispatch,
    getState: () => RootState,
): Promise<void> => {
    try {
        await dispatch(persistCurrentQuota(userId));
    } catch (error) {
        console.error('[Voice quota] Could not persist the optimistic quota.', error);
    }
};
