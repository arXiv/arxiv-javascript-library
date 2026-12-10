/*
  Watching for user activity, for the session renewal (see sessionRefresh.ts).

  What counts as activity: a click, tap or key. Moving the mouse or scrolling doesn't,
  and neither does any request the page makes on its own.
 */
export const ACTIVITY_EVENTS = ["pointerdown", "keydown"] as const;

/* While the user is active, they are reported at most this often. */
export const ACTIVITY_CHECK_MS = 10_000;

/*
  Call `onActivity` when the user acts in this page, at most once per `throttleMs`: the
  first action is reported at once, and those that follow within `throttleMs` are not.
  Returns a function that stops the watching.

  The listeners are on `document`, in the capture phase, so a component that stops an
  event from bubbling doesn't hide it. They are passive and never touch the event.
 */
export const watchActivity = (onActivity: () => void, throttleMs: number = ACTIVITY_CHECK_MS): (() => void) => {
    if (typeof document === "undefined") {
        return () => {};
    }
    let lastReported: number | null = null;
    const onEvent = (): void => {
        const now = Date.now();
        // A clock set back must not silence activity until it catches up.
        if (lastReported !== null && now >= lastReported && now - lastReported < throttleMs) {
            return;
        }
        lastReported = now;
        onActivity();
    };
    ACTIVITY_EVENTS.forEach((name) => {
        document.addEventListener(name, onEvent, {capture: true, passive: true});
    });
    return () => {
        ACTIVITY_EVENTS.forEach((name) => {
            document.removeEventListener(name, onEvent, {capture: true});
        });
    };
};
