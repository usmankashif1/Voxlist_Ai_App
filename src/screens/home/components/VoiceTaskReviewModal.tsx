import React, {
    forwardRef,
    useCallback,
    useEffect,
    useImperativeHandle,
    useLayoutEffect,
    useRef,
    useState,
} from 'react';
import {
    AccessibilityInfo,
    Animated,
    BackHandler,
    Easing,
    findNodeHandle,
    ScrollView,
    StyleSheet,
    View,
    useWindowDimensions,
} from 'react-native';
import { RF, RH, RS, RW } from '../../../core/utils/responsive';
import { taskTheme } from '../../../core/theme/taskTheme';
import {
    VoiceInputButton,
    type VoiceInputHandle,
    type VoiceWarmupTrigger,
} from '../../../components/VoiceInputButton';
import { extractTasksFromText } from '../taskExtractionService';
import type { ExtractedTask } from '../home.types';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { formatTime12Hour } from '../../../core/utils/dateTime';
import { getErrorMessage } from '../../../core/utils/errorMessage';
import type { VoiceUsageDecision } from '../../../core/api/voiceUsageService';
import { isVoiceUsageLimitReason } from '../../../core/api/voiceUsageService';
import AppButton from '../../../components/AppButton';
import AppText from '../../../components/AppText';
import {
    isDeviceOffline,
    isNetworkError,
    NETWORK_REQUEST_FAILED_MESSAGE,
} from '../../../core/network/internetAccess';
import TaskEditorModal from './TaskEditorModal';

interface VoiceTaskReviewModalProps {
    visible: boolean;
    onVoiceTiming: (label: string) => void;
    onTransitioningChange: (transitioning: boolean) => void;
    onRecorderInvalidated: () => void;
    onPrepareVoiceAttempt: () => Promise<string | null>;
    onStartVoiceReservation: (requestId: string) => Promise<VoiceUsageDecision>;
    onEnsureVoiceReservation: (requestId: string) => Promise<VoiceUsageDecision>;
    onNetworkUnavailable: () => void;
    onQuotaReached: (decision: VoiceUsageDecision) => void;
    onClose: () => void;
    onConfirm: (tasks: ExtractedTask[]) => Promise<boolean>;
}

export interface VoiceTaskReviewHandle {
    prepareRecorderEarly: (trigger: VoiceWarmupTrigger) => Promise<boolean>;
    releasePreparedRecorder: () => Promise<void>;
}

