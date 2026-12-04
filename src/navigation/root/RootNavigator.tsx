import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
    ActivityIndicator,
    AppState,
    Platform,
    StyleSheet,
    View,
} from 'react-native';
import {
    NavigationContainer,
    useNavigationContainerRef,
    type NavigatorScreenParams,
} from '@react-navigation/native';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import * as SplashScreen from 'expo-splash-screen';
import * as Network from 'expo-network';
import * as Notifications from 'expo-notifications';
import StackNavigator from '../main/Stack/StackNavigator';
import type { MainStackParamList } from '../main/Stack/StackNavigator';
import OnboardingNavigator from '../../screens/onboarding/navigation/OnboardingNavigator';
import AppButton from '../../components/AppButton';
import AppText from '../../components/AppText';
import { taskTheme } from '../../core/theme/taskTheme';
import { RF, RH, RS, RW } from '../../core/utils/responsive';
import {
    getHasCompletedOnboarding,
    setHasCompletedOnboarding as persistOnboardingCompletion,
} from '../../core/storage/onboardingStorage';
import { syncTasksForUser } from '../../core/storage/taskSyncService';
import {
    hydrateAuthProfile,
    ensureVoiceSession,
    initializeAuth,
    refreshAuthSession,
} from '../../store/authThunks';
import { selectAuth } from '../../store/slices/authSlice';
import { useAppDispatch, useAppSelector } from '../../store/hooks';
import {
    hydrateVoiceQuota,
    refreshVoiceQuota,
} from '../../store/voiceQuotaThunks';

export type RootStackParamList = {
    Onboarding: undefined;
    Main: NavigatorScreenParams<MainStackParamList>;
};



const Stack = createNativeStackNavigator<RootStackParamList>();

