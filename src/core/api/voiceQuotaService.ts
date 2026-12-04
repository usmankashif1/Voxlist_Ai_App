import * as SecureStore from 'expo-secure-store';
import { getSupabaseClient } from '../auth/supabase';

const VOICE_QUOTA_STORAGE_PREFIX = 'voxlist-voice-quota-v1.';
const UUID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
let hasLoggedStorageFailure = false;

const logStorageFailureOnce = (operation: string, error: unknown): void => {
    if (hasLoggedStorageFailure) return;
    hasLoggedStorageFailure = true;
    console.error(`[Voice quota] SecureStore ${operation} failed.`, error);
};

export const getVoiceQuotaStorageKey = (userId: string): string => {
    if (!UUID_PATTERN.test(userId)) {
        throw new Error('A voice quota cache key requires a UUID user ID.');
    }
    return `${VOICE_QUOTA_STORAGE_PREFIX}${userId}`;
};

export interface VoiceQuotaSnapshot {
    userId: string;
    dailyCount: number;
    dailyLimit: number;
    remaining: number;
    resetAt: string;
    fetchedAt: number;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

const isQuotaValues = (
    value: unknown,
): value is Omit<VoiceQuotaSnapshot, 'userId' | 'fetchedAt'> =>
    isRecord(value)
    && typeof value.dailyCount === 'number'
    && Number.isInteger(value.dailyCount)
    && value.dailyCount >= 0
    && typeof value.dailyLimit === 'number'
    && Number.isInteger(value.dailyLimit)
    && value.dailyLimit >= 0
    && typeof value.remaining === 'number'
    && Number.isInteger(value.remaining)
    && value.remaining >= 0
    && value.remaining <= value.dailyLimit
    && typeof value.resetAt === 'string'
    && !Number.isNaN(Date.parse(value.resetAt));

const isStoredQuota = (value: unknown): value is VoiceQuotaSnapshot =>
    isRecord(value)
    && typeof value.userId === 'string'
    && typeof value.fetchedAt === 'number'
    && isQuotaValues(value);

export const readVoiceQuotaCache = async (
    userId: string,
): Promise<VoiceQuotaSnapshot | null> => {
    let serialized: string | null;
    try {
        serialized = await SecureStore.getItemAsync(getVoiceQuotaStorageKey(userId));
    } catch (error) {
        logStorageFailureOnce('read', error);
        return null;
    }
    if (!serialized) return null;

    try {
        const value: unknown = JSON.parse(serialized);
        if (!isStoredQuota(value) || value.userId !== userId) {
            logStorageFailureOnce('cache validation', new Error('Invalid cached quota data.'));
            return null;
        }
        return value;
    } catch (error) {
        logStorageFailureOnce('cache parsing', error);
        return null;
    }
};

export const persistVoiceQuota = (
    quota: VoiceQuotaSnapshot,
): Promise<void> => {
    try {
        const key = getVoiceQuotaStorageKey(quota.userId);
        const serialized = JSON.stringify(quota);
        void SecureStore.setItemAsync(key, serialized).catch(error => {
            logStorageFailureOnce('write', error);
        });
    } catch (error) {
        logStorageFailureOnce('write', error);
    }
    return Promise.resolve();
};

export const fetchVoiceQuota = async (
    userId: string,
): Promise<VoiceQuotaSnapshot> => {
    const { data, error } = await getSupabaseClient().rpc('get_ai_voice_quota');
    if (error) throw error;
    if (!isQuotaValues(data)) {
        console.error('[Voice quota] The quota RPC returned an invalid response.', data);
        throw new Error('The voice quota response was invalid.');
    }

    return {
        userId,
        dailyCount: data.dailyCount,
        dailyLimit: data.dailyLimit,
        remaining: data.remaining,
        resetAt: data.resetAt,
        fetchedAt: Date.now(),
    };
};
