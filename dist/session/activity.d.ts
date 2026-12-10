export declare const ACTIVITY_EVENTS: readonly ["pointerdown", "keydown"];
export declare const ACTIVITY_CHECK_MS = 10000;
export declare const watchActivity: (onActivity: () => void, throttleMs?: number) => (() => void);