const VoiceTaskReviewModal = forwardRef<VoiceTaskReviewHandle, VoiceTaskReviewModalProps>(({
    visible,
    onVoiceTiming,
    onTransitioningChange,
    onRecorderInvalidated,
    onPrepareVoiceAttempt,
    onStartVoiceReservation,
    onEnsureVoiceReservation,
    onNetworkUnavailable,
    onQuotaReached,
    onClose,
    onConfirm,
}: VoiceTaskReviewModalProps, ref) => {
    const insets = useSafeAreaInsets();
    const { height: windowHeight } = useWindowDimensions();
    const sheetTransition = useRef(new Animated.Value(0)).current;
    const backdropOpacity = useRef(new Animated.Value(0)).current;
    const [isTransitioning, setIsTransitioning] = useState(false);
    const maxSheetHeight = Math.max(
        RH(320),
        windowHeight - insets.top - RH(taskTheme.spacing.md),
    );
    const maxTaskListHeight = Math.max(RH(120), maxSheetHeight * 0.42);
    const [tasks, setTasks] = useState<ExtractedTask[]>([]);
    const [editingTaskIndex, setEditingTaskIndex] = useState<number | null>(null);
    const [isRecording, setIsRecording] = useState(false);
    const [isStarting, setIsStarting] = useState(false);
    const [isProcessing, setIsProcessing] = useState(false);
    const [isSaving, setIsSaving] = useState(false);
    const [error, setError] = useState('');
    const [noActionableTasks, setNoActionableTasks] = useState(false);
    const [recordingAttempt, setRecordingAttempt] = useState(0);
    const [manualStartRequired, setManualStartRequired] = useState(false);
    const busy = isStarting || isRecording || isProcessing || isSaving;
    const voiceInput = useRef<VoiceInputHandle>(null);
    const previousVisible = useRef(false);
    const isClosing = useRef(false);
    const overlayFocusTarget = useRef<React.ElementRef<typeof View>>(null);
    const [waveValues] = useState(
        () => Array.from({ length: 7 }, () => new Animated.Value(0.25)),
    );

    const resetVoiceState = useCallback(() => {
        setTasks([]);
        setEditingTaskIndex(null);
        setIsRecording(false);
        setIsStarting(false);
        setIsProcessing(false);
        setIsSaving(false);
        setError('');
        setNoActionableTasks(false);
        setManualStartRequired(false);
        setRecordingAttempt(0);
        isClosing.current = false;
    }, []);

    const prepareRecorderEarly = useCallback((trigger: VoiceWarmupTrigger) =>
        voiceInput.current?.prepareRecorderEarly(trigger) ?? Promise.resolve(false), []);
    const releasePreparedRecorder = useCallback(() =>
        voiceInput.current?.releasePreparedRecorder() ?? Promise.resolve(), []);

    useImperativeHandle(ref, () => ({
        prepareRecorderEarly,
        releasePreparedRecorder,
    }), [prepareRecorderEarly, releasePreparedRecorder]);

    const focusIntoOverlay = useCallback(() => {
        const node = findNodeHandle(overlayFocusTarget.current);
        if (node != null) AccessibilityInfo.setAccessibilityFocus(node);
    }, []);

    useLayoutEffect(() => {
        if (visible === previousVisible.current) return;
        previousVisible.current = visible;

        sheetTransition.stopAnimation();
        backdropOpacity.stopAnimation();
        setIsTransitioning(true);
        onTransitioningChange(true);

        if (visible) {
            resetVoiceState();
            sheetTransition.setValue(0);
            backdropOpacity.setValue(0);
            onVoiceTiming('overlay open animation started');
            const animation = Animated.parallel([
                Animated.timing(backdropOpacity, {
                    toValue: 0.45,
                    duration: 200,
                    easing: Easing.out(Easing.cubic),
                    useNativeDriver: true,
                }),
                Animated.timing(sheetTransition, {
                    toValue: 1,
                    duration: 250,
                    easing: Easing.out(Easing.cubic),
                    useNativeDriver: true,
                }),
            ]);
            animation.start(({ finished }) => {
                if (!finished) return;
                setIsTransitioning(false);
                onTransitioningChange(false);
                onVoiceTiming('overlay open animation ended');
                focusIntoOverlay();
            });
            return () => animation.stop();
        }

        const animation = Animated.parallel([
            Animated.timing(backdropOpacity, {
                toValue: 0,
                duration: 190,
                easing: Easing.in(Easing.cubic),
                useNativeDriver: true,
            }),
            Animated.timing(sheetTransition, {
                toValue: 0,
                duration: 190,
                easing: Easing.in(Easing.cubic),
                useNativeDriver: true,
            }),
        ]);
        animation.start(({ finished }) => {
            if (!finished) return;
            resetVoiceState();
            setIsTransitioning(false);
            onTransitioningChange(false);
        });
        return () => animation.stop();
    }, [
        visible,
        onTransitioningChange,
        onVoiceTiming,
        resetVoiceState,
        sheetTransition,
        backdropOpacity,
        focusIntoOverlay,
    ]);



    useEffect(() => {
        if (!isRecording) {
            waveValues.forEach(value => value.setValue(0.25));
            return;
        }

        const animations = waveValues.map((value, index) => {
            const peak = 0.45 + ((index % 3) * 0.2);
            return Animated.loop(Animated.sequence([
                Animated.timing(value, {
                    toValue: peak,
                    duration: 180 + (index % 2) * 60,
                    useNativeDriver: true,
                }),
                Animated.timing(value, {
                    toValue: 0.2,
                    duration: 220 + (index % 3) * 45,
                    useNativeDriver: true,
                }),
            ]));
        });
        animations.forEach(animation => animation.start());

        return () => animations.forEach(animation => animation.stop());
    }, [isRecording, waveValues]);




    useEffect(() => {
        if (visible) isClosing.current = false;
    }, [visible]);




    const prepareVoiceRecording = async (): Promise<string | null> => {
        onVoiceTiming('local quota attempt handoff started');
        const requestId = await onPrepareVoiceAttempt();
        onVoiceTiming(`local quota attempt handoff completed (prepared=${Boolean(requestId)})`);
        return requestId;
    };

    const handleTranscription = async (
        transcription: string,
        signal: AbortSignal,
        reservationId: string,
    ) => {
        setError('');
        setNoActionableTasks(false);
        const extractedTasks = await extractTasksFromText(
            transcription,
            reservationId,
            signal,
        );
        if (signal.aborted) return;
        setTasks(extractedTasks);
        setNoActionableTasks(extractedTasks.length === 0);
    };



    const handleConfirm = async () => {
        if (!tasks.length || busy) return;
        setIsSaving(true);
        setError('');
        try {
            if (await onConfirm(tasks)) {
                setTasks([]);
                onClose();
            } else {
                setError('Could not save your tasks. Please try again.');
            }
        } finally {
            setIsSaving(false);
        }
    };

    const handleSaveEditedTask = async (changes: ExtractedTask): Promise<boolean> => {
        if (editingTaskIndex === null) return false;
        setTasks(current => current.map(
            (existingTask, index) => index === editingTaskIndex ? changes : existingTask,
        ));
        setEditingTaskIndex(null);
        return true;
    };

    const handleRemoveTask = (index: number) => {
        const remainingTasks = tasks.filter((_, taskIndex) => taskIndex !== index);
        setTasks(remainingTasks);
        if (remainingTasks.length === 0) {
            setError('');
            setManualStartRequired(true);
            setRecordingAttempt(attempt => attempt + 1);
        }
    };

    const handleRetryRecording = () => {
        setError('');
        setNoActionableTasks(false);
        setManualStartRequired(false);
        setRecordingAttempt(attempt => attempt + 1);
    };

    const handleVoiceError = async (message: string) => {
        setNoActionableTasks(false);
        console.error('Could not process voice input.', message);
        if (isNetworkError(message)) {
            if (await isDeviceOffline()) {
                onNetworkUnavailable();
            } else {
                setError(NETWORK_REQUEST_FAILED_MESSAGE);
            }
            return;
        }
        if (/AI request limits could not be verified|Could not verify voice request limits/i.test(message)) {
            setError('Could not verify voice request limits. Please try again shortly.');
            return;
        }
        if (/HTTP (?:429|503)|providerStatus["'\s:]+(?:429|503)|high demand|high traffic|AI is busy|temporarily unavailable|too many requests|RESOURCE_EXHAUSTED|rate.?limit/i.test(message)) {
            setError('The AI is busy right now due to high demand. Please try again in a moment.');
            return;
        }
        const isUsageLimit = /AI usage limit reached|quota exceeded|daily_(user|global)|per_minute/i
            .test(message);
        setError(isUsageLimit
            ? 'AI usage limit reached. Please try again later.'
            : "We couldn't process your request. Please try again.");
    };



    const handleClose = useCallback(async () => {
        if (isSaving || isClosing.current) return;
        isClosing.current = true;
        try {
            await voiceInput.current?.cancel();
        } catch (cancelError) {
            console.error('Could not stop voice recording while closing the modal.', cancelError);
        }
        onClose();
    }, [isSaving, onClose]);

    const handleReservationDenied = useCallback((decision: VoiceUsageDecision) => {
        if (isVoiceUsageLimitReason(decision.reason)) {
            onQuotaReached(decision);
        } else {
            setError('This voice request expired. Please start a new recording.');
        }
        void handleClose();
    }, [handleClose, onQuotaReached]);

    useEffect(() => {
        if (!visible) return;
        const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
            void handleClose();
            return true;
        });
        return () => subscription.remove();
    }, [handleClose, visible]);



    const overlayTranslateY = sheetTransition.interpolate({
        inputRange: [0, 1],
        outputRange: [windowHeight, 0],
    });

    return (
        <>
        <View
            pointerEvents={visible || isTransitioning ? 'auto' : 'none'}
            accessibilityElementsHidden={!visible}
            importantForAccessibility={visible ? 'auto' : 'no-hide-descendants'}
            style={styles.overlayRoot}
        >
            <Animated.View
                pointerEvents={visible || isTransitioning ? 'auto' : 'none'}
                style={[styles.backdrop, { opacity: backdropOpacity }]}
            />
            <Animated.View
                style={[
                    styles.sheet,
                    {
                        maxHeight: maxSheetHeight,
                        paddingBottom: RH(
                            tasks.length ? 10 : taskTheme.spacing.xl,
                        ) + insets.bottom,
                        transform: [{ translateY: overlayTranslateY }],
                    },
                ]}
            >
                    <View style={styles.heading}>
                            <View
                                ref={overlayFocusTarget}
                                collapsable={false}
                                accessible
                                accessibilityRole="header"
                                accessibilityLabel="Create tasks by voice"
                                style={styles.headingCopy}
                            >
                            <AppText style={styles.title}>Create tasks by voice</AppText>
                            <AppText style={styles.subtitle}>
                                Speak naturally. Review the tasks before adding them.
                            </AppText>
                        </View>
                        <AppButton
                            style={[styles.closeButton, isSaving && styles.disabled]}
                            onPress={handleClose}
                            disabled={isSaving}
                            accessibilityRole="button"
                            accessibilityLabel="Close voice task creation"
                        >
                            <AppText style={styles.closeText}>×</AppText>
                        </AppButton>
                    </View>

                    {tasks.length ? (
                        <>
                            <AppText style={styles.reviewTitle}>Review tasks ({tasks.length})</AppText>
                            <ScrollView
                                style={[styles.taskList, { maxHeight: maxTaskListHeight }]}
                                contentContainerStyle={styles.taskListContent}
                                keyboardShouldPersistTaps="handled"
                            >
                                {tasks.map((task, index) => (
                                    <View key={`${task.title}-${index}`} style={styles.taskCard}>
                                        <View style={styles.taskCopy}>
                                            <AppText style={styles.taskTitle}>{task.title}</AppText>
                                            {task.subtasks.map((subtask, subtaskIndex) => (
                                                <AppText
                                                    key={`${subtaskIndex}-${subtask}`}
                                                    style={styles.taskSubtask}
                                                >
                                                    • {subtask}
                                                </AppText>
                                            ))}
                                            <AppText style={styles.taskDetails}>
                                                {[
                                                    task.dueDate,
                                                    task.dueTime ? formatTime12Hour(task.dueTime) : null,
                                                ].filter(Boolean).join(' · ')}
                                            </AppText>
                                        </View>
                                        <View style={styles.taskActions}>
                                            <AppButton
                                                style={styles.editButton}
                                                onPress={() => setEditingTaskIndex(index)}
                                                accessibilityRole="button"
                                                accessibilityLabel={`Edit ${task.title}`}
                                            >
                                                <AppText style={styles.editText}>Edit</AppText>
                                            </AppButton>
                                            <AppButton
                                                style={styles.removeButton}
                                                onPress={() => handleRemoveTask(index)}
                                                accessibilityRole="button"
                                                accessibilityLabel={`Remove ${task.title}`}
                                            >
                                                <AppText style={styles.removeText}>×</AppText>
                                            </AppButton>
                                        </View>
                                    </View>
                                ))}
                            </ScrollView>

                            <View style={styles.footer}>
                                <AppButton
                                    style={styles.cancelButton}
                                    onPress={handleClose}
                                    disabled={busy}
                                >
                                    <AppText style={styles.cancelText}>Cancel</AppText>
                                </AppButton>
                                <AppButton
                                    style={[
                                        styles.confirmButton,
                                        (!tasks.length || busy) && styles.disabled,
                                    ]}
                                    onPress={() => void handleConfirm()}
                                    disabled={!tasks.length || busy}
                                >
                                    <AppText style={styles.confirmText}>
                                        {isSaving ? 'Saving…' : `Add ${tasks.length} tasks`}
                                    </AppText>
                                </AppButton>
                            </View>
                        </>
                    ) : null}

                    <View
                        style={[
                            styles.voiceAction,
                            tasks.length > 0 && styles.reviewVoiceAction,
                        ]}
                    >
                        {isRecording ? (
                            <View
                                style={styles.waveform}
                                accessibilityRole="progressbar"
                                accessibilityLabel="Recording voice note"
                            >
                                {waveValues.map((value, index) => (
                                    <Animated.View
                                        key={index}
                                        style={[
                                            styles.waveBar,
                                            { transform: [{ scaleY: value }] },
                                        ]}
                                    />
                                ))}
                            </View>
                        ) : null}
                        <VoiceInputButton
                            ref={voiceInput}
                            autoStartAttempt={recordingAttempt}
                            onVoiceTiming={onVoiceTiming}
                            onPrepareVoiceAttempt={prepareVoiceRecording}
                            onStartVoiceReservation={onStartVoiceReservation}
                            onEnsureVoiceReservation={onEnsureVoiceReservation}
                            onReservationDenied={handleReservationDenied}
                            onTranscriptionComplete={handleTranscription}
                            onError={handleVoiceError}
                            onProcessingChange={setIsProcessing}
                            onRecordingChange={setIsRecording}
                            onStartingChange={setIsStarting}
                            onRecorderInvalidated={onRecorderInvalidated}
                            autoStart={visible && !manualStartRequired && tasks.length === 0}
                            hideIdleButton={!manualStartRequired || tasks.length > 0}
                            disabled={busy && !isRecording}
                        />
                    </View>

                    {isStarting ? (
                        <AppText style={styles.status}>Starting microphone…</AppText>
                    ) : null}
                    {isProcessing ? (
                        <AppText style={styles.status}>Transcribing and preparing tasks…</AppText>
                    ) : null}
                    {error ? <AppText style={styles.error}>{error}</AppText> : null}
                    {noActionableTasks ? (
                        <View style={styles.noTasksNotice} accessibilityLiveRegion="polite">
                            <AppText style={styles.noTasksTitle}>No task found in that note</AppText>
                            <AppText style={styles.noTasksDescription}>
                                Try describing one clear action, for example: Call the dentist tomorrow.
                            </AppText>
                        </View>
                    ) : null}
                    {(error || noActionableTasks) && !busy ? (
                        <AppButton
                            style={styles.retryButton}
                            onPress={handleRetryRecording}
                            accessibilityRole="button"
                        >
                            <AppText style={styles.retryText}>
                                {noActionableTasks ? 'Record another note' : 'Try recording again'}
                            </AppText>
                        </AppButton>
                    ) : null}

                    {!tasks.length ? (
                        <AppText style={styles.emptyHint}>
                            {isRecording
                                ? 'Tap Stop recording when you are finished.'
                                : isStarting
                                    ? 'Preparing microphone…'
                                    : ''}
                        </AppText>
                    ) : null}
            </Animated.View>
        </View>
        {editingTaskIndex !== null ? (
            <TaskEditorModal
                task={tasks[editingTaskIndex]}
                visible
                saving={false}
                modalTitle="Edit task"
                onCancel={() => setEditingTaskIndex(null)}
                onSave={handleSaveEditedTask}
            />
        ) : null}
        </>
    );
});

