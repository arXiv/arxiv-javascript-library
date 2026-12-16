/*
  Renewing the session (WOMBAT-1063, WOMBAT-1116). The design is in
  arxiv-keycloak, docs/session-refresh-idle-design.md.

  The claims cookie is HttpOnly, so the page can't read when it expires. aaa's
  POST /refresh reads the browser's Tapir and claims cookies and answers:

    200 - new cookies, and a RefreshAnswer that says how long to wait before renewing
          (refresh_after_seconds), when the new claims expire (claims_expire_at) and
          when the session ends for good (session_ends_at)
    401 - the session can't go on (idle too long, logged out, signed out by an admin)
    403 - the request didn't come from a page on aaa's own origin; it never will
    anything else, or no answer - no verdict

  Three things call it:

    - startSession, when a signed-in user loads the app: renew, unless a renewal is
      already planned and still ahead. Until aaa has given its first answer there may
      be no plan, so a refresh with no verdict is tried again every
      RETRY_AFTER_UNKNOWN_MS. That is the only timer, and it stops at the first answer.
    - renewIfDue, on a user action: renew once the planned renewal has passed. No
      timer runs, so an idle page makes no requests and an idle session runs out.
    - A 401 from an API (withSessionRenewal): renew, then send the request once more.
      That covers a return after the claims ran out, such as a laptop that slept.

  Tabs share the cookies, so they share the plan and the refresh:

    - The planned renewal time is kept in localStorage (PLAN_KEY). Whichever tab the
      user acts in sees that a renewal is due, and one tab's renewal moves the plan on
      for all of them.
    - A refresh runs under a Web Lock (LOCK_NAME), so one tab at a time asks aaa. A tab
      that waited for the lock looks at the plan again, and asks nothing when another
      tab renewed in the meantime.

  Within a tab, concurrent callers share the call in flight, and an outcome from the
  last RECENT_OUTCOME_MS is reused.

  When to renew. aaa ends a session that nothing renews for its idle timeout
  (SESSION_IDLE_TIMEOUT, 30 minutes). Its refresh_after_seconds is a fifth of that
  (6 minutes): the renewal is planned that long after each renewal, and from then on
  the next user action renews. A user who stops just before then still has four
  fifths of the idle timeout (24 minutes) before the session ends, whatever the
  claims' lifetime.

  The plan is on this machine's clock, which can be minutes off aaa's. aaa sends a
  wait, not a time, so the plan is Date.now() when the answer arrives plus the wait,
  and is off by no more than the response's time on the network. The wait is bounded
  before it is used: no less than MIN_RENEW_DELAY_MS, so a wrong value can't renew on
  every action, and no more than the claims' remaining lifetime (claims_expire_at
  minus aaa's own time, from the response's Date header), so it can't put off renewal
  for ever. A wait outside those bounds becomes the nearer bound; when the claims have
  less than MIN_RENEW_DELAY_MS left, the minimum wins and the claims' 401 renews.

  The plan is a time, not a secret; the browser never shows the page its tokens. A plan
  that is missing, unreadable or wrong costs a refresh sooner or later than planned,
  and the 401 path still renews. aaa alone decides whether a session goes on.

  This module knows nothing of React or of any API client.
 */

/* aaa's answer to a POST /refresh that renewed the session. */
export interface RefreshAnswer {
    /* When the new claims expire. ISO 8601, aaa's clock. */
    claims_expire_at: string;
    /* When the session ends unless something renews it first. ISO 8601, aaa's clock. Not used here. */
    idle_timeout_at?: string;
    /* How long to wait before renewing on the next user action, in seconds. */
    refresh_after_seconds: number;
    /* When the session ends for good. ISO 8601, aaa's clock. */
    session_ends_at: string;
}

export type RenewOutcome =
    | "renewed"     // aaa answered 2xx, or another tab has just renewed: the browser has new cookies
    | "refused"     // aaa answered 401: the session is over, the user has to log in
    | "cross-site"  // aaa answered 403: this page can never renew; logging in won't help
    | "unknown";    // no verdict (network error, timeout, 5xx): leave the user where they are

export const RECENT_OUTCOME_MS = 5_000;
/* A planned renewal is never sooner than this after the last renewal; aaa's least refresh_after_seconds too. */
export const MIN_RENEW_DELAY_MS = 60_000;
/*
  After a refresh with no verdict, the wait before another. Before aaa's first answer a
  timer makes the next try; after it, the next user action does.
 */
export const RETRY_AFTER_UNKNOWN_MS = 60_000;
/* A refresh that has not answered by now has no verdict. It also bounds how long the lock is held. */
export const REFRESH_TIMEOUT_MS = 15_000;
/* A stored plan further ahead than this is not believed: no session lasts that long. */
export const MAX_PLAN_AHEAD_MS = 24 * 60 * 60_000;

