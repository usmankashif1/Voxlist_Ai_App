import { getSupabaseClient } from '../auth/supabase';
import { getFunctionErrorMessage } from './edgeFunctionError';
import { invokeVoiceFunctionWithRetry } from './voiceFunctionRetry';

export type VoiceUsageReason =
    | 'daily_global'
    | 'daily_user'
    | 'per_minute'
    | 'reservation_expired'
    | 'authentication_required';

export interface VoiceUsageDecision {
    allowed: boolean;
    reason: VoiceUsageReason | null;
    reservationId: string | null;
    dailyCount: number;
    dailyLimit: number;
    minuteCount: number;
    minuteLimit: number;
    globalCount: number;
    globalLimit: number;
    resetAt: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

const isVoiceUsageReason = (value: unknown): value is VoiceUsageReason =>
    value === 'daily_global'
    || value === 'daily_user'
    || value === 'per_minute'
    || value === 'reservation_expired'
    || value === 'authentication_required';

const isUuid = (value: unknown): value is string =>
    typeof value === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);

const isVoiceUsageDecision = (value: unknown): value is VoiceUsageDecision =>
    isRecord(value)
    && typeof value.allowed === 'boolean'
    && (value.reason === null || isVoiceUsageReason(value.reason))
    && (value.reservationId === null || isUuid(value.reservationId))
    && typeof value.dailyCount === 'number'
    && Number.isInteger(value.dailyCount)
    && typeof value.dailyLimit === 'number'
    && Number.isInteger(value.dailyLimit)
    && typeof value.minuteCount === 'number'
    && Number.isInteger(value.minuteCount)
    && typeof value.minuteLimit === 'number'
    && Number.isInteger(value.minuteLimit)
    && typeof value.globalCount === 'number'
    && Number.isInteger(value.globalCount)
    && typeof value.globalLimit === 'number'
    && Number.isInteger(value.globalLimit)
    && typeof value.resetAt === 'string'
    && !Number.isNaN(Date.parse(value.resetAt))
    && (value.allowed
        ? isUuid(value.reservationId) && value.reason === null
        : value.reservationId === null && isVoiceUsageReason(value.reason));

export const reserveVoiceRequest = async (
    clientRequestId: string | null,
    onTiming?: (label: string) => void,
): Promise<VoiceUsageDecision> => {
    onTiming?.('reserveVoiceRequest ai-proxy call started');
    const { data, error } = await invokeVoiceFunctionWithRetry(
        () => getSupabaseClient().functions.invoke<unknown>(
            'ai-proxy',
            {
                body: {
                    action: 'reserve-voice-request',
                    ...(clientRequestId ? { clientRequestId } : {}),
                },
            },
        ),
    ).finally(() => {
        onTiming?.('reserveVoiceRequest ai-proxy call completed');
    });

    if (error) {
        throw new Error(await getFunctionErrorMessage(
            error,
            'Could not verify voice request limits.',
        ));
    }

    if (!isVoiceUsageDecision(data)) {
        console.error('Voice usage reservation returned an invalid response.', data);
        throw new Error('Could not verify voice request limits. Please try again shortly.');
    }

    return data;
};

export const isVoiceUsageLimitReason = (
    reason: VoiceUsageReason | null,
): reason is 'daily_global' | 'daily_user' | 'per_minute' =>
    reason === 'daily_global' || reason === 'daily_user' || reason === 'per_minute';

const formatLocalResetTime = (resetAt: string): string => {
    const resetDate = new Date(resetAt);
    if (Number.isNaN(resetDate.getTime())) return 'at the next UTC day boundary';

    return new Intl.DateTimeFormat(undefined, {
        weekday: 'long',
        hour: 'numeric',
        minute: '2-digit',
        timeZoneName: 'short',
    }).format(resetDate);
};

export const getVoiceUsageLimitNotice = (
    decision: VoiceUsageDecision,
): { title: string; message: string } => {
    switch (decision.reason) {
        case 'daily_global':
            return {
                title: "Today's voice limit is used",
                message: `${decision.globalCount}/${decision.globalLimit} requests used today across the app. Resets ${formatLocalResetTime(decision.resetAt)}.`,
            };
        case 'daily_user':
            return {
                title: "Today's voice limit is used",
                message: `${decision.dailyCount}/${decision.dailyLimit} requests used today. Resets ${formatLocalResetTime(decision.resetAt)}.`,
            };
        case 'per_minute':
            return {
                title: 'Please wait a moment',
                message: `${decision.minuteCount}/${decision.minuteLimit} requests used this minute. Try again in a minute.`,
            };
        default:
            throw new Error('A voice usage limit notice requires a denied decision.');
    }
};