const styles = StyleSheet.create({
    overlayRoot: {
        position: 'absolute',
        top: 0,
        right: 0,
        bottom: 0,
        left: 0,
        zIndex: 1000,
        elevation: 1000,
    },
    backdrop: {
        position: 'absolute',
        top: 0,
        right: 0,
        bottom: 0,
        left: 0,
        backgroundColor: '#000',
    },
    sheet: {
        position: 'absolute',
        left: 0,
        right: 0,
        bottom: 0,
        flexShrink: 1,
        borderTopLeftRadius: RS(taskTheme.radius.lg),
        borderTopRightRadius: RS(taskTheme.radius.lg),
        backgroundColor: taskTheme.colors.background,
        paddingHorizontal: RW(taskTheme.spacing.xl),
        paddingTop: RH(taskTheme.spacing.xl),
        paddingBottom: RH(taskTheme.spacing.xl),
    },
    heading: {
        flexDirection: 'row',
        alignItems: 'flex-start',
        gap: RW(taskTheme.spacing.md),
    },
    headingCopy: {
        flex: 1,
    },
    title: {
        color: taskTheme.colors.text,
        fontSize: RF(21),
        fontWeight: '800',
    },
    subtitle: {
        color: taskTheme.colors.textSecondary,
        fontSize: RF(14),
        lineHeight: RF(20),
        marginTop: RH(taskTheme.spacing.xs),
    },
    closeButton: {
        width: RS(36),
        height: RS(36),
        alignItems: 'center',
        justifyContent: 'center',
        borderRadius: RS(18),
        backgroundColor: taskTheme.colors.surface,
    },
    closeText: {
        color: taskTheme.colors.textSecondary,
        fontSize: RF(25),
        lineHeight: RF(28),
    },
    voiceAction: {
        minHeight: RH(56),
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        marginTop: RH(taskTheme.spacing.lg),
    },
    reviewVoiceAction: {
        minHeight: 0,
        marginTop: 0,
    },
    waveform: {
        height: RH(48),
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: RW(taskTheme.spacing.xs),
        paddingHorizontal: RW(taskTheme.spacing.md),
        borderRadius: RS(taskTheme.radius.lg),
        backgroundColor: taskTheme.colors.surface,
    },
    waveBar: {
        width: RW(4),
        height: RH(32),
        borderRadius: RS(2),
        backgroundColor: taskTheme.colors.primary,
    },
    status: {
        color: taskTheme.colors.textSecondary,
        fontSize: RF(14),
        marginTop: RH(taskTheme.spacing.md),
    },
    error: {
        color: taskTheme.colors.danger,
        fontSize: RF(13),
        marginTop: RH(taskTheme.spacing.md),
    },
    noTasksNotice: {
        marginTop: RH(taskTheme.spacing.md),
        padding: RS(taskTheme.spacing.md),
        borderRadius: RS(taskTheme.radius.md),
        borderWidth: 1,
        borderColor: taskTheme.colors.border,
        backgroundColor: taskTheme.colors.surface,
    },
    noTasksTitle: {
        color: taskTheme.colors.text,
        fontSize: RF(14),
        fontWeight: '700',
    },
    noTasksDescription: {
        color: taskTheme.colors.textSecondary,
        fontSize: RF(13),
        lineHeight: RF(19),
        marginTop: RH(taskTheme.spacing.xs),
    },
    retryButton: {
        alignSelf: 'flex-start',
        marginTop: RH(taskTheme.spacing.sm),
        paddingVertical: RH(taskTheme.spacing.sm),
        paddingHorizontal: RW(taskTheme.spacing.md),
        borderRadius: RS(taskTheme.radius.sm),
        backgroundColor: taskTheme.colors.primary,
    },
    retryText: {
        color: taskTheme.colors.white,
        fontSize: RF(13),
        fontWeight: '700',
    },
    emptyHint: {
        color: taskTheme.colors.textSecondary,
        fontSize: RF(14),
        marginTop: RH(taskTheme.spacing.lg),
    },
    reviewTitle: {
        color: taskTheme.colors.text,
        fontSize: RF(16),
        fontWeight: '700',
        marginTop: RH(taskTheme.spacing.xl),
    },
    taskList: {
        flexGrow: 0,
        flexShrink: 1,
        marginTop: RH(taskTheme.spacing.sm),
    },
    taskListContent: {
        gap: RH(taskTheme.spacing.sm),
        paddingBottom: RH(taskTheme.spacing.xs),
    },
    taskCard: {
        flexDirection: 'row',
        alignItems: 'flex-start',
        gap: RW(taskTheme.spacing.sm),
        borderWidth: 1,
        borderColor: taskTheme.colors.border,
        borderRadius: RS(taskTheme.radius.md),
        backgroundColor: taskTheme.colors.surface,
        padding: RS(taskTheme.spacing.md),
    },
    taskActions: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: RW(taskTheme.spacing.xs),
    },
    taskCopy: {
        flex: 1,
        gap: RH(taskTheme.spacing.xs),
    },
    taskTitle: {
        color: taskTheme.colors.text,
        fontSize: RF(15),
        fontWeight: '700',
    },
    taskSubtask: {
        color: taskTheme.colors.textSecondary,
        fontSize: RF(13),
        lineHeight: RF(18),
    },
    taskDetails: {
        color: taskTheme.colors.primary,
        fontSize: RF(12),
        fontWeight: '600',
        textTransform: 'capitalize',
    },
    editButton: {
        minHeight: RS(32),
        justifyContent: 'center',
        paddingHorizontal: RW(taskTheme.spacing.sm),
        borderRadius: RS(taskTheme.radius.sm),
    },
    editText: {
        color: taskTheme.colors.primary,
        fontSize: RF(16),
        fontWeight: '600',
    },
    removeButton: {
        width: RS(32),
        height: RS(32),
        alignItems: 'center',
        justifyContent: 'center',
    },
    removeText: {
        color: taskTheme.colors.danger,
        fontSize: RF(24),
        lineHeight: RF(27),
    },
    footer: {
        flexDirection: 'row',
        justifyContent: 'flex-end',
        alignItems: 'center',
        gap: RW(taskTheme.spacing.sm),
        marginTop: RH(taskTheme.spacing.lg),
    },
    cancelButton: {
        minHeight: RH(48),
        justifyContent: 'center',
        paddingHorizontal: RW(taskTheme.spacing.lg),
    },
    cancelText: {
        color: taskTheme.colors.textSecondary,
        fontSize: RF(14),
        fontWeight: '600',
    },
    confirmButton: {
        minHeight: RH(48),
        justifyContent: 'center',
        borderRadius: RS(taskTheme.radius.sm),
        backgroundColor: taskTheme.colors.primary,
        paddingHorizontal: RW(taskTheme.spacing.lg),
    },
    confirmText: {
        color: taskTheme.colors.white,
        fontSize: RF(14),
        fontWeight: '700',
    },
    disabled: {
        opacity: 0.55,
    },
});

export default VoiceTaskReviewModal;
