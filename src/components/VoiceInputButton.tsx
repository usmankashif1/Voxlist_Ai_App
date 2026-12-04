import React, {
    forwardRef,
    useCallback,
    useEffect,
    useImperativeHandle,
    useRef,
    useState,
} from 'react';
import { Platform, StyleSheet, View } from 'react-native';
import {
    AudioModule,
    RecordingPresets,
    setAudioModeAsync,
    useAudioRecorder,
    type RecordingStatus,
} from 'expo-audio';
import { File } from 'expo-file-system';
import { transcribeAudioWithGroq } from '../core/api/groqVoiceService';
import type { VoiceUsageDecision } from '../core/api/voiceUsageService';
import { requestMicrophonePermission } from '../core/permissions/permissionService';
import { taskTheme } from '../core/theme/taskTheme';
import AppButton from './AppButton';
import AppText from './AppText';

export interface VoiceInputHandle {
    cancel: () => Promise<void>;
    prepareRecorderEarly: (trigger: VoiceWarmupTrigger) => Promise<boolean>;
    releasePreparedRecorder: () => Promise<void>;
}

export type VoiceWarmupTrigger = 'focus' | 'app active' | 'tap' | 'recording ended';

interface VoiceInputProps {
    onVoiceTiming: (label: string) => void;
    onPrepareVoiceAttempt: () => Promise<string | null>;
    onStartVoiceReservation: (requestId: string) => Promise<VoiceUsageDecision>;
    onEnsureVoiceReservation: (requestId: string) => Promise<VoiceUsageDecision>;
    onReservationDenied: (decision: VoiceUsageDecision) => void;
    onTranscriptionComplete: (
        text: string,
        signal: AbortSignal,
        reservationId: string,
    ) => void | Promise<void>;
    onError: (message: string) => void;
    onProcessingChange: (processing: boolean) => void;
    onRecordingChange?: (recording: boolean) => void;
    onStartingChange?: (starting: boolean) => void;
    onRecorderInvalidated?: () => void;
    autoStart?: boolean;
    autoStartAttempt?: number;
    hideIdleButton?: boolean;
    disabled: boolean;
}

