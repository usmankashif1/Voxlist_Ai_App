import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
    ActivityIndicator,
    AppState,
    Alert,
    LayoutAnimation,
    KeyboardAvoidingView,
    Platform,
    RefreshControl,
    SectionList,
    StyleSheet,
    Image,
    UIManager,
    View,
} from 'react-native';
import { RF, RH, RS, RW } from '../../../core/utils/responsive';
import { getLocalDueDate, getTaskDateLabel } from '../../../core/utils/dateTime';
import { taskTheme } from '../../../core/theme/taskTheme';
import { getErrorMessage } from '../../../core/utils/errorMessage';
import TaskCard from '../components/TaskCard';
import TaskActionsSheet from '../components/TaskActionsSheet';
import TaskCategoryTabs from '../components/TaskCategoryTabs';
import TaskEditorModal from '../components/TaskEditorModal';
import MoveOverdueTasksModal from '../components/MoveOverdueTasksModal';
import ConfirmationModal from '../components/ConfirmationModal';
import VoiceTaskReviewModal, {
    type VoiceTaskReviewHandle,
} from '../components/VoiceTaskReviewModal';
import InternetRequiredSheet from '../components/InternetRequiredSheet';
import HomeTourOverlay, { type HomeTourTarget } from '../components/HomeTourOverlay';
import ReminderHealthBanner from '../components/ReminderHealthBanner';
import ReminderHealthSheet from '../components/ReminderHealthSheet';
import type { ExtractedTask, Task, TaskCategory, TaskDateLabel, TaskSection } from '../home.types';
import useTasks from '../hooks/useTasks';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import FontAwesome5 from '@expo/vector-icons/FontAwesome5';
import * as Crypto from 'expo-crypto';
import AppButton from '../../../components/AppButton';
import AppText from '../../../components/AppText';
import { ensureVoiceSession } from '../../../store/authThunks';
import { useAppDispatch, useAppSelector } from '../../../store/hooks';
import {
    getVoiceUsageLimitNotice,
    isVoiceUsageLimitReason,
    reserveVoiceRequest,
    type VoiceUsageDecision,
} from '../../../core/api/voiceUsageService';
import type { VoiceQuotaSnapshot } from '../../../core/api/voiceQuotaService';
import {
    decrementVoiceQuotaOptimistically,
    selectVoiceQuota,
    setServerVoiceQuota,
} from '../../../store/slices/voiceQuotaSlice';
import {
    fetchVoiceQuotaForTap,
    markVoiceQuotaServerUpdated,
    persistVoiceQuotaCache,
} from '../../../store/voiceQuotaThunks';
import { selectAuth } from '../../../store/slices/authSlice';
import { useFocusEffect, useNavigation } from '@react-navigation/native';
import type { HomeStackParamList } from '../navigation/HomeNavigator';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import {
    claimReminderHealthChecklist,
    getHasReviewedBrandGuidance,
    getReminderHealthPromptsDisabled,
    getHasSeenHomeTour as readHasSeenHomeTour,
    getHasDismissedReminderHealthBanner,
    dismissReminderHealthBanner,
    disableReminderHealthPrompts,
    setHasSeenHomeTour as persistHomeTourCompletion,
} from '../../../core/storage/onboardingStorage';
import {
    subscribeToReminderEligibleTaskSaves,
} from '../../../core/notifications/taskReminderService';
import {
    getReminderHealthStatus,
    needsReminderHealthAttention,
    type ReminderHealthStatus,
} from '../../../core/reminderHealth/reminderHealth';
import {
    isNetworkError,
    isDeviceOffline,
    NETWORK_REQUEST_FAILED_MESSAGE,
} from '../../../core/network/internetAccess';
import type { VoiceWarmupTrigger } from '../../../components/VoiceInputButton';

const sectionOrder: TaskDateLabel[] = ['Overdue', 'Today', 'Tomorrow', 'Upcoming', 'No Date'];
const categories: TaskCategory[] = [...sectionOrder, 'Completed'];

interface VoiceReservationAttempt {
    requestId: string;
    userId: string;
    started: boolean;
    decision: VoiceUsageDecision | null;
    promise: Promise<VoiceUsageDecision> | null;
}

const createCachedQuotaDenial = (quota: VoiceQuotaSnapshot): VoiceUsageDecision => ({
    allowed: false,
    reason: 'daily_user',
    reservationId: null,
    dailyCount: quota.dailyCount,
    dailyLimit: quota.dailyLimit,
    minuteCount: 0,
    minuteLimit: 5,
    globalCount: 0,
    globalLimit: 480,
    resetAt: quota.resetAt,
});

if (Platform.OS === 'android' && UIManager.setLayoutAnimationEnabledExperimental) {
    UIManager.setLayoutAnimationEnabledExperimental(true);
}


const getCategorySections = (
    tasks: Task[],
    category: TaskCategory,
    currentDate: Date,
    delayedCompletedTaskIds: ReadonlySet<string>,
): TaskSection[] => {
    if (category === 'Completed') {
        const completedTasks = tasks.filter(
            task => task.isCompleted && !delayedCompletedTaskIds.has(task.id),
        );
        return completedTasks.length
            ? [{ title: 'Completed', data: completedTasks }]
            : [];
    }

    const categoryTasks = tasks.filter(
        task => getTaskDateLabel(task.dueDate, currentDate) === category,
    );
    const activeTasks = categoryTasks.filter(
        task => !task.isCompleted || delayedCompletedTaskIds.has(task.id),
    );
    const completedTasks = categoryTasks.filter(
        task => task.isCompleted && !delayedCompletedTaskIds.has(task.id),
    );

    return [
        ...(activeTasks.length
            ? [{ title: category, data: activeTasks, dateLabel: category }]
            : []),
        ...(completedTasks.length
            ? [{ title: 'Completed' as const, data: completedTasks, dateLabel: category }]
            : []),
    ];
};


