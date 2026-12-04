import { configureStore } from '@reduxjs/toolkit';
import authReducer from './slices/authSlice';
import voiceQuotaReducer from './slices/voiceQuotaSlice';

export const store = configureStore({
    reducer: {
        auth: authReducer,
        voiceQuota: voiceQuotaReducer,
    },
});

export type RootState = ReturnType<typeof store.getState>;
export type AppDispatch = typeof store.dispatch;
