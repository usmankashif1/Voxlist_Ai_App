import React, {
    forwardRef,
    useCallback,
    useEffect,
    useImperativeHandle,
    useRef,
    useState,
} from 'react';
import { StyleSheet, View } from 'react-native';
import { RecordingPresets, setAudioModeAsync, useAudioRecorder } from 'expo-audio';
import { transcribeAudioWithGroq } from '../core/api/groqVoiceService';
import { requestMicrophonePermission } from '../core/permissions/permissionService';
import { taskTheme } from '../core/theme/taskTheme';
import AppButton from './AppButton';
import AppText from './AppText';

export interface VoiceInputHandle {
    cancel: () => Promise<void>;
}

interface VoiceInputProps {
    onVoiceTiming: (label: string) => void;
    onPrepareRecording: () => Promise<string | null>;
    onTranscriptionComplete: (
        text: string,
        signal: AbortSignal,
        reservationId: string,
    ) => void | Promise<void>;
    onError: (message: string) => void;
    onProcessingChange: (processing: boolean) => void;
    onRecordingChange?: (recording: boolean) => void;
    onStartingChange?: (starting: boolean) => void;
    autoStart?: boolean;
    autoStartAttempt?: number;
    hideIdleButton?: boolean;
    disabled: boolean;
}

export const VoiceInputButton = forwardRef<VoiceInputHandle, VoiceInputProps>(({
    onVoiceTiming,
    onTranscriptionComplete,
    onPrepareRecording,
    onError,
    onProcessingChange,
    onRecordingChange,
    onStartingChange,
    autoStart = false,
    autoStartAttempt = 0,
    hideIdleButton = false,
    disabled,
}: VoiceInputProps, ref) => {
    const audioRecorder = useAudioRecorder(RecordingPresets.HIGH_QUALITY);
    const [isRecording, setIsRecording] = useState<boolean>(false);
    const [isTranscribing, setIsTranscribing] = useState<boolean>(false);
    const wasAutoStartActive = useRef(false);
    const lastAutoStartAttempt = useRef<number | null>(null);
    const cancelled = useRef(false);
    const recording = useRef(false);
    const starting = useRef(false);
    const activeReservationId = useRef<string | null>(null);
    const startOperation = useRef<Promise<void> | null>(null);
    const abortController = useRef<AbortController | null>(null);

    useEffect(() => {
        onVoiceTiming('VoiceInputButton mounted');
    }, [onVoiceTiming]);

    const startRecording = useCallback(async () => {
        if (disabled || starting.current || recording.current) return;
        starting.current = true;
        cancelled.current = false;
        onStartingChange?.(true);
        try {
            onVoiceTiming('reservation handoff started');
            const reservationId = await onPrepareRecording();
            onVoiceTiming('reservation handoff completed');
            if (cancelled.current || !reservationId) return;
            activeReservationId.current = reservationId;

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
            onVoiceTiming('setAudioModeAsync completed');
            if (cancelled.current) return;
            onVoiceTiming('prepareToRecordAsync started');
            await audioRecorder.prepareToRecordAsync();
            onVoiceTiming('prepareToRecordAsync completed');
            if (cancelled.current) return;
            audioRecorder.record();
            onVoiceTiming('audioRecorder.record() returned');
            onVoiceTiming('recording started');
            recording.current = true;
            setIsRecording(true);
            onRecordingChange?.(true);
        } catch (err) {
            if (!cancelled.current) {
                console.error('[Voice] Could not start recording.', err);
                onError(
                    err instanceof Error ? err.message : 'Could not access the microphone.',
                );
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
        onPrepareRecording,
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
            await audioRecorder.stop();
        }
        await setAudioModeAsync({ allowsRecording: false });
    }, [audioRecorder, onRecordingChange]);

    useImperativeHandle(ref, () => ({ cancel: cancelRecording }), [cancelRecording]);

    const stopAndTranscribe = async () => {
        const controller = new AbortController();
        abortController.current = controller;
        try {
            recording.current = false;
            setIsRecording(false);
            onRecordingChange?.(false);
            setIsTranscribing(true);
            onProcessingChange(true);
            await audioRecorder.stop();
            const recordingUri = audioRecorder.uri;
            await setAudioModeAsync({ allowsRecording: false });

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