const RootNavigator = () => {
    const dispatch = useAppDispatch();
    const { profile, session } = useAppSelector(selectAuth);
    const navigationRef = useNavigationContainerRef<RootStackParamList>();
    const [hasCompletedOnboarding, setHasCompletedOnboarding] = useState<boolean | null>(null);
    const [onboardingStorageError, setOnboardingStorageError] = useState(false);
    const [notificationStartupResolved, setNotificationStartupResolved] = useState(false);
    const [notificationStartupTaskId, setNotificationStartupTaskId] = useState<string | null>(null);
    const pendingNotificationTaskId = useRef<string | null>(null);

    const loadOnboardingState = useCallback(async () => {
        setOnboardingStorageError(false);
        try {
            const completed = await getHasCompletedOnboarding();
            setHasCompletedOnboarding(completed);
            if (!completed) {
                void SplashScreen.hideAsync().catch(error => {
                    console.error('Could not hide the splash screen before onboarding.', error);
                });
            }
        } catch (error) {
            console.error('Could not read the onboarding completion state.', error);
            setOnboardingStorageError(true);
            void SplashScreen.hideAsync().catch(hideError => {
                console.error('Could not hide the splash screen after an onboarding storage error.', hideError);
            });
        }
    }, []);



    useEffect(() => {
        void loadOnboardingState();
    }, [loadOnboardingState]);

    useEffect(() => {
        void Notifications.getLastNotificationResponseAsync()
            .then(response => {
                if (!response) return;
                const taskId = response.notification.request.content.data?.taskId;
                if (
                    response.actionIdentifier === Notifications.DEFAULT_ACTION_IDENTIFIER
                    && typeof taskId === 'string'
                    && taskId.length > 0
                ) {
                    setNotificationStartupTaskId(taskId);
                }
                void Notifications.clearLastNotificationResponseAsync().catch(error => {
                    console.error('Could not clear the handled notification response.', error);
                });
            })
            .catch(error => {
                console.error('Could not read the initial notification response.', error);
            })
            .finally(() => {
                setNotificationStartupResolved(true);
            });
    }, []);

    const navigateToTask = useCallback((taskId: string) => {
        if (hasCompletedOnboarding !== true || !navigationRef.isReady()) {
            pendingNotificationTaskId.current = taskId;
            return;
        }

        pendingNotificationTaskId.current = null;
        navigationRef.reset({
            index: 0,
            routes: [{
                name: 'Main',
                params: {
                    screen: 'HomeFlow',
                    params: {
                        state: {
                            index: 1,
                            routes: [
                                { name: 'Home' },
                                { name: 'TaskDetails', params: { taskId } },
                            ],
                        },
                    },
                },
            }],
        });
    }, [hasCompletedOnboarding, navigationRef]);



    

    useEffect(() => {
        const subscription = Notifications.addNotificationResponseReceivedListener(response => {
            const { actionIdentifier, notification } = response;
            const taskId = notification.request.content.data?.taskId;
            if (
                actionIdentifier === Notifications.DEFAULT_ACTION_IDENTIFIER
                && typeof taskId === 'string'
                && taskId.length > 0
            ) {
                navigateToTask(taskId);
            }

            void Notifications.clearLastNotificationResponseAsync().catch(error => {
                console.error('Could not clear the handled notification response.', error);
            });
        });

        return () => subscription.remove();
    }, [navigateToTask]);

    const handleNavigationReady = useCallback(() => {
        if (notificationStartupTaskId) {
            void SplashScreen.hideAsync().catch(error => {
                console.error('Could not hide the splash screen for task notification navigation.', error);
            });
        }
        if (hasCompletedOnboarding !== true) return;
        const taskId = pendingNotificationTaskId.current;
        if (taskId) navigateToTask(taskId);
    }, [hasCompletedOnboarding, navigateToTask, notificationStartupTaskId]);

    useEffect(() => {
        if (hasCompletedOnboarding !== true) return;
        const taskId = pendingNotificationTaskId.current;
        if (taskId) navigateToTask(taskId);
    }, [hasCompletedOnboarding, navigateToTask]);

    useEffect(() => {
        void dispatch(hydrateAuthProfile()).then(() => {
            void dispatch(initializeAuth());
        });
    }, [dispatch]);

    const voiceQuotaUserId = session?.user.id ?? profile?.userId ?? null;

    useEffect(() => {
        if (!voiceQuotaUserId) return;
        void dispatch(hydrateVoiceQuota(voiceQuotaUserId));
    }, [dispatch, voiceQuotaUserId]);

    useEffect(() => {
        const sessionUserId = session?.user.id;
        if (!sessionUserId) return;

        void dispatch(refreshVoiceQuota(sessionUserId, true));
        const subscription = AppState.addEventListener('change', state => {
            if (state === 'active') {
                void dispatch(refreshVoiceQuota(sessionUserId));
            }
        });
        return () => subscription.remove();
    }, [dispatch, session?.user.id, session?.user.is_anonymous]);

    const userId = profile && !profile.isAnonymous
        ? profile.userId
        : null;


    useEffect(() => {
        const sync = () => {
            if (!userId) return;
            void dispatch(refreshAuthSession()).then(() => syncTasksForUser(userId)).catch(error => {
                console.error('Task sync failed; local changes are still saved.', error);
            });
        };

        let isOnline = false;
        let offlineTimer: ReturnType<typeof setTimeout> | null = null;
        const appStateSubscription = AppState.addEventListener('change', state => {
            if (state === 'active') {
                if (isOnline) sync();
            }
        });

        const clearOfflineTimer = () => {
            if (offlineTimer) {
                clearTimeout(offlineTimer);
                offlineTimer = null;
            }
        };

        const updateNetworkState = (
            state: Network.NetworkState,
            source: 'initial' | 'listener',
        ) => {
            console.log(`[NETWORK_DEBUG] RootNavigator ${source} state: ${JSON.stringify(state)}`);
            const wasOnline = isOnline;

            // Hard offline: radio is down. Trust this immediately.
            if (state.isConnected === false) {
                clearOfflineTimer();
                isOnline = false;
                return;
            }

            // TEMP-TEST: Preserve the reachability-based offline timer for rollback.
            // Connected, but reachability says false: on cellular this is
            // often a transient validation delay, not a real outage.
            // Wait a few seconds before actually marking offline, in case
            // a newer event clears it first.
            // if (state.isConnected === true && state.isInternetReachable === false) {
            //     clearOfflineTimer();
            //     offlineTimer = setTimeout(() => {
            //         isOnline = false;
            //     }, 4000);
            //     return;
            // }

            // TEMP-TEST: Treat every state except isConnected === false as online.
            clearOfflineTimer();
            isOnline = true;
            if (isOnline && !wasOnline) sync();
        };

        const networkSubscription = userId
            ? Network.addNetworkStateListener(state => updateNetworkState(state, 'listener'))
            : null;
        if (userId) {
            void Network.getNetworkStateAsync()
                .then(state => updateNetworkState(state, 'initial'))
                .catch(error => {
                    console.error('Could not determine network availability for task sync.', error);
                });
        }

        return () => {
            clearOfflineTimer();
            networkSubscription?.remove();
            appStateSubscription.remove();
        };
    }, [dispatch, userId]);






    if (hasCompletedOnboarding === null || !notificationStartupResolved) {
        return (
            <View style={styles.startupState}>
                {onboardingStorageError ? (
                    <>
                        <AppText style={styles.startupTitle}>Could not load setup</AppText>
                        <AppText style={styles.startupMessage}>
                            Check your device storage, then try again.
                        </AppText>
                        <AppButton style={styles.retryButton} onPress={() => void loadOnboardingState()}>
                            <AppText style={styles.retryButtonText}>Try again</AppText>
                        </AppButton>
                    </>
                ) : (
                    <ActivityIndicator color={taskTheme.colors.primary} />
                )}
            </View>
        );
    }

    return (
        <NavigationContainer ref={navigationRef} onReady={handleNavigationReady}>
            <Stack.Navigator
                initialRouteName={notificationStartupTaskId || hasCompletedOnboarding ? 'Main' : 'Onboarding'}
                screenOptions={{
                    headerShown: false,
                    animation: Platform.OS === 'ios' ? 'simple_push' : 'ios_from_right',
                    animationDuration: 200,
                }}
            >
                <Stack.Screen name="Onboarding">
                    {({ navigation }) => (
                        <OnboardingNavigator
                            onComplete={async () => {
                                await persistOnboardingCompletion();
                                setHasCompletedOnboarding(true);
                                navigation.replace('Main', {
                                    screen: 'HomeFlow',
                                    params: { screen: 'Home' },
                                });
                                void dispatch(ensureVoiceSession())
                                    .then(createdSession => dispatch(
                                        refreshVoiceQuota(createdSession.user.id, true),
                                    ))
                                    .catch(error => {
                                        console.error(
                                            '[Voice quota] Could not bootstrap a guest session.',
                                            error,
                                        );
                                    });
                            }}
                        />
                    )}
                </Stack.Screen>
                <Stack.Screen
                    name="Main"
                    component={StackNavigator}
                    initialParams={notificationStartupTaskId
                        ? {
                            screen: 'HomeFlow',
                            params: {
                                state: {
                                    index: 1,
                                    routes: [
                                        { name: 'Home' },
                                        {
                                            name: 'TaskDetails',
                                            params: { taskId: notificationStartupTaskId },
                                        },
                                    ],
                                },
                            },
                        }
                        : undefined}
                />
            </Stack.Navigator>
        </NavigationContainer>
    );
};

const styles = StyleSheet.create({
    startupState: {
        flex: 1,
        alignItems: 'center',
        justifyContent: 'center',
        paddingHorizontal: RW(taskTheme.spacing.xl),
        backgroundColor: taskTheme.colors.background,
    },
    startupTitle: {
        color: taskTheme.colors.text,
        fontSize: RF(18),
        fontWeight: '700',
    },
    startupMessage: {
        color: taskTheme.colors.textSecondary,
        fontSize: RF(14),
        textAlign: 'center',
        marginTop: RH(taskTheme.spacing.sm),
    },
    retryButton: {
        minHeight: RH(44),
        justifyContent: 'center',
        paddingHorizontal: RW(taskTheme.spacing.lg),
        marginTop: RH(taskTheme.spacing.lg),
        borderRadius: RS(taskTheme.radius.sm),
        backgroundColor: taskTheme.colors.primary,
    },
    retryButtonText: {
        color: taskTheme.colors.white,
        fontSize: RF(14),
        fontWeight: '700',
    },
});

export default RootNavigator;