export const VoiceInputButton = forwardRef<VoiceInputHandle, VoiceInputProps>(({
    onVoiceTiming,
    onTranscriptionComplete,
    onPrepareVoiceAttempt,
    onStartVoiceReservation,
    onEnsureVoiceReservation,
    onReservationDenied,
    onError,
    onProcessingChange,
    onRecordingChange,
    onStartingChange,
    onRecorderInvalidated,
    autoStart = false,
    autoStartAttempt = 0,
    hideIdleButton = false,
    disabled,
}: VoiceInputProps, ref) => {
    const cancelled = useRef(false);
    const recording = useRef(false);
    const starting = useRef(false);
    const prepared = useRef(false);
    const preparedAt = useRef<number | null>(null);
    const preparePromise = useRef<Promise<boolean> | null>(null);
    const releasePromise = useRef<Promise<void> | null>(null);
    const audioModeConfigured = useRef(false);
    const stoppingForNativeFinish = useRef(false);
    const activeReservationId = useRef<string | null>(null);
    const activeClientRequestId = useRef<string | null>(null);
    const handledDenialRequestIds = useRef(new Set<string>());
    const startOperation = useRef<Promise<void> | null>(null);
    const abortController = useRef<AbortController | null>(null);
    const [isRecording, setIsRecording] = useState<boolean>(false);
    const [isTranscribing, setIsTranscribing] = useState<boolean>(false);
    const wasAutoStartActive = useRef(false);
    const lastAutoStartAttempt = useRef<number | null>(null);
    const audioRecorder = useAudioRecorder(RecordingPresets.HIGH_QUALITY);

    const handleRecorderStatus = useCallback((status: RecordingStatus) => {
        if (!recording.current || (!status.isFinished && !status.hasError)) return;

        recording.current = false;
        prepared.current = false;
        preparedAt.current = null;
        setIsRecording(false);
        onRecordingChange?.(false);
        if (status.hasError && status.error) onError(status.error);
        if (stoppingForNativeFinish.current) return;

        stoppingForNativeFinish.current = true;
        void (async () => {
            try {
                await audioRecorder.stop();
            } catch (error) {
                console.error('[Voice] Could not reset the interrupted recorder.', error);
            }
            try {
                await setAudioModeAsync({ allowsRecording: false });
                audioModeConfigured.current = false;
            } catch (error) {
                console.error('[Voice] Could not restore audio mode after interruption.', error);
            } finally {
                stoppingForNativeFinish.current = false;
                onRecorderInvalidated?.();
            }
        })();
    }, [audioRecorder, onError, onRecorderInvalidated, onRecordingChange]);

    useEffect(() => {
        const subscription = audioRecorder.addListener(
            'recordingStatusUpdate',
            handleRecorderStatus,
        );
        return () => subscription.remove();
    }, [audioRecorder, handleRecorderStatus]);

    const releasePreparedRecorder = useCallback((): Promise<void> => {
        if (Platform.OS !== 'android') return Promise.resolve();
        if (releasePromise.current) return releasePromise.current;

        const release = (async () => {
            const pendingPreparation = preparePromise.current;
            if (pendingPreparation) {
                try {
                    await pendingPreparation;
                } catch (error) {
                    console.error('[Voice] Recorder preparation failed during release.', error);
                }
            }
            if (recording.current || audioRecorder.isRecording) return;
            if (!prepared.current && !audioModeConfigured.current) return;

            if (prepared.current) {
                try {
                    await audioRecorder.stop();
                } catch (error) {
                    console.error('[Voice] Could not release the prepared recorder.', error);
                } finally {
                    prepared.current = false;
                    preparedAt.current = null;
                }
            }

            if (audioModeConfigured.current) {
                try {
                    await setAudioModeAsync({ allowsRecording: false });
                    audioModeConfigured.current = false;
                } catch (error) {
                    console.error('[Voice] Could not restore audio mode after warmup.', error);
                }
            }
        })();
        releasePromise.current = release;
        const clearRelease = () => {
            if (releasePromise.current === release) releasePromise.current = null;
        };
        void release.then(clearRelease, clearRelease);
        return release;
    }, [audioRecorder]);

    const prepareRecorderEarly = useCallback(async (
        trigger: VoiceWarmupTrigger,
    ): Promise<boolean> => {
        onVoiceTiming(`warmup trigger (${trigger})`);
        if (Platform.OS !== 'android') return false;
        const pendingRelease = releasePromise.current;
        if (pendingRelease) await pendingRelease;
        if (recording.current || audioRecorder.isRecording) return false;

        let resetBeforePrepare = false;
        if (prepared.current) {
            try {
                if (audioRecorder.getStatus().canRecord) return true;
            } catch (error) {
                console.warn('[Voice] Could not verify the prepared recorder state.', error);
            }
            resetBeforePrepare = true;
            prepared.current = false;
            preparedAt.current = null;
        }
        if (preparePromise.current) return preparePromise.current;

        const preparation = (async (): Promise<boolean> => {
            onVoiceTiming('warmup start');
            try {
                if (resetBeforePrepare) {
                    try {
                        await audioRecorder.stop();
                    } catch (error) {
                        console.warn('[Voice] Could not reset a stale prepared recorder.', error);
                    }
                    if (audioModeConfigured.current) {
                        await setAudioModeAsync({ allowsRecording: false });
                        audioModeConfigured.current = false;
                    }
                }
                const permission = await AudioModule.getRecordingPermissionsAsync();
                if (!permission.granted) {
                    onVoiceTiming('warmup skipped (microphone permission not granted)');
                    return false;
                }

                await setAudioModeAsync({
                    allowsRecording: true,
                    playsInSilentMode: true,
                });
                audioModeConfigured.current = true;
                await audioRecorder.prepareToRecordAsync();
                prepared.current = true;
                preparedAt.current = Date.now();
                onVoiceTiming('warmup ready');
                return true;
            } catch (error) {
                prepared.current = false;
                preparedAt.current = null;
                console.warn('[Voice] Early recorder preparation failed.', error);
                if (!recording.current) {
                    try {
                        await audioRecorder.stop();
                    } catch (releaseError) {
                        console.warn('[Voice] Could not reset after failed warmup.', releaseError);
                    }
                    if (audioModeConfigured.current) {
                        try {
                            await setAudioModeAsync({ allowsRecording: false });
                            audioModeConfigured.current = false;
                        } catch (modeError) {
                            console.error('[Voice] Could not restore audio mode after failed warmup.', modeError);
                        }
                    }
                }
                return false;
            } finally {
                onVoiceTiming('warmup end');
            }
        })();
        preparePromise.current = preparation;
        const clearPendingPreparation = () => {
            if (preparePromise.current === preparation) preparePromise.current = null;
        };
        void preparation.then(clearPendingPreparation, clearPendingPreparation);
        return preparation;
    }, [audioRecorder, onVoiceTiming]);

    const discardDeniedRecording = useCallback(async (
        requestId: string,
        decision: VoiceUsageDecision,
    ): Promise<void> => {
        if (handledDenialRequestIds.current.has(requestId)) return;
        handledDenialRequestIds.current.add(requestId);
        const wasRecording = recording.current || audioRecorder.isRecording;
        recording.current = false;
        setIsRecording(false);
        setIsTranscribing(false);
        onRecordingChange?.(false);
        onProcessingChange(false);

        if (wasRecording) {
            try {
                await audioRecorder.stop();
            } catch (error) {
                console.error('[Voice] Could not stop a denied recording.', error);
            }
        }

        const recordingUri = audioRecorder.uri;
        if (recordingUri) {
            try {
                new File(recordingUri).delete();
            } catch (error) {
                console.error('[Voice] Could not discard the denied recording file.', error);
            }
        }

        if (audioModeConfigured.current) {
            try {
                await setAudioModeAsync({ allowsRecording: false });
                audioModeConfigured.current = false;
            } catch (error) {
                console.error('[Voice] Could not restore audio mode after a denied reservation.', error);
            }
        }

        activeClientRequestId.current = null;
        activeReservationId.current = null;
        onRecorderInvalidated?.();
        onReservationDenied(decision);
    }, [
        audioRecorder,
        onProcessingChange,
        onRecorderInvalidated,
        onRecordingChange,
        onReservationDenied,
    ]);

    useEffect(() => {
        onVoiceTiming('VoiceInputButton mounted');
    }, [onVoiceTiming]);

    const beginBackgroundReservation = useCallback((requestId: string) => {
        let reservationPromise: Promise<VoiceUsageDecision>;
        try {
            reservationPromise = onStartVoiceReservation(requestId);
        } catch (error) {
            console.error('[Voice] Could not start the background reservation.', error);
            return;
        }

        void reservationPromise.then(decision => {
            if (activeClientRequestId.current !== requestId) return;
            if (!decision.allowed || !decision.reservationId) {
                void discardDeniedRecording(requestId, decision);
                return;
            }
            activeReservationId.current = decision.reservationId;
        }).catch(error => {
            if (activeClientRequestId.current !== requestId) return;
            console.warn('[Voice] Reservation is pending; it will be retried before upload.', error);
            onVoiceTiming('background reservation failed; recording continues');
        });
    }, [discardDeniedRecording, onStartVoiceReservation, onVoiceTiming]);

    const startRecording = useCallback(async () => {
        if (disabled || starting.current || recording.current) return;
        starting.current = true;
        cancelled.current = false;
        onStartingChange?.(true);
        try {
            onVoiceTiming('local quota attempt check started');
            const requestId = await onPrepareVoiceAttempt();
            onVoiceTiming(`local quota attempt check completed (ready=${Boolean(requestId)})`);
            if (cancelled.current || !requestId) return;

            const isPrepared = await prepareRecorderEarly('tap');
            if (cancelled.current) return;
            if (isPrepared && prepared.current) {
                try {
                    audioRecorder.record();
                    const preparationAge = preparedAt.current === null
                        ? null
                        : Date.now() - preparedAt.current;
                    prepared.current = false;
                    preparedAt.current = null;
                    activeClientRequestId.current = requestId;
                    recording.current = true;
                    setIsRecording(true);
                    onRecordingChange?.(true);
                    onVoiceTiming(`fast path used (prepared age=${preparationAge ?? 'unknown'}ms)`);
                    onVoiceTiming('audioRecorder.record() returned');
                    onVoiceTiming('recording started');
                    beginBackgroundReservation(requestId);
                    return;
                } catch (fastPathError) {
                    onVoiceTiming('fast path failed; fallback used');
                    console.warn('[Voice] Prepared recorder start failed; using full setup.', fastPathError);
                    try {
                        await audioRecorder.stop();
                    } catch (resetError) {
                        console.warn('[Voice] Could not reset the failed recorder start.', resetError);
                    }
                    prepared.current = false;
                    preparedAt.current = null;
                    if (audioModeConfigured.current) {
                        try {
                            await setAudioModeAsync({ allowsRecording: false });
                            audioModeConfigured.current = false;
                        } catch (modeError) {
                            console.error('[Voice] Could not restore audio mode after failed start.', modeError);
                        }
                    }
                    if (cancelled.current) return;
                }
            }

            onVoiceTiming('fallback used');
            onVoiceTiming('requestMicrophonePermission started');
            const permissionGranted = await requestMicrophonePermission(true);
            onVoiceTiming(`requestMicrophonePermission completed (granted=${permissionGranted})`);
            if (cancelled.current) return;
            if (!permissionGranted) {
                onError('Microphone permission was not granted. Enable it in device settings to record voice input.');
                return;
            }

            onVoiceTiming('setAudioModeAsync started');
            await setAudioModeAsync({
                allowsRecording: true,
                playsInSilentMode: true,
            });
            audioModeConfigured.current = true;
            onVoiceTiming('setAudioModeAsync completed');
            if (cancelled.current) return;
            onVoiceTiming('prepareToRecordAsync started');
            prepared.current = true;
            await audioRecorder.prepareToRecordAsync();
            preparedAt.current = Date.now();
            onVoiceTiming('prepareToRecordAsync completed');
            if (cancelled.current) return;
            audioRecorder.record();
            prepared.current = false;
            preparedAt.current = null;
            activeClientRequestId.current = requestId;
            recording.current = true;
            setIsRecording(true);
            onRecordingChange?.(true);
            onVoiceTiming('audioRecorder.record() returned');
            onVoiceTiming('recording started');
            beginBackgroundReservation(requestId);
        } catch (err) {
            if (!cancelled.current) {
                await releasePreparedRecorder();
                prepared.current = false;
                preparedAt.current = null;
                if (audioModeConfigured.current) {
                    try {
                        await setAudioModeAsync({ allowsRecording: false });
                        audioModeConfigured.current = false;
                    } catch (modeError) {
                        console.error('[Voice] Could not restore audio mode after recording failure.', modeError);
                    }
                }
                console.error('[Voice] Could not start recording.', err);
                onError(
                    err instanceof Error ? err.message : 'Could not access the microphone.',
                );
                onRecorderInvalidated?.();
            }
        } finally {
            starting.current = false;
            onStartingChange?.(false);
        }
    }, [
        audioRecorder,
        disabled,
        onError,
        onVoiceTiming,
        prepareRecorderEarly,
        releasePreparedRecorder,
        onPrepareVoiceAttempt,
        beginBackgroundReservation,
        onRecordingChange,
        onStartingChange,
    ]);

    const beginRecording = useCallback(() => {
        const operation = startRecording();
        startOperation.current = operation;
        void operation.finally(() => {
            if (startOperation.current === operation) startOperation.current = null;
        });
    }, [startRecording]);

    useEffect(() => {
        if (!autoStart) {
            wasAutoStartActive.current = false;
            return;
        }
        if (
            wasAutoStartActive.current
            && lastAutoStartAttempt.current === autoStartAttempt
        ) return;
        wasAutoStartActive.current = true;
        lastAutoStartAttempt.current = autoStartAttempt;
        beginRecording();
    }, [autoStart, autoStartAttempt, beginRecording]);

    const cancelRecording = useCallback(async () => {
        cancelled.current = true;
        abortController.current?.abort();
        abortController.current = null;
        await startOperation.current;
        if (recording.current) {
            recording.current = false;
            setIsRecording(false);
            onRecordingChange?.(false);
            try {
                await audioRecorder.stop();
            } catch (error) {
                console.error('[Voice] Could not stop recording while cancelling.', error);
            }
            prepared.current = false;
            preparedAt.current = null;
        }
        activeClientRequestId.current = null;
        activeReservationId.current = null;
        await releasePreparedRecorder();
        if (audioModeConfigured.current) {
            try {
                await setAudioModeAsync({ allowsRecording: false });
                audioModeConfigured.current = false;
            } catch (error) {
                console.error('[Voice] Could not restore audio mode while cancelling.', error);
            }
        }
        onRecorderInvalidated?.();
    }, [
        audioRecorder,
        onRecorderInvalidated,
        onRecordingChange,
        releasePreparedRecorder,
    ]);

    useImperativeHandle(ref, () => ({
        cancel: cancelRecording,
        prepareRecorderEarly,
        releasePreparedRecorder,
    }), [cancelRecording, prepareRecorderEarly, releasePreparedRecorder]);

    const stopAndTranscribe = async () => {
        const controller = new AbortController();
        abortController.current = controller;
        try {
            setIsTranscribing(true);
            onProcessingChange(true);

            const requestId = activeClientRequestId.current;
            if (!requestId) {
                throw new Error('The voice recording attempt is unavailable. Please try again.');
            }

            const reservationWaitStartedAt = Date.now();
            onVoiceTiming('stop-to-reservation wait started');
            const decision = await onEnsureVoiceReservation(requestId);
            onVoiceTiming(
                `stop-to-reservation wait completed in ${Date.now() - reservationWaitStartedAt}ms`,
            );
            if (controller.signal.aborted) return;
            if (!decision.allowed || !decision.reservationId) {
                await discardDeniedRecording(requestId, decision);
                return;
            }
            activeReservationId.current = decision.reservationId;

            recording.current = false;
            setIsRecording(false);
            onRecordingChange?.(false);
            await audioRecorder.stop();
            prepared.current = false;
            preparedAt.current = null;
            const recordingUri = audioRecorder.uri;
            await setAudioModeAsync({ allowsRecording: false });
            audioModeConfigured.current = false;

            if (!recordingUri) {
                throw new Error('The recording is empty. Please try again.');
            }
            const reservationId = activeReservationId.current;
            if (!reservationId) {
                throw new Error('The voice request reservation is unavailable. Please try again.');
            }
            const transcribedText = await transcribeAudioWithGroq(
                recordingUri,
                reservationId,
                controller.signal,
            );
            if (!controller.signal.aborted) {
                await onTranscriptionComplete(
                    transcribedText,
                    controller.signal,
                    reservationId,
                );
            }
        } catch (error) {
            if (!controller.signal.aborted) {
                const message = error instanceof Error
                    ? error.message
                    : 'Could not transcribe the recording.';
                if (!/experiencing high traffic|AI usage limit reached/i.test(message)) {
                    console.error('[Voice] Recording, transcription, or task extraction failed.', error);
                }
                onError(
                    message,
                );
            }
        } finally {
            if (abortController.current === controller) abortController.current = null;
            setIsTranscribing(false);
            onProcessingChange(false);
            if (!recording.current) {
                activeClientRequestId.current = null;
                activeReservationId.current = null;
                onRecorderInvalidated?.();
            }
        }
    };

    return (
        <View style={styles.container}>
            {isTranscribing ? (
                <AppButton
                    style={[styles.button, styles.buttonDisabled]}
                    disabled
                    accessibilityRole="button"
                    accessibilityLabel="Preparing tasks"
                >
                    <AppText style={styles.buttonText}>Preparing...</AppText>
                </AppButton>
            ) : isRecording ? (
                <AppButton
                    style={[styles.button, styles.recordingActive]}
                    onPress={() => void stopAndTranscribe()}
                    accessibilityRole="button"
                    accessibilityLabel="Stop recording and transcribe"
                >
                    <View style={styles.recordingPulse} />
                    <AppText style={styles.buttonText}>Stop recording</AppText>
                </AppButton>
            ) : hideIdleButton ? null : (
                <AppButton
                    style={[styles.button, disabled && styles.buttonDisabled]}
                    onPress={beginRecording}
                    disabled={disabled}
                    accessibilityRole="button"
                    accessibilityLabel="Start voice recording"
                >
                    <AppText style={styles.buttonText}>🎤 Speak</AppText>
                </AppButton>
            )}
        </View>
    );
});

const styles = StyleSheet.create({
    container: {
        alignItems: 'center',
    },
    button: {
        minHeight: 44,
        flexDirection: 'row',
        backgroundColor: taskTheme.colors.primary,
        paddingVertical: 10,
        paddingHorizontal: 14,
        borderRadius: 8,
        alignItems: 'center',
    },
    recordingActive: {
        backgroundColor: '#EF4444',
    },
    recordingPulse: {
        width: 10,
        height: 10,
        borderRadius: 5,
        backgroundColor: '#FFF',
        marginRight: 8,
    },
    buttonText: {
        color: '#FFFFFF',
        fontWeight: '600',
        fontSize: 14,
    },
    buttonDisabled: {
        opacity: 0.55,
    },
});

VoiceInputButton.displayName = 'VoiceInputButton';