const HomeScreen = () => {
    const navigation = useNavigation<NativeStackNavigationProp<HomeStackParamList>>();
    const dispatch = useAppDispatch();
    const { profile, session } = useAppSelector(selectAuth);
    const voiceQuotaUserId = session?.user.id ?? profile?.userId ?? null;
    const voiceQuota = useAppSelector(state => selectVoiceQuota(state, voiceQuotaUserId));
    const insets = useSafeAreaInsets();
    const [isReminderHealthPromptQueued, setIsReminderHealthPromptQueued] = useState(false);
    const [isReminderHealthSheetOpen, setIsReminderHealthSheetOpen] = useState(false);
    const [hasReviewedBrandGuidance, setHasReviewedBrandGuidance] = useState(false);
    const [hasDismissedReminderHealthBanner, setHasDismissedReminderHealthBanner] =
        useState<boolean | null>(null);
    const [reminderHealthStatus, setReminderHealthStatus] =
        useState<ReminderHealthStatus | null>(null);
    const reminderHealthPromptCheckInProgress = useRef(false);
    const {
        items,
        loading,
        error,
        reload,
        addTasks,
        updateTask,
        updateTasks,
        toggleTaskCompletion,
        deleteTask,
    } = useTasks();
    const [currentDate, setCurrentDate] = useState(() => new Date());
    const [delayedCompletedTaskIds, setDelayedCompletedTaskIds] = useState<Set<string>>(
        () => new Set(),
    );
    const completionTransitionTimers = useRef(
        new Map<string, ReturnType<typeof setTimeout>>(),
    );
    const voiceOverlayRef = useRef<VoiceTaskReviewHandle>(null);
    const voicePreparationPromiseRef = useRef<Promise<boolean> | null>(null);
    const preparedVoiceAttemptRef = useRef<VoiceReservationAttempt | null>(null);
    const voiceReservationAttemptsRef = useRef(
        new Map<string, VoiceReservationAttempt>(),
    );
    const homeFocusedRef = useRef(false);
    const appStateRef = useRef(AppState.currentState);

    const prepareVoiceRecorder = useCallback((trigger: VoiceWarmupTrigger) => {
        if (Platform.OS !== 'android') return Promise.resolve(false);
        const preparation = voiceOverlayRef.current?.prepareRecorderEarly(trigger)
            ?? Promise.resolve(false);
        voicePreparationPromiseRef.current = preparation;
        const clearPreparation = () => {
            if (voicePreparationPromiseRef.current === preparation) {
                voicePreparationPromiseRef.current = null;
            }
        };
        void preparation.then(clearPreparation, clearPreparation);
        return preparation;
    }, []);

    const releaseVoiceRecorder = useCallback(async () => {
        try {
            await voiceOverlayRef.current?.releasePreparedRecorder();
        } catch (error) {
            console.error('[Voice] Could not release the prepared recorder.', error);
        }
    }, []);

    const handleRecorderInvalidated = useCallback(() => {
        if (
            Platform.OS === 'android'
            && homeFocusedRef.current
            && appStateRef.current === 'active'
        ) {
            void prepareVoiceRecorder('recording ended');
        }
    }, [prepareVoiceRecorder]);

    useFocusEffect(useCallback(() => {
        homeFocusedRef.current = true;
        let pendingFrame: number | null = null;
        const scheduleWarmup = (trigger: VoiceWarmupTrigger) => {
            if (pendingFrame !== null) cancelAnimationFrame(pendingFrame);
            pendingFrame = requestAnimationFrame(() => {
                pendingFrame = null;
                if (
                    homeFocusedRef.current
                    && AppState.currentState === 'active'
                ) {
                    appStateRef.current = 'active';
                    void prepareVoiceRecorder(trigger);
                }
            });
        };

        scheduleWarmup('focus');
        const subscription = AppState.addEventListener('change', nextState => {
            appStateRef.current = nextState;
            if (nextState === 'active') {
                scheduleWarmup('app active');
            } else if (nextState === 'background') {
                void releaseVoiceRecorder();
            }
        });

        return () => {
            homeFocusedRef.current = false;
            subscription.remove();
            if (pendingFrame !== null) cancelAnimationFrame(pendingFrame);
            pendingFrame = null;
            void releaseVoiceRecorder();
        };
    }, [prepareVoiceRecorder, releaseVoiceRecorder]));


    const refreshReminderHealth = useCallback(async () => {
        if (Platform.OS !== 'android') return;
        try {
            const [status, brandGuidanceReviewed, bannerDismissed] = await Promise.all([
                getReminderHealthStatus(),
                getHasReviewedBrandGuidance(),
                getHasDismissedReminderHealthBanner(),
            ]);
            setReminderHealthStatus(status);
            setHasReviewedBrandGuidance(brandGuidanceReviewed);
            setHasDismissedReminderHealthBanner(bannerDismissed);
        } catch (healthError) {
            console.error('Could not refresh reminder health.', healthError);
        }
    }, []);

    useFocusEffect(useCallback(() => {
        setCurrentDate(new Date());
        void reload();
        void refreshReminderHealth();
    }, [refreshReminderHealth, reload]));



    useEffect(() => {
        const now = new Date();
        const nextMidnight = new Date(
            now.getFullYear(),
            now.getMonth(),
            now.getDate() + 1,
        );
        const timeout = setTimeout(
            () => setCurrentDate(new Date()),
            nextMidnight.getTime() - now.getTime(),
        );

        return () => clearTimeout(timeout);
    }, [currentDate]);



    useEffect(() => () => {
        completionTransitionTimers.current.forEach(timer => clearTimeout(timer));
        completionTransitionTimers.current.clear();
    }, []);


    
    const handleCompleteTask = useCallback((task: Task) => {
        const existingTimer = completionTransitionTimers.current.get(task.id);
        if (existingTimer) {
            clearTimeout(existingTimer);
            completionTransitionTimers.current.delete(task.id);
        }

        if (task.isCompleted) {
            setDelayedCompletedTaskIds(current => {
                const next = new Set(current);
                next.delete(task.id);
                return next;
            });
        } else {
            setDelayedCompletedTaskIds(current => new Set(current).add(task.id));
            const timer = setTimeout(() => {
                completionTransitionTimers.current.delete(task.id);
                LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
                setDelayedCompletedTaskIds(current => {
                    const next = new Set(current);
                    next.delete(task.id);
                    return next;
                });
            }, 1000);
            completionTransitionTimers.current.set(task.id, timer);
        }

        void toggleTaskCompletion(task);
    }, [toggleTaskCompletion]);


    const [editingTask, setEditingTask] = useState<Task | null>(null);
    const [taskActionTask, setTaskActionTask] = useState<Task | null>(null);
    const [taskToDelete, setTaskToDelete] = useState<Task | null>(null);
    const [isSavingTask, setIsSavingTask] = useState(false);
    const [isCreateTaskOpen, setIsCreateTaskOpen] = useState(false);
    const [isVoiceModalOpen, setIsVoiceModalOpen] = useState(false);
    const [isVoiceOverlayTransitioning, setIsVoiceOverlayTransitioning] = useState(false);
    const [isInternetRequiredOpen, setIsInternetRequiredOpen] = useState(false);
    const [voiceQuotaNotice, setVoiceQuotaNotice] = useState<{
        title: string;
        message: string;
    } | null>(null);
    const [isPreparingVoice, setIsPreparingVoice] = useState(false);
    const [selectedCategory, setSelectedCategory] = useState<TaskCategory>('Today');
    const [isSelectingOverdueTasks, setIsSelectingOverdueTasks] = useState(false);
    const [selectedOverdueTaskIds, setSelectedOverdueTaskIds] = useState<string[]>([]);
    const [isMoveOverdueModalOpen, setIsMoveOverdueModalOpen] = useState(false);
    const [isMovingOverdueTasks, setIsMovingOverdueTasks] = useState(false);
    const [hasSeenHomeTour, setHasSeenHomeTour] = useState<boolean | null>(null);
    const [homeTourStep, setHomeTourStep] = useState<1 | 2 | null>(null);
    const [isCompletingHomeTour, setIsCompletingHomeTour] = useState(false);
    const [tourTargets, setTourTargets] = useState<{
        microphone: HomeTourTarget | null;
        createTask: HomeTourTarget | null;
    }>({
        microphone: null,
        createTask: null,
    });
    const microphoneTargetRef = useRef<React.ElementRef<typeof View>>(null);
    const createTaskTargetRef = useRef<React.ElementRef<typeof View>>(null);
    const isPreparingVoiceRef = useRef(false);
    const voiceTimingStartRef = useRef<number | null>(null);
    const voiceOpenRequestedAtRef = useRef<number | null>(null);
    const voiceInputReadyRef = useRef(false);
    const logVoiceTiming = useCallback((label: string) => {
        const now = Date.now();
        if (label === 'VoiceInputButton mounted') {
            voiceInputReadyRef.current = true;
            const openRequestedAt = voiceOpenRequestedAtRef.current;
            if (openRequestedAt !== null) {
                console.log(
                    `[VOICE_TIMING] open-request-to-VoiceInputButton-ready=${now - openRequestedAt}ms`,
                );
                voiceOpenRequestedAtRef.current = null;
            }
        } else if (label === 'voice modal open requested') {
            voiceOpenRequestedAtRef.current = now;
        } else if (label === 'VoiceInputButton ready') {
            const openRequestedAt = voiceOpenRequestedAtRef.current;
            if (openRequestedAt !== null) {
                console.log(
                    `[VOICE_TIMING] open-request-to-VoiceInputButton-ready=${now - openRequestedAt}ms`,
                );
                voiceOpenRequestedAtRef.current = null;
            }
        }

        const startedAt = voiceTimingStartRef.current;
        if (startedAt === null) {
            if (label.startsWith('warmup ')) {
                console.log(`[VOICE_TIMING] ${label} at=${now}`);
            }
            return;
        }

        const elapsedMs = now - startedAt;
        console.log(`[VOICE_TIMING] ${label} +${elapsedMs}ms`);
        if (label === 'audioRecorder.record() returned') {
            console.log(`[VOICE_TIMING] tap-to-record() total=${elapsedMs}ms`);
            voiceTimingStartRef.current = null;
        }
    }, []);

    const measureTourTarget = useCallback((
        target: 'microphone' | 'createTask',
    ): Promise<HomeTourTarget | null> => new Promise(resolve => {
        const targetRef = target === 'microphone' ? microphoneTargetRef : createTaskTargetRef;
        const targetView = targetRef.current;
        if (!targetView) {
            resolve(null);
            return;
        }

        targetView.measureInWindow((x, y, width, height) => {
            if (width <= 0 || height <= 0) {
                resolve(null);
                return;
            }
            const measuredTarget = { x, y, width, height };
            setTourTargets(current => {
                const previous = current[target];
                if (
                    previous
                    && previous.x === x
                    && previous.y === y
                    && previous.width === width
                    && previous.height === height
                ) return current;

                return {
                    ...current,
                    [target]: measuredTarget,
                };
            });
            resolve(measuredTarget);
        });
    }), []);

    const handleHomeTourNext = useCallback(() => {
        void measureTourTarget('createTask').then(target => {
            if (!target) {
                console.error('Could not measure the create-task button before advancing the Home tour.');
                return;
            }
            setHomeTourStep(2);
        });
    }, [measureTourTarget]);

    useEffect(() => {
        let isMounted = true;
        void readHasSeenHomeTour()
            .then(seen => {
                if (isMounted) setHasSeenHomeTour(seen);
            })
            .catch(error => {
                console.error('Could not read the Home tour completion state.', error);
                if (isMounted) setHasSeenHomeTour(true);
            });

        return () => {
            isMounted = false;
        };
    }, []);

    useEffect(() => subscribeToReminderEligibleTaskSaves(() => {
        setIsReminderHealthPromptQueued(true);
    }), []);

    useEffect(() => {
        if (
            hasSeenHomeTour === false
            && tourTargets.microphone
            && tourTargets.createTask
        ) {
            setHomeTourStep(currentStep => currentStep ?? 1);
        }
    }, [hasSeenHomeTour, tourTargets]);

    useEffect(() => {
        const hasOtherModalOpen = editingTask !== null
            || isCreateTaskOpen
            || isVoiceModalOpen
            || isInternetRequiredOpen
            || isMoveOverdueModalOpen
            || isMovingOverdueTasks
            || taskActionTask !== null
            || taskToDelete !== null
            || voiceQuotaNotice !== null
            || homeTourStep !== null;
        if (
            !isReminderHealthPromptQueued
            || Platform.OS !== 'android'
            || hasOtherModalOpen
            || reminderHealthPromptCheckInProgress.current
        ) return;

        reminderHealthPromptCheckInProgress.current = true;
        void (async () => {
            try {
                const claimed = await claimReminderHealthChecklist();
                if (!claimed) return;
                const [status, brandGuidanceReviewed, promptsDisabled] = await Promise.all([
                    getReminderHealthStatus(),
                    getHasReviewedBrandGuidance(),
                    getReminderHealthPromptsDisabled(),
                ]);
                setReminderHealthStatus(status);
                setHasReviewedBrandGuidance(brandGuidanceReviewed);
                if (
                    !promptsDisabled
                    && needsReminderHealthAttention(status, brandGuidanceReviewed)
                ) {
                    setIsReminderHealthSheetOpen(true);
                }
            } catch (error) {
                console.error('Could not prepare the reminder health checklist.', error);
            } finally {
                reminderHealthPromptCheckInProgress.current = false;
                setIsReminderHealthPromptQueued(false);
            }
        })();
    }, [
        editingTask,
        homeTourStep,
        isReminderHealthPromptQueued,
        isCreateTaskOpen,
        isMoveOverdueModalOpen,
        isMovingOverdueTasks,
        isVoiceModalOpen,
        isInternetRequiredOpen,
        taskActionTask,
        taskToDelete,
        voiceQuotaNotice,
    ]);



    const categoryCounts = useMemo(() => {
        const counts = new Map<TaskCategory, number>(
            categories.map(category => [category, 0]),
        );
        for (const task of items) {
            const category = getTaskDateLabel(task.dueDate, currentDate);
            counts.set(category, (counts.get(category) ?? 0) + 1);
            if (task.isCompleted && !delayedCompletedTaskIds.has(task.id)) {
                counts.set('Completed', (counts.get('Completed') ?? 0) + 1);
            }
        }
        return counts;
    }, [currentDate, delayedCompletedTaskIds, items]);

    const sections = useMemo(
        () => getCategorySections(items, selectedCategory, currentDate, delayedCompletedTaskIds),
        [currentDate, delayedCompletedTaskIds, items, selectedCategory],
    );
    const showReminderHealthBanner = Platform.OS === 'android'
        && reminderHealthStatus !== null
        && hasDismissedReminderHealthBanner === false
        && needsReminderHealthAttention(reminderHealthStatus, hasReviewedBrandGuidance);
    const selectedOverdueTasks = useMemo(
        () => items.filter(task => (
            selectedOverdueTaskIds.includes(task.id)
            && getTaskDateLabel(task.dueDate, currentDate) === 'Overdue'
        )),
        [currentDate, items, selectedOverdueTaskIds],
    );

    const handleCategorySelect = (category: TaskCategory) => {
        setSelectedCategory(category);
        setIsSelectingOverdueTasks(false);
        setSelectedOverdueTaskIds([]);
    };

    const handleDismissReminderHealthBanner = async () => {
        try {
            await dismissReminderHealthBanner();
            setHasDismissedReminderHealthBanner(true);
        } catch (dismissError) {
            console.error('Could not dismiss the reminder health banner.', dismissError);
            Alert.alert('Could not save this setting', 'Please try again.');
        }
    };

    const toggleOverdueTaskSelection = (taskId: string) => {
        setSelectedOverdueTaskIds(current => current.includes(taskId)
            ? current.filter(id => id !== taskId)
            : [...current, taskId]);
    };

    const cancelOverdueTaskSelection = () => {
        setIsSelectingOverdueTasks(false);
        setSelectedOverdueTaskIds([]);
    };

    const handleMoveSelectedTasks = async (dueDate: string | null): Promise<boolean> => {
        if (isMovingOverdueTasks) return false;
        const selectedTasks = selectedOverdueTasks;
        if (!selectedTasks.length) return false;

        setIsMovingOverdueTasks(true);
        try {
            const tasksToMove = selectedTasks.map(task => ({
                ...task,
                dueDate,
                dueTime: dueDate ? task.dueTime : null,
                reminderEnabled: Boolean(
                    dueDate
                    && task.reminderEnabled
                    && task.dueTime
                    && getLocalDueDate(dueDate, task.dueTime).getTime() > Date.now(),
                ),
                dateAmbiguous: false,
                ambiguityNote: undefined,
                notificationId: null,
            }));

            if (!await updateTasks(tasksToMove)) return false;

            setIsMoveOverdueModalOpen(false);
            cancelOverdueTaskSelection();
            return true;
        } finally {
            setIsMovingOverdueTasks(false);
        }
    };

    const handleSaveTask = async (changes: ExtractedTask): Promise<boolean> => {
        try {
            setIsSavingTask(true);
            const isSaved = editingTask
                ? await updateTask({ ...editingTask, ...changes })
                : await addTasks([changes]);
            if (!isSaved) return false;
            setEditingTask(null);
            setIsCreateTaskOpen(false);
            return true;
        } finally {
            setIsSavingTask(false);
        }
    };

    const handleCompleteHomeTour = async () => {
        if (isCompletingHomeTour) return;
        setIsCompletingHomeTour(true);
        try {
            await persistHomeTourCompletion();
            setHasSeenHomeTour(true);
            setHomeTourStep(null);
        } catch (error) {
            console.error('Could not save the Home tour completion state.', error);
            Alert.alert('Could not save progress', 'Please try again to close the tour.');
        } finally {
            setIsCompletingHomeTour(false);
        }
    };



    const showInternetRequiredSheet = useCallback(() => {
        setIsInternetRequiredOpen(true);
    }, []);

    const showVoiceNetworkError = useCallback(async (error: unknown) => {
        if (isNetworkError(error)) {
            if (await isDeviceOffline()) {
                showInternetRequiredSheet();
            } else {
                Alert.alert('Connection issue', NETWORK_REQUEST_FAILED_MESSAGE);
            }
            return;
        }
        Alert.alert('Could not start voice input', getErrorMessage(error));
    }, [showInternetRequiredSheet]);

    const createVoiceAttempt = useCallback(async (): Promise<VoiceReservationAttempt | null> => {
        let userId = voiceQuotaUserId;
        let quota = voiceQuota?.userId === userId ? voiceQuota : null;
        let quotaSource = quota ? 'redux' : 'server-fetch';

        try {
            if (!userId) {
                logVoiceTiming('quota session bootstrap started');
                const userSession = await dispatch(ensureVoiceSession());
                userId = userSession.user.id;
                logVoiceTiming('quota session bootstrap completed');
            }

            if (quota && Date.parse(quota.resetAt) <= Date.now()) quota = null;
            if (!quota) {
                quotaSource = 'server-fetch';
                logVoiceTiming('quota cache miss; blocking quota fetch started');
                quota = await dispatch(fetchVoiceQuotaForTap(userId));
                logVoiceTiming('quota cache miss; blocking quota fetch completed');
            } else if (quota.remaining === 0) {
                quotaSource = 'server-refresh';
                logVoiceTiming('zero-quota refresh started (timeout=1500ms)');
                try {
                    quota = await dispatch(fetchVoiceQuotaForTap(userId, 1500));
                    logVoiceTiming('zero-quota refresh completed');
                } catch (error) {
                    logVoiceTiming('zero-quota refresh failed; trusting cached zero');
                    const cachedQuota = voiceQuota?.userId === userId ? voiceQuota : null;
                    if (!cachedQuota || Date.parse(cachedQuota.resetAt) <= Date.now()) {
                        throw error;
                    }
                    setVoiceQuotaNotice(getVoiceUsageLimitNotice(
                        createCachedQuotaDenial(cachedQuota),
                    ));
                    return null;
                }
            }

            if (quota.remaining <= 0) {
                setVoiceQuotaNotice(getVoiceUsageLimitNotice(
                    createCachedQuotaDenial(quota),
                ));
                return null;
            }

            const attempt: VoiceReservationAttempt = {
                requestId: Crypto.randomUUID(),
                userId,
                started: false,
                decision: null,
                promise: null,
            };
            voiceReservationAttemptsRef.current.set(attempt.requestId, attempt);
            logVoiceTiming(
                `quota accepted source=${quotaSource} (remaining=${quota.remaining})`,
            );
            return attempt;
        } catch (error) {
            console.error('[Voice quota] Could not obtain a quota snapshot.', error);
            await showVoiceNetworkError(error);
            return null;
        }
    }, [
        dispatch,
        logVoiceTiming,
        showVoiceNetworkError,
        voiceQuota,
        voiceQuotaUserId,
    ]);

    const prepareVoiceAttempt = useCallback(async (): Promise<string | null> => {
        const preparedAttempt = preparedVoiceAttemptRef.current;
        if (preparedAttempt && preparedAttempt.userId === voiceQuotaUserId) {
            preparedVoiceAttemptRef.current = null;
            return preparedAttempt.requestId;
        }

        const attempt = await createVoiceAttempt();
        return attempt?.requestId ?? null;
    }, [createVoiceAttempt, voiceQuotaUserId]);

    const requestVoiceReservation = useCallback((
        attempt: VoiceReservationAttempt,
        retry = false,
    ): Promise<VoiceUsageDecision> => {
        if (attempt.decision) return Promise.resolve(attempt.decision);
        if (attempt.promise && !retry) return attempt.promise;
        if (!attempt.started) {
            attempt.started = true;
            dispatch(decrementVoiceQuotaOptimistically({
                userId: attempt.userId,
                at: Date.now(),
            }));
            void dispatch(persistVoiceQuotaCache(attempt.userId));
        }

        const startedAt = Date.now();
        console.log('[VOICE_TIMING] background reservation started');
        const promise = reserveVoiceRequest(
            attempt.requestId,
            logVoiceTiming,
        ).then(decision => {
            attempt.decision = decision;
            markVoiceQuotaServerUpdated(attempt.userId);
            const snapshot: VoiceQuotaSnapshot = {
                userId: attempt.userId,
                dailyCount: decision.dailyCount,
                dailyLimit: decision.dailyLimit,
                remaining: Math.max(decision.dailyLimit - decision.dailyCount, 0),
                resetAt: decision.resetAt,
                fetchedAt: Date.now(),
            };
            dispatch(setServerVoiceQuota(snapshot));
            void dispatch(persistVoiceQuotaCache(attempt.userId));
            console.log(
                `[VOICE_TIMING] background reservation returned in ${Date.now() - startedAt}ms (allowed=${decision.allowed})`,
            );
            return decision;
        }).catch(error => {
            console.error('[Voice] Background reservation failed.', error);
            console.log(
                `[VOICE_TIMING] background reservation failed in ${Date.now() - startedAt}ms`,
            );
            throw error;
        });
        attempt.promise = promise;
        return promise;
    }, [dispatch, logVoiceTiming]);

    const startVoiceReservation = useCallback((requestId: string) => {
        const attempt = voiceReservationAttemptsRef.current.get(requestId);
        if (!attempt) {
            return Promise.reject(new Error('The voice recording attempt is unavailable.'));
        }
        return requestVoiceReservation(attempt);
    }, [requestVoiceReservation]);

    const ensureVoiceReservation = useCallback(async (requestId: string) => {
        const attempt = voiceReservationAttemptsRef.current.get(requestId);
        if (!attempt) throw new Error('The voice recording attempt is unavailable.');
        if (attempt.decision) return attempt.decision;
        if (!attempt.promise) return requestVoiceReservation(attempt);

        try {
            return await attempt.promise;
        } catch {
            console.log('[VOICE_TIMING] stop-triggered reservation retry started');
            return requestVoiceReservation(attempt, true);
        }
    }, [requestVoiceReservation]);

    const handleConfirmVoiceTasks = async (tasks: ExtractedTask[]) => addTasks(tasks);
    const handleVoicePress = async () => {
        voiceTimingStartRef.current = Date.now();
        logVoiceTiming('home voice button tapped');
        void prepareVoiceRecorder('tap');
        if (isPreparingVoiceRef.current) return;

        isPreparingVoiceRef.current = true;
        setIsPreparingVoice(true);
        try {
            logVoiceTiming('local quota check started');
            const attempt = await createVoiceAttempt();
            logVoiceTiming('local quota check completed');
            if (!attempt) {
                voiceTimingStartRef.current = null;
                return;
            }
            preparedVoiceAttemptRef.current = attempt;
            setIsVoiceModalOpen(true);
            logVoiceTiming('voice modal open requested');
            if (voiceInputReadyRef.current) logVoiceTiming('VoiceInputButton ready');
        } catch (error) {
            console.error('Could not prepare a local voice attempt.', error);
            await showVoiceNetworkError(error);
            voiceTimingStartRef.current = null;
        } finally {
            isPreparingVoiceRef.current = false;
            setIsPreparingVoice(false);
        }
    };




    const renderListHeader = () => (
        <View>
            <View style={styles.titleRow}>
                <View style={styles.brand}>
                    <Image
                        source={require('../../../assets/images/Logo.png')}
                        style={styles.brandLogo}
                        accessibilityLabel="VoxList Ai logo"
                    />
                    <View style={styles.brandCopy}>
                        <AppText style={styles.title}>Voxlist AI</AppText>
                        <AppText style={styles.subtitle}>Turn your thoughts into tasks</AppText>
                    </View>
                </View>
                <View style={styles.headerActions}>
                    <AppButton
                        style={styles.settingsButton}
                        onPress={() => navigation.navigate('Settings')}
                        accessibilityRole="button"
                        accessibilityLabel="Open settings"
                    >
                        <FontAwesome5 name="cog" size={RS(19)} color={taskTheme.colors.text} />
                    </AppButton>
                    <View
                        ref={createTaskTargetRef}
                        collapsable={false}
                        onLayout={() => { void measureTourTarget('createTask'); }}
                    >
                        <AppButton
                            style={styles.addButton}
                            onPress={() => setIsCreateTaskOpen(true)}
                            accessibilityRole="button"
                            accessibilityLabel="Create a task"
                        >
                            <AppText style={styles.addButtonText}>+</AppText>
                        </AppButton>
                    </View>
                </View>
            </View>

            <View style={styles.listHeading}>
                <AppText style={styles.listTitle}>Your tasks</AppText>
                <AppText style={styles.taskCount}>{items.length}</AppText>
            </View>

            {showReminderHealthBanner ? (
                <ReminderHealthBanner
                    onOpen={() => setIsReminderHealthSheetOpen(true)}
                    onDismiss={() => void handleDismissReminderHealthBanner()}
                />
            ) : null}

            <TaskCategoryTabs
                categories={categories}
                counts={categoryCounts}
                selectedCategory={selectedCategory}
                onSelect={handleCategorySelect}
            />

            {error ? (
                <View style={styles.errorNotice}>
                    <AppText style={styles.errorText}>{error}</AppText>
                    <AppButton onPress={() => void reload()} accessibilityRole="button">
                        <AppText style={styles.retryText}>Try again</AppText>
                    </AppButton>
                </View>
            ) : null}
        </View>
    );




    return (
        <View style={styles.screenRoot}>
        <SafeAreaView
            edges={['top', 'left', 'right']}
            style={styles.safeArea}
            accessibilityElementsHidden={isVoiceModalOpen || isVoiceOverlayTransitioning}
            importantForAccessibility={
                isVoiceModalOpen || isVoiceOverlayTransitioning
                    ? 'no-hide-descendants'
                    : 'auto'
            }
        >
            <KeyboardAvoidingView
                style={styles.flex}
                behavior={Platform.OS === 'ios' ? 'padding' : undefined}
            >
                <SectionList
                    sections={sections}
                    extraData={{ items, isSelectingOverdueTasks, selectedOverdueTaskIds }}
                    keyExtractor={task => `${task.id}-${task.isCompleted ? 'completed' : 'active'}`}
                    renderItem={({ item, section }) => (
                        <TaskCard
                            task={item}
                            dateLabel={section.dateLabel ?? getTaskDateLabel(item.dueDate, currentDate)}
                            onPress={task => navigation.navigate('TaskDetails', {
                                taskId: task.id,
                                initialTask: task,
                            })}
                            onLongPress={setTaskActionTask}
                            onComplete={handleCompleteTask}
                            selectionMode={isSelectingOverdueTasks && !item.isCompleted}
                            selected={selectedOverdueTaskIds.includes(item.id)}
                            onSelect={() => toggleOverdueTaskSelection(item.id)}
                        />
                    )}
                    renderSectionHeader={({ section }) => section.title === 'Overdue' ? (
                        <View style={styles.overdueSectionHeader}>
                            {isSelectingOverdueTasks ? (
                                <>
                                    <AppText style={styles.selectionCount}>
                                        {selectedOverdueTasks.length} selected
                                    </AppText>
                                    <AppButton
                                        style={styles.selectionCancelButton}
                                        onPress={cancelOverdueTaskSelection}
                                    >
                                        <AppText style={styles.selectionCancelText}>Cancel</AppText>
                                    </AppButton>
                                    <AppButton
                                        style={[
                                            styles.selectionMoveButton,
                                            selectedOverdueTasks.length === 0 && styles.selectionMoveDisabled,
                                        ]}
                                        onPress={() => setIsMoveOverdueModalOpen(true)}
                                        disabled={selectedOverdueTasks.length === 0}
                                    >
                                        <AppText style={styles.selectionMoveText}>Move selected</AppText>
                                    </AppButton>
                                </>
                            ) : (
                                <View style={{ justifyContent: 'space-between', flexDirection: 'row', alignItems: 'center', width: '100%' }}>
                                    <AppText
                                        style={[styles.sectionTitle, styles.overdueSectionTitle]}
                                    >
                                        {section.title}
                                    </AppText>
                                    <AppButton
                                        style={styles.moveOverdueButton}
                                        onPress={() => setIsSelectingOverdueTasks(true)}
                                        accessibilityRole="button"
                                    >
                                        <AppText style={styles.moveOverdueButtonText}>Move tasks</AppText>
                                    </AppButton>
                                </View>
                            )}
                        </View>
                    ) : (
                        <AppText style={styles.sectionTitle}>{section.title}</AppText>
                    )}
                    ListHeaderComponent={renderListHeader()}
                    ListEmptyComponent={
                        loading ? undefined : (
                            <View style={styles.emptyState}>
                                <AppText style={styles.emptyText}>
                                    No {selectedCategory.toLowerCase()} tasks.
                                </AppText>
                            </View>
                        )
                    }

                    contentContainerStyle={styles.content}
                    stickySectionHeadersEnabled={false}
                    keyboardShouldPersistTaps="handled"
                    refreshControl={
                        <RefreshControl
                            refreshing={false}
                            onRefresh={() => void reload()}
                            tintColor={taskTheme.colors.primary}
                        />
                    }
                />

            </KeyboardAvoidingView>

            <TaskActionsSheet
                task={taskActionTask}
                onClose={() => setTaskActionTask(null)}
                onEdit={task => {
                    setTaskActionTask(null);
                    setEditingTask(task);
                }}
                onDelete={task => {
                    setTaskActionTask(null);
                    setTaskToDelete(task);
                }}
            />
            <ConfirmationModal
                visible={taskToDelete !== null}
                title="Delete this task?"
                message={taskToDelete?.title ?? ''}
                confirmText="Delete"
                confirmVariant="danger"
                onCancel={() => setTaskToDelete(null)}
                onConfirm={() => {
                    const task = taskToDelete;
                    setTaskToDelete(null);
                    if (task) void deleteTask(task);
                }}
            />

            <View
                ref={microphoneTargetRef}
                collapsable={false}
                onLayout={() => { void measureTourTarget('microphone'); }}
                style={[
                    styles.floatingVoiceButtonTarget,
                    { bottom: insets.bottom + RH(taskTheme.spacing.xl) },
                ]}
            >
                <AppButton
                    style={styles.floatingVoiceButton}
                    onPress={handleVoicePress}
                    disabled={isPreparingVoice}
                    accessibilityRole="button"
                    accessibilityLabel={isPreparingVoice
                        ? 'Preparing voice input'
                        : 'Create tasks by voice'}
                >
                    {isPreparingVoice
                        ? <ActivityIndicator size={RS(30)} color="white" />
                        : <FontAwesome5 name="microphone" size={RS(26)} color="white" />}
                </AppButton>
            </View>

            <TaskEditorModal
                key={editingTask?.id ?? (isCreateTaskOpen ? 'create' : 'closed')}
                task={editingTask}
                visible={editingTask !== null || isCreateTaskOpen}
                saving={isSavingTask}
                modalTitle={editingTask ? 'Edit task' : 'Create a task'}
                onCancel={() => {
                    setEditingTask(null);
                    setIsCreateTaskOpen(false);
                }}
                onSave={handleSaveTask}
            />
            <MoveOverdueTasksModal
                visible={isMoveOverdueModalOpen}
                selectedCount={selectedOverdueTasks.length}
                moving={isMovingOverdueTasks}
                onCancel={() => setIsMoveOverdueModalOpen(false)}
                onMove={handleMoveSelectedTasks}
            />
            <InternetRequiredSheet
                visible={isInternetRequiredOpen}
                onClose={() => setIsInternetRequiredOpen(false)}
            />
            <ConfirmationModal
                visible={voiceQuotaNotice !== null}
                title={voiceQuotaNotice?.title ?? ''}
                message={voiceQuotaNotice?.message ?? ''}
                confirmText="Got it"
                onConfirm={() => setVoiceQuotaNotice(null)}
            />
            {homeTourStep && tourTargets.microphone && tourTargets.createTask ? (
                <HomeTourOverlay
                    step={homeTourStep}
                    microphoneTarget={tourTargets.microphone}
                    createTaskTarget={tourTargets.createTask}
                    isCompleting={isCompletingHomeTour}
                    onNext={handleHomeTourNext}
                    onDismiss={() => void handleCompleteHomeTour()}
                />
            ) : null}
            <ReminderHealthSheet
                visible={isReminderHealthSheetOpen}
                onDontRemindAgain={() => {
                    void disableReminderHealthPrompts()
                        .catch(error => {
                            console.error('Could not save reminder health prompt preference.', error);
                            Alert.alert(
                                'Could not save this setting',
                                'Please try again.',
                            );
                        });
                }}
                onClose={() => {
                    setIsReminderHealthSheetOpen(false);
                    void refreshReminderHealth();
                }}
            />
        </SafeAreaView>
        <VoiceTaskReviewModal
            ref={voiceOverlayRef}
            visible={isVoiceModalOpen}
            onVoiceTiming={logVoiceTiming}
            onTransitioningChange={setIsVoiceOverlayTransitioning}
            onRecorderInvalidated={handleRecorderInvalidated}
            onPrepareVoiceAttempt={prepareVoiceAttempt}
            onStartVoiceReservation={startVoiceReservation}
            onEnsureVoiceReservation={ensureVoiceReservation}
            onNetworkUnavailable={showInternetRequiredSheet}
            onQuotaReached={decision => {
                if (isVoiceUsageLimitReason(decision.reason)) {
                    setVoiceQuotaNotice(getVoiceUsageLimitNotice(decision));
                }
            }}
            onClose={() => {
                setIsVoiceModalOpen(false);
                preparedVoiceAttemptRef.current = null;
                voiceReservationAttemptsRef.current.clear();
            }}
            onConfirm={handleConfirmVoiceTasks}
        />
        </View>
    );
};