/* localStorage key of the planned renewal: milliseconds since the epoch, on this machine's clock. */
export const PLAN_KEY = "arxiv-session-renew-at";
/* Web Lock held while a tab asks aaa to refresh. */
export const LOCK_NAME = "arxiv-session-refresh";

let inFlight: Promise<RenewOutcome> | null = null;
let lastOutcome: { outcome: RenewOutcome; at: number } | null = null;
/* Set once aaa answers 403: every later renewal would get the same answer. */
let crossSite = false;
/* Has this page had a verdict on a refresh (200, 401 or 403) since it loaded? */
let aaaHasAnswered = false;
/* After a due renewal got no verdict, this page's activity doesn't ask again before this. */
let retryNotBefore: number | null = null;
/* The plan as this page last wrote it, for a browser that refuses localStorage. */
let planInMemory: number | null = null;

const renewedListeners = new Set<() => void>();
const refusedListeners = new Set<() => void>();
const crossSiteListeners = new Set<() => void>();

const listenOn = (listeners: Set<() => void>, listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
};

/*
  When the next renewal is planned, on this machine's clock; null when nothing is
  planned. Every tab of the browser reads the same value.
 */
const readPlan = (): number | null => {
    let plan: number | null;
    try {
        const stored = localStorage.getItem(PLAN_KEY);
        // Digits only: Number("") is 0, which would read as a renewal long overdue.
        plan = stored !== null && /^\d+$/.test(stored) ? Number(stored) : null;
    } catch {
        plan = planInMemory;
    }
    if (plan === null || !Number.isFinite(plan) || plan > Date.now() + MAX_PLAN_AHEAD_MS) {
        return null;
    }
    return plan;
};

const writePlan = (plan: number | null): void => {
    planInMemory = plan;
    try {
        if (plan === null) {
            localStorage.removeItem(PLAN_KEY);
        } else {
            localStorage.setItem(PLAN_KEY, String(plan));
        }
    } catch {
        // No localStorage (blocked, or full): this page plans for itself alone.
    }
};

const outcomeOf = (status: number): RenewOutcome => {
    if (status >= 200 && status < 300) return "renewed";
    if (status === 401) return "refused";
    if (status === 403) return "cross-site";
    return "unknown";
};

const isRefreshAnswer = (body: unknown): body is RefreshAnswer =>
    typeof body === "object" && body !== null
    && typeof (body as Record<string, unknown>).claims_expire_at === "string"
    && Number.isFinite((body as Record<string, unknown>).refresh_after_seconds)
    && typeof (body as Record<string, unknown>).session_ends_at === "string";

/*
  When, on this machine's clock, to renew after `answer`; null when there is no point.

  aaa's wait (refresh_after_seconds), bounded as the comment at the top says, from
  when the answer arrived. The claims' remaining lifetime is measured on aaa's clock
  (the response's Date header; the page's when there is none), so a wrong clock on
  the user's machine doesn't change the plan.
 */
const renewalTimeFor = (answer: RefreshAnswer, serverDate: string | null): number | null => {
    const claimsExpireAt = Date.parse(answer.claims_expire_at);
    const sessionEndsAt = Date.parse(answer.session_ends_at);
    if (Number.isNaN(claimsExpireAt) || Number.isNaN(sessionEndsAt)) {
        return null;
    }
    // The claims already run to the end of the session, so the next refresh would be
    // refused. The next request's 401 takes the user to log in.
    if (claimsExpireAt >= sessionEndsAt) {
        return null;
    }
    const pageNow = Date.now();
    const serverNow = serverDate ? Date.parse(serverDate) : Number.NaN;
    const now = Number.isNaN(serverNow) ? pageNow : serverNow;
    const claimsLeftMs = claimsExpireAt - now;
    const delay = Math.max(Math.min(answer.refresh_after_seconds * 1000, claimsLeftMs), MIN_RENEW_DELAY_MS);
    return pageNow + delay;
};

/* Read a 200's RefreshAnswer and plan the next renewal from it, for every tab. */
const planNextRenewal = async (response: Response): Promise<void> => {
    let answer: unknown = null;
    try {
        answer = await response.json();
    } catch (error) {
        console.warn("auth: session refresh answer unreadable", error);
    }
    const plan = isRefreshAnswer(answer) ? renewalTimeFor(answer, response.headers.get("Date")) : null;
    writePlan(plan);
    if (plan !== null) {
        console.log(`auth: next session refresh at ${new Date(plan).toISOString()}`);
    }
};

