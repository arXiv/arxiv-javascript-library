export interface RefreshAnswer {
    claims_expire_at: string;
    idle_timeout_at?: string;
    refresh_after_seconds: number;
    session_ends_at: string;
}
export type RenewOutcome = "renewed" | "refused" | "cross-site" | "unknown";
export declare const RECENT_OUTCOME_MS = 5000;
export declare const MIN_RENEW_DELAY_MS = 60000;
export declare const RETRY_AFTER_UNKNOWN_MS = 60000;
export declare const REFRESH_TIMEOUT_MS = 15000;
export declare const MAX_PLAN_AHEAD_MS: number;
export declare const PLAN_KEY = "arxiv-session-renew-at";
export declare const LOCK_NAME = "arxiv-session-refresh";
export declare const renewSession: (aaaUrl: string) => Promise<RenewOutcome>;
export declare const startSession: (aaaUrl: string) => (() => void);
export declare const renewIfDue: (aaaUrl: string) => Promise<void>;
export declare const markSessionRefused: () => void;
export declare const onSessionRenewed: (listener: () => void) => (() => void);
export declare const onSessionRefused: (listener: () => void) => (() => void);
export declare const onRefreshCrossSite: (listener: () => void) => (() => void);
export declare const isRefreshCrossSite: () => boolean;
export declare const statusOf: (error: unknown) => number | undefined;
export declare const withSessionRenewal: <T>(aaaUrl: string, request: () => Promise<T>) => Promise<T>;
export declare const resetSessionRefreshForTests: () => void;