const styles = StyleSheet.create({
    screenRoot: {
        flex: 1,
        position: 'relative',
    },
    safeArea: {
        flex: 1,
        backgroundColor: taskTheme.colors.background,
    },
    flex: {
        flex: 1,
    },
    content: {
        flexGrow: 1,
        paddingHorizontal: RW(taskTheme.spacing.xl),
        paddingTop: RH(20),
        paddingBottom: RH(100),
    },
    titleRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: "space-between",
        gap: RW(taskTheme.spacing.md),
    },
    brand: {
        flex: 1,
        minWidth: 0,
        flexDirection: 'row',
        alignItems: 'center',
        gap: RW(taskTheme.spacing.sm),
    },
    brandLogo: {
        width: RS(42),
        height: RS(42),
        // borderRadius: RS(12),
    },
    brandCopy: {
        flex: 1,
        minWidth: 0,
    },
    headerActions: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: RW(taskTheme.spacing.sm),
    },
    settingsButton: {
        width: RS(44),
        height: RS(44),
        alignItems: 'center',
        justifyContent: 'center',
        borderRadius: RS(22),
        backgroundColor: taskTheme.colors.surface,
        borderWidth: 1,
        borderColor: taskTheme.colors.border,
    },
    title: {
        color: taskTheme.colors.text,
        fontSize: RF(20),
        fontWeight: 'bold',
        lineHeight: RF(20),

    },
    subtitle: {
        color: taskTheme.colors.textSecondary,
        fontSize: RF(11),
        letterSpacing: -0.5,
        lineHeight: RF(16),
    },
    addButton: {
        width: RS(44),
        height: RS(44),
        alignItems: 'center',
        justifyContent: 'center',
        borderRadius: RS(22),
        backgroundColor: taskTheme.colors.primary,
    },
    addButtonText: {
        color: taskTheme.colors.white,
        fontSize: RF(28),
        lineHeight: RF(31),
        fontWeight: '400',
    },
    listHeading: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: RW(taskTheme.spacing.sm),
        marginTop: RH(taskTheme.spacing.xxl),
        marginBottom: RH(taskTheme.spacing.md),
    },
    overdueSectionHeader: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: RW(taskTheme.spacing.sm),
        marginTop: RH(taskTheme.spacing.lg),
        marginBottom: RH(taskTheme.spacing.sm),
    },
    overdueSectionTitle: {
        marginTop: 0,
        marginBottom: 0,
    },
    moveOverdueButton: {
        minHeight: RH(36),
        justifyContent: 'center',
        paddingHorizontal: RW(taskTheme.spacing.sm),
    },
    moveOverdueButtonText: {
        color: taskTheme.colors.danger,
        fontSize: RF(15),
        fontWeight: '700',
    },
    selectionCount: {
        flex: 1,
        color: taskTheme.colors.textSecondary,
        fontSize: RF(15),
        fontWeight: '600',
    },
    selectionCancelButton: {
        minHeight: RH(40),
        justifyContent: 'center',
        paddingHorizontal: RW(taskTheme.spacing.sm),
    },
    selectionCancelText: {
        color: taskTheme.colors.textSecondary,
        fontSize: RF(15),
        fontWeight: '600',
    },
    selectionMoveButton: {
        minHeight: RH(40),
        justifyContent: 'center',
        paddingHorizontal: RW(taskTheme.spacing.sm),
    },
    selectionMoveDisabled: {
        opacity: 0.5,
    },
    selectionMoveText: {
        color: taskTheme.colors.danger,
        fontSize: RF(15),
        fontWeight: '700',
    },
    listTitle: {
        color: taskTheme.colors.text,
        fontSize: RF(20),
        fontWeight: '800',

    },
    taskCount: {
        color: taskTheme.colors.textSecondary,
        fontSize: RF(13),
        fontWeight: '600',
    },
    sectionTitle: {
        color: taskTheme.colors.textSecondary,
        fontSize: RF(13),
        fontWeight: '700',
        textTransform: 'uppercase',
        letterSpacing: 0.8,
        marginTop: RH(taskTheme.spacing.lg),
        marginBottom: RH(taskTheme.spacing.sm),
    },
    emptyText: {
        color: taskTheme.colors.textSecondary,
        fontSize: RF(14),
        lineHeight: RF(20),
        textAlign: 'center',
    },
    errorNotice: {
        marginTop: RH(taskTheme.spacing.md),
        gap: RH(taskTheme.spacing.xs),
    },
    errorText: {
        color: taskTheme.colors.danger,
        fontSize: RF(13),
        lineHeight: RF(19),
    },
    retryText: {
        color: taskTheme.colors.primary,
        fontSize: RF(13),
        fontWeight: '700',
    },
    emptyState: {
        flex: 1,
        alignItems: 'center',
        justifyContent: 'center',
        paddingHorizontal: RW(taskTheme.spacing.lg),
    },
    floatingVoiceButtonTarget: {
        position: 'absolute',
        right: RW(taskTheme.spacing.xl),
        width: RS(60),
        height: RS(60),
    },
    floatingVoiceButton: {
        width: '100%',
        height: '100%',
        alignItems: 'center',
        justifyContent: 'center',
        borderRadius: RS(30),
        backgroundColor: taskTheme.colors.primary,
        elevation: 6,
        shadowColor: '#000000',
        shadowOffset: { width: 0, height: 3 },
        shadowOpacity: 0.25,
        shadowRadius: 4,
    },
    floatingVoiceIcon: {
        color: taskTheme.colors.white,
        fontSize: RF(25),
    },
});

export default HomeScreen;