const readResponse = async (response: Response): Promise<RenewOutcome> => {
    const outcome = outcomeOf(response.status);
    if (outcome === "renewed") {
        await planNextRenewal(response);
    } else if (outcome === "refused") {
        console.log(`auth: session refresh refused - ${response.headers.get("X-Arxiv-Auth-Reason") ?? "no reason given"}`);
    } else if (outcome === "cross-site") {
        console.error("auth: aaa refused POST /refresh as cross-site: this page is not on aaa's origin, "
            + "so the session cannot be renewed here");
    }
    return outcome;
};

/* Ask aaa. Never rejects: a failure or a timeout is "unknown". */
const askAaa = async (aaaUrl: string): Promise<RenewOutcome> => {
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), REFRESH_TIMEOUT_MS);
    try {
        // A plain fetch, not an API client that renews on a 401: the refresh must not
        // renew itself. No body: aaa reads only the cookies.
        const response = await fetch(`${aaaUrl}/refresh`, {
            method: "POST",
            credentials: "include",
            signal: timeout.signal,
        });
        return await readResponse(response);
    } catch (error) {
        console.warn("auth: session refresh failed", error);
        return "unknown";
    } finally {
        clearTimeout(timer);
    }
};

/*
  Run `work` while holding the lock that every tab of this browser shares, so one tab
  at a time asks aaa. Without the Web Locks API (an old browser, or a page not served
  over HTTPS) `work` just runs: aaa accepts two refreshes at once, at the cost of a
  request that wasn't needed.

  `work` must not reject. A rejection therefore means the lock could not be had, and
  `work` runs without it.
 */
const underLock = <T>(work: () => Promise<T>): Promise<T> => {
    const locks = typeof navigator === "undefined"
        ? undefined
        : (navigator as Navigator & { locks?: LockManager }).locks;
    if (!locks) {
        return work();
    }
    return (locks.request(LOCK_NAME, work) as Promise<T>).catch((error: unknown) => {
        console.warn("auth: no lock for the session refresh", error);
        return work();
    });
};

/*
  Tell renewal listeners when another tab renews: it moves the shared plan, and the
  browser tells every other tab of a change to localStorage.
 */
let watchingOtherTabs = false;
const watchOtherTabs = (): void => {
    if (watchingOtherTabs || typeof window === "undefined") {
        return;
    }
    watchingOtherTabs = true;
    window.addEventListener("storage", (event) => {
        if (event.key === PLAN_KEY && event.newValue !== null && event.newValue !== event.oldValue) {
            renewedListeners.forEach((listener) => listener());
        }
    });
};

/* What a turn under the lock came to: aaa's verdict, or nothing left to ask for. */
type LockedOutcome = RenewOutcome | "renewed-elsewhere";

/* Act on the outcome of a refresh. */
const settle = (locked: LockedOutcome): RenewOutcome => {
    const outcome: RenewOutcome = locked === "renewed-elsewhere" ? "renewed" : locked;
    console.log(`auth: session refresh - ${outcome}`);
    const now = Date.now();
    lastOutcome = {outcome, at: now};
    if (outcome !== "unknown") {
        aaaHasAnswered = true;
        retryNotBefore = null;
    }
    if (locked === "renewed") {
        // Another tab's renewal reaches the listeners by the storage event instead.
        renewedListeners.forEach((listener) => listener());
    } else if (outcome === "refused") {
        writePlan(null);
        refusedListeners.forEach((listener) => listener());
    } else if (outcome === "cross-site") {
        crossSite = true;
        crossSiteListeners.forEach((listener) => listener());
    } else if (outcome === "unknown") {
        const plan = readPlan();
        if (plan !== null && plan <= now) {
            // A planned renewal got no verdict. Left as it is, every user action would
            // ask again, so this page waits. It still takes a user action to try again.
            // The shared plan stays put: only a renewal moves it.
            retryNotBefore = now + RETRY_AFTER_UNKNOWN_MS;
        }
    }
    return outcome;
};

/*
  Renew the session at aaa's POST /refresh. One call serves concurrent callers in this
  tab, and one tab at a time asks aaa. aaaUrl is aaa's base URL, without a trailing
  slash.

  "renewed" also covers a renewal by another tab while this one waited its turn: the
  cookies are shared, so there is nothing left to ask for.
 */
export const renewSession = (aaaUrl: string): Promise<RenewOutcome> => {
    if (crossSite) {
        return Promise.resolve("cross-site");
    }
    if (inFlight) {
        return inFlight;
    }
    if (lastOutcome && Date.now() - lastOutcome.at < RECENT_OUTCOME_MS) {
        return Promise.resolve(lastOutcome.outcome);
    }
    const planBefore = readPlan();
    inFlight = underLock(async (): Promise<LockedOutcome> => {
        const plan = readPlan();
        if (plan !== null && plan !== planBefore && plan > Date.now()) {
            console.log("auth: another tab renewed the session");
            return "renewed-elsewhere";
        }
        return askAaa(aaaUrl);
    })
        .then(settle)
        .finally(() => {
            inFlight = null;
        });
    return inFlight;
};

