import { createSlice, type PayloadAction } from '@reduxjs/toolkit';
import type { VoiceQuotaSnapshot } from '../../core/api/voiceQuotaService';
import type { RootState } from '../store';

interface VoiceQuotaState {
    byUserId: Record<string, VoiceQuotaSnapshot | undefined>;
    hydratingByUserId: Record<string, boolean | undefined>;
    revisions: Record<string, number | undefined>;
}

const initialState: VoiceQuotaState = {
    byUserId: {},
    hydratingByUserId: {},
    revisions: {},
};

const voiceQuotaSlice = createSlice({
    name: 'voiceQuota',
    initialState,
    reducers: {
        setCachedVoiceQuota(state, action: PayloadAction<VoiceQuotaSnapshot>) {
            const { userId } = action.payload;
            state.byUserId[userId] = action.payload;
            state.revisions[userId] = (state.revisions[userId] ?? 0) + 1;
        },
        setServerVoiceQuota(state, action: PayloadAction<VoiceQuotaSnapshot>) {
            const { userId } = action.payload;
            state.byUserId[userId] = action.payload;
            state.revisions[userId] = (state.revisions[userId] ?? 0) + 1;
        },
        decrementVoiceQuotaOptimistically(
            state,
            action: PayloadAction<{ userId: string; at: number }>,
        ) {
            const { userId, at } = action.payload;
            const quota = state.byUserId[userId];
            if (
                !quota
                || Date.parse(quota.resetAt) <= at
                || quota.remaining <= 0
            ) return;

            state.byUserId[userId] = {
                ...quota,
                dailyCount: Math.min(quota.dailyCount + 1, quota.dailyLimit),
                remaining: Math.max(quota.remaining - 1, 0),
            };
            state.revisions[userId] = (state.revisions[userId] ?? 0) + 1;
        },
        setVoiceQuotaHydrating(
            state,
            action: PayloadAction<{ userId: string; hydrating: boolean }>,
        ) {
            state.hydratingByUserId[action.payload.userId] = action.payload.hydrating;
        },
    },
});

export const {
    decrementVoiceQuotaOptimistically,
    setCachedVoiceQuota,
    setServerVoiceQuota,
    setVoiceQuotaHydrating,
} = voiceQuotaSlice.actions;

export const selectVoiceQuota = (
    state: RootState,
    userId: string | null,
): VoiceQuotaSnapshot | null => userId ? state.voiceQuota.byUserId[userId] ?? null : null;

export const selectVoiceQuotaRevision = (
    state: RootState,
    userId: string,
): number => state.voiceQuota.revisions[userId] ?? 0;

export default voiceQuotaSlice.reducer;