/*
  A signed-in user has loaded the app: renew now, unless a renewal is already planned
  (by this tab or another) and still ahead.

  If that refresh gets no verdict and aaa has never answered, activity may have no plan
  to renew by. It is then tried again every RETRY_AFTER_UNKNOWN_MS until there is a
  verdict: 200 (planned from refresh_after_seconds), 401 or 403. A verdict reached another way,
  by a 401's refresh or in another tab, stops it too.

  Returns a function that stops the retrying; call it when the user is no longer
  signed in or the page goes away.
 */
export const startSession = (aaaUrl: string): (() => void) => {
    let stopped = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;

    const attempt = async (isRetry: boolean): Promise<void> => {
        if (stopped) return;
        const plan = readPlan();
        const planIsAhead = plan !== null && plan > Date.now();
        if (planIsAhead || (isRetry && aaaHasAnswered)) return;
        const outcome = await renewSession(aaaUrl);
        if (!stopped && outcome === "unknown" && !aaaHasAnswered) {
            retryTimer = setTimeout(() => void attempt(true), RETRY_AFTER_UNKNOWN_MS);
        }
    };

    void attempt(false);
    return () => {
        stopped = true;
        clearTimeout(retryTimer);
    };
};

/*
  Renew if the planned renewal has passed; otherwise do nothing. Called on user
  activity, so an idle page makes no requests. Resolves when any renewal has finished.
 */
export const renewIfDue = async (aaaUrl: string): Promise<void> => {
    const now = Date.now();
    const plan = readPlan();
    if (plan === null || now < plan) {
        return;
    }
    if (retryNotBefore !== null && now < retryNotBefore) {
        return;
    }
    await renewSession(aaaUrl);
};

/*
  The session can't go on although aaa renewed it: the request sent again after the
  renewal got a 401 too. Recorded as a refusal, so the 401s that follow within
  RECENT_OUTCOME_MS don't each renew and retry, and refusal listeners can find out
  whether the user is still logged in. withSessionRenewal calls it.
 */
export const markSessionRefused = (): void => {
    lastOutcome = {outcome: "refused", at: Date.now()};
    refusedListeners.forEach((listener) => listener());
};

/*
  Call `listener` after each renewal, by this tab or another; returns a function that
  stops it. For what must start again with the new cookies, such as a live connection
  that closed when the claims ran out.
 */
export const onSessionRenewed = (listener: () => void): (() => void) => {
    watchOtherTabs();
    return listenOn(renewedListeners, listener);
};

/*
  Call `listener` when aaa refuses a renewal, or a renewed session still gets a 401;
  returns a function that stops it. A refusal reused from RECENT_OUTCOME_MS ago doesn't
  call it again.
 */
export const onSessionRefused = (listener: () => void): (() => void) => listenOn(refusedListeners, listener);

/* Call `listener` when aaa refuses a renewal as cross-site; returns a function that stops it. */
export const onRefreshCrossSite = (listener: () => void): (() => void) => listenOn(crossSiteListeners, listener);

/* Has aaa refused a renewal as cross-site? Then this page can't renew its session. */
export const isRefreshCrossSite = (): boolean => crossSite;

/* The HTTP status a failed request was thrown with, if it has one (openapi-typescript-fetch's ApiError does). */
export const statusOf = (error: unknown): number | undefined => {
    if (typeof error !== "object" || error === null) return undefined;
    const status = (error as { status?: unknown }).status;
    return typeof status === "number" ? status : undefined;
};

/*
  Do `request`, which throws on a failure; on a 401, renew the session and do it once
  more. When the session can't be renewed, or the second try gets a 401 too, the 401 is
  thrown to the caller. Any other failure is thrown as is.
 */
export const withSessionRenewal = async <T>(aaaUrl: string, request: () => Promise<T>): Promise<T> => {
    try {
        return await request();
    } catch (error) {
        if (statusOf(error) !== 401) {
            throw error;
        }
        if (await renewSession(aaaUrl) !== "renewed") {
            throw error;
        }
    }
    try {
        return await request();
    } catch (error) {
        if (statusOf(error) === 401) {
            markSessionRefused();
        }
        throw error;
    }
};

/* For tests: forget any call in flight, recent outcome, plan (stored too) and listener. */
export const resetSessionRefreshForTests = (): void => {
    writePlan(null);
    aaaHasAnswered = false;
    retryNotBefore = null;
    inFlight = null;
    lastOutcome = null;
    crossSite = false;
    renewedListeners.clear();
    refusedListeners.clear();
    crossSiteListeners.clear();
};
