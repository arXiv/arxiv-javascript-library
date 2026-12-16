import {describe, it, expect, beforeEach, afterEach, vi} from "vitest";

import {
    isRefreshCrossSite,
    LOCK_NAME,
    MAX_PLAN_AHEAD_MS,
    MIN_RENEW_DELAY_MS,
    onRefreshCrossSite,
    onSessionRefused,
    onSessionRenewed,
    PLAN_KEY,
    RECENT_OUTCOME_MS,
    REFRESH_TIMEOUT_MS,
    renewIfDue,
    renewSession,
    resetSessionRefreshForTests,
    RETRY_AFTER_UNKNOWN_MS,
    startSession,
    statusOf,
    withSessionRenewal,
} from "./sessionRefresh";

const AAA = "https://arxiv.org/services/aaa";
const REFRESH_URL = `${AAA}/refresh`;

const apiError = (status: number) => Object.assign(new Error(`HTTP ${status}`), {status});

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/* aaa's answer to POST /refresh: a status, and for a 200 a RefreshAnswer, all timed from aaa's clock. */
interface RefreshReply {
    status: number;
    /* aaa's clock, sent as the Date header. Defaults to the page's clock. */
    serverNow?: number;
    /* claims_expire_at, after serverNow. Defaults to 30 minutes, as in production. */
    claimsExpireInMs?: number;
    /* refresh_after_seconds. Defaults to 360, a fifth of production's 30-minute idle timeout. */
    refreshAfterSeconds?: number;
    /* session_ends_at, after serverNow. Defaults to 3 days. */
    sessionEndsInMs?: number;
}

type RefreshAnswerSpec = number | RefreshReply | TypeError;

const replyFor = ({
    status, serverNow, claimsExpireInMs = 30 * MINUTE_MS, refreshAfterSeconds = 360, sessionEndsInMs = 72 * HOUR_MS,
}: RefreshReply) => {
    const now = serverNow ?? Date.now();
    const body = status === 200
        ? {
            claims_expire_at: new Date(now + claimsExpireInMs).toISOString(),
            idle_timeout_at: new Date(now + 30 * MINUTE_MS).toISOString(),
            refresh_after_seconds: refreshAfterSeconds,
            session_ends_at: new Date(now + sessionEndsInMs).toISOString(),
        }
        : {detail: "refused"};
    return {
        status,
        ok: status >= 200 && status < 300,
        headers: new Headers({Date: new Date(now).toUTCString()}),
        json: async () => body,
    };
};

/*
  A fetch that answers each POST /refresh with the next of `answers`: a bare status is a
  reply with default times, and a TypeError is thrown, as a network failure is.
 */
const stubRefresh = (...answers: RefreshAnswerSpec[]) => {
    const queue = [...answers];
    const refreshCalls = vi.fn(async (input: string | URL, _init?: RequestInit) => {
        const answer = queue.shift();
        if (answer === undefined) throw new Error(`unexpected fetch of ${String(input)}`);
        if (answer instanceof TypeError) throw answer;
        // Built when called, so the default times follow the (possibly fake) clock.
        return replyFor(typeof answer === "number" ? {status: answer} : answer);
    });
    vi.stubGlobal("fetch", refreshCalls);
    return refreshCalls;
};

describe("sessionRefresh", () => {
    beforeEach(() => {
        resetSessionRefreshForTests();
        vi.spyOn(console, "log").mockImplementation(() => {});
        vi.spyOn(console, "warn").mockImplementation(() => {});
        vi.spyOn(console, "error").mockImplementation(() => {});
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    describe("renewSession", () => {
        it("posts to aaa /refresh with the cookies and no body", async () => {
            const refreshCalls = stubRefresh(200);

            await renewSession(AAA);

            expect(refreshCalls).toHaveBeenCalledWith(
                REFRESH_URL,
                expect.objectContaining({method: "POST", credentials: "include"}));
            expect(refreshCalls.mock.calls[0][1]).not.toHaveProperty("body");
        });

        it.each([
            [200, "renewed"],
            [204, "renewed"],
            [401, "refused"],
            [403, "cross-site"],
            [500, "unknown"],
            [502, "unknown"],
        ])("reads HTTP %i as %s", async (status, outcome) => {
            stubRefresh(status);
            await expect(renewSession(AAA)).resolves.toBe(outcome);
        });

        it("reads a network failure as unknown", async () => {
            stubRefresh(new TypeError("Failed to fetch"));
            await expect(renewSession(AAA)).resolves.toBe("unknown");
        });

        it("shares one call among concurrent callers", async () => {
            const refreshCalls = stubRefresh(200);

            const outcomes = await Promise.all([renewSession(AAA), renewSession(AAA), renewSession(AAA)]);

            expect(outcomes).toEqual(["renewed", "renewed", "renewed"]);
            expect(refreshCalls).toHaveBeenCalledTimes(1);
        });

        it("reuses a recent outcome, then asks again", async () => {
            vi.useFakeTimers({toFake: ["Date"]});
            const refreshCalls = stubRefresh(401, 200);

            await expect(renewSession(AAA)).resolves.toBe("refused");
            vi.advanceTimersByTime(RECENT_OUTCOME_MS - 1);
            await expect(renewSession(AAA)).resolves.toBe("refused");
            expect(refreshCalls).toHaveBeenCalledTimes(1);

            vi.advanceTimersByTime(2);
            await expect(renewSession(AAA)).resolves.toBe("renewed");
            expect(refreshCalls).toHaveBeenCalledTimes(2);
        });
    });

    describe("a refused refresh (401)", () => {
        it("tells refusal listeners, until they stop listening", async () => {
            vi.useFakeTimers({toFake: ["Date"]});
            stubRefresh(401, 401);
            const listener = vi.fn();
            const stop = onSessionRefused(listener);

            await renewSession(AAA);
            expect(listener).toHaveBeenCalledTimes(1);

            stop();
            vi.advanceTimersByTime(RECENT_OUTCOME_MS + 1);
            await renewSession(AAA);
            expect(listener).toHaveBeenCalledTimes(1);
        });

        it("tells them once for a refusal that later callers reuse", async () => {
            stubRefresh(401);
            const listener = vi.fn();
            onSessionRefused(listener);

            await renewSession(AAA);
            await renewSession(AAA);

            expect(listener).toHaveBeenCalledTimes(1);
        });

        it.each([200, 403, 500])("does not tell them about a %i", async (status) => {
            stubRefresh(status);
            const listener = vi.fn();
            onSessionRefused(listener);

            await renewSession(AAA);

            expect(listener).not.toHaveBeenCalled();
        });
    });

    describe("statusOf", () => {
        it("reads the status a failure was thrown with", () => {
            expect(statusOf(apiError(401))).toBe(401);
        });

        it.each([
            ["an Error without a status", new Error("Unauthenticated")],
            ["a status that is not a number", {status: "401"}],
            ["a string", "401"],
            ["null", null],
            ["undefined", undefined],
        ])("is undefined for %s", (_label, failure) => {
            expect(statusOf(failure)).toBeUndefined();
        });
    });

    describe("withSessionRenewal", () => {
        it("does not refresh when the request succeeds", async () => {
            const refreshCalls = stubRefresh();
            const request = vi.fn().mockResolvedValue("data");

            await expect(withSessionRenewal(AAA, request)).resolves.toBe("data");
            expect(refreshCalls).not.toHaveBeenCalled();
        });

        it.each([403, 404, 500])("passes a %i through without refreshing", async (status) => {
            const refreshCalls = stubRefresh();
            const failure = apiError(status);

            await expect(withSessionRenewal(AAA, vi.fn().mockRejectedValue(failure))).rejects.toBe(failure);
            expect(refreshCalls).not.toHaveBeenCalled();
        });

        it("renews on a 401 and sends the request once more", async () => {
            const refreshCalls = stubRefresh(200);
            const request = vi.fn()
                .mockRejectedValueOnce(apiError(401))
                .mockResolvedValueOnce("data");

            await expect(withSessionRenewal(AAA, request)).resolves.toBe("data");
            expect(request).toHaveBeenCalledTimes(2);
            expect(refreshCalls).toHaveBeenCalledTimes(1);
        });

        it.each([
            ["refused", 401 as RefreshAnswerSpec],
            ["refused as cross-site", 403 as RefreshAnswerSpec],
            ["without a verdict", new TypeError("Failed to fetch") as RefreshAnswerSpec],
        ])("throws the 401 without a second try when the refresh is %s", async (_label, answer) => {
            stubRefresh(answer);
            const failure = apiError(401);
            const request = vi.fn().mockRejectedValue(failure);

            await expect(withSessionRenewal(AAA, request)).rejects.toBe(failure);
            expect(request).toHaveBeenCalledTimes(1);
        });

        // aaa may renew a session that the API still refuses. A third try would loop.
        it("stops at a 401 on the second try, and tells refusal listeners", async () => {
            const refreshCalls = stubRefresh(200);
            const refused = vi.fn();
            onSessionRefused(refused);
            const secondFailure = apiError(401);
            const request = vi.fn()
                .mockRejectedValueOnce(apiError(401))
                .mockRejectedValueOnce(secondFailure);

            await expect(withSessionRenewal(AAA, request)).rejects.toBe(secondFailure);

            expect(request).toHaveBeenCalledTimes(2);
            expect(refused).toHaveBeenCalledTimes(1);
            // The 401s that follow at once neither renew nor try twice.
            const nextFailure = apiError(401);
            const nextRequest = vi.fn().mockRejectedValue(nextFailure);
            await expect(withSessionRenewal(AAA, nextRequest)).rejects.toBe(nextFailure);
            expect(nextRequest).toHaveBeenCalledTimes(1);
            expect(refreshCalls).toHaveBeenCalledTimes(1);
            expect(refused).toHaveBeenCalledTimes(1);
        });

        it("lets 401s that arrive together share one refresh", async () => {
            const refreshCalls = stubRefresh(200);
            const makeRequest = () => vi.fn()
                .mockRejectedValueOnce(apiError(401))
                .mockResolvedValueOnce("data");

            const results = await Promise.all([
                withSessionRenewal(AAA, makeRequest()),
                withSessionRenewal(AAA, makeRequest()),
                withSessionRenewal(AAA, makeRequest()),
            ]);

            expect(results).toEqual(["data", "data", "data"]);
            expect(refreshCalls).toHaveBeenCalledTimes(1);
        });
    });

    describe("a refresh refused as cross-site (403)", () => {
        it("is remembered for the life of the page, without asking aaa again", async () => {
            vi.useFakeTimers({toFake: ["Date"]});
            const refreshCalls = stubRefresh(403);

            await expect(renewSession(AAA)).resolves.toBe("cross-site");
            vi.advanceTimersByTime(HOUR_MS);
            await expect(renewSession(AAA)).resolves.toBe("cross-site");

            expect(refreshCalls).toHaveBeenCalledTimes(1);
            expect(isRefreshCrossSite()).toBe(true);
        });

        it("tells cross-site listeners once, and not refusal listeners", async () => {
            stubRefresh(403);
            const crossSite = vi.fn();
            const refused = vi.fn();
            onRefreshCrossSite(crossSite);
            onSessionRefused(refused);

            await renewSession(AAA);
            await renewSession(AAA);

            expect(crossSite).toHaveBeenCalledTimes(1);
            expect(refused).not.toHaveBeenCalled();
        });
    });

    describe("planned renewal", () => {
        const PAGE_NOW = Date.parse("2026-12-08T12:00:00Z");
        /* With the default reply, the first renewal plans the next for this long after it: refresh_after_seconds. */
        const FIRST_PLAN_MS = 6 * MINUTE_MS;

        beforeEach(() => {
            vi.useFakeTimers();
            vi.setSystemTime(PAGE_NOW);
        });

        it("startSession renews at once when nothing is planned", async () => {
            const refreshCalls = stubRefresh(200);

            startSession(AAA);
            await vi.advanceTimersByTimeAsync(0);

            expect(refreshCalls).toHaveBeenCalledTimes(1);
        });

        it("startSession waits when a planned renewal is still ahead", async () => {
            const refreshCalls = stubRefresh(200);

            startSession(AAA);
            await vi.advanceTimersByTimeAsync(FIRST_PLAN_MS - 1);
            startSession(AAA);
            await vi.advanceTimersByTimeAsync(0);

            expect(refreshCalls).toHaveBeenCalledTimes(1);
        });

        it("renewIfDue does nothing before the planned renewal", async () => {
            const refreshCalls = stubRefresh(200);

            startSession(AAA);
            await vi.advanceTimersByTimeAsync(FIRST_PLAN_MS - 1);
            await renewIfDue(AAA);

            expect(refreshCalls).toHaveBeenCalledTimes(1);
        });

        it("renewIfDue renews once the planned renewal has passed", async () => {
            const refreshCalls = stubRefresh(200, 200);

            startSession(AAA);
            await vi.advanceTimersByTimeAsync(FIRST_PLAN_MS);
            await renewIfDue(AAA);

            expect(refreshCalls).toHaveBeenCalledTimes(2);
        });

        it("renewIfDue does nothing when no session was started", async () => {
            const refreshCalls = stubRefresh();

            await vi.advanceTimersByTimeAsync(24 * HOUR_MS);
            await renewIfDue(AAA);

            expect(refreshCalls).not.toHaveBeenCalled();
        });

        it("renews nothing while idle, however long the wait", async () => {
            const refreshCalls = stubRefresh(200);

            startSession(AAA);
            await vi.advanceTimersByTimeAsync(24 * HOUR_MS);

            expect(refreshCalls).toHaveBeenCalledTimes(1);
        });

        it.each([
            ["an hour behind", PAGE_NOW + HOUR_MS],
            ["minutes ahead of", PAGE_NOW - 7 * MINUTE_MS],
        ])("plans the same when the page's clock is %s aaa's", async (_label, serverNow) => {
            const refreshCalls = stubRefresh({status: 200, serverNow}, 200);

            startSession(AAA);
            await vi.advanceTimersByTimeAsync(0);
            await vi.advanceTimersByTimeAsync(FIRST_PLAN_MS - 1);
            await renewIfDue(AAA);
            expect(refreshCalls).toHaveBeenCalledTimes(1);

            await vi.advanceTimersByTimeAsync(1);
            await renewIfDue(AAA);
            expect(refreshCalls).toHaveBeenCalledTimes(2);
        });

        it("measures the claims' lifetime on the page's clock when aaa's answer has no Date header", async () => {
            const refreshCalls = vi.fn(async () => ({
                status: 200,
                ok: true,
                headers: new Headers(),
                json: async () => ({
                    claims_expire_at: new Date(Date.now() + 3 * MINUTE_MS).toISOString(),
                    refresh_after_seconds: 360,
                    session_ends_at: new Date(Date.now() + 72 * HOUR_MS).toISOString(),
                }),
            }));
            vi.stubGlobal("fetch", refreshCalls);

            startSession(AAA);
            await vi.advanceTimersByTimeAsync(3 * MINUTE_MS - 1);
            await renewIfDue(AAA);
            expect(refreshCalls).toHaveBeenCalledTimes(1);

            await vi.advanceTimersByTimeAsync(1);
            await renewIfDue(AAA);
            expect(refreshCalls).toHaveBeenCalledTimes(2);
        });

        it.each([
            ["a wait under a minute", {refreshAfterSeconds: 10}],
            ["a wait of nothing", {refreshAfterSeconds: 0}],
            ["claims with under a minute left", {claimsExpireInMs: 10_000}],
        ])("waits at least a minute after %s", async (_label, reply) => {
            const refreshCalls = stubRefresh({status: 200, ...reply}, 200);

            startSession(AAA);
            await vi.advanceTimersByTimeAsync(MIN_RENEW_DELAY_MS - 1);
            await renewIfDue(AAA);
            expect(refreshCalls).toHaveBeenCalledTimes(1);

            await vi.advanceTimersByTimeAsync(1);
            await renewIfDue(AAA);
            expect(refreshCalls).toHaveBeenCalledTimes(2);
        });

        it.each([
            ["the page's clock agrees", PAGE_NOW],
            ["the page's clock is an hour behind", PAGE_NOW + HOUR_MS],
        ])("lowers a wait past the claims' expiry to it, on aaa's clock, when %s", async (_label, serverNow) => {
            const refreshCalls = stubRefresh(
                {status: 200, serverNow, claimsExpireInMs: 4 * MINUTE_MS, refreshAfterSeconds: 3600}, 200);

            startSession(AAA);
            await vi.advanceTimersByTimeAsync(4 * MINUTE_MS - 1);
            await renewIfDue(AAA);
            expect(refreshCalls).toHaveBeenCalledTimes(1);

            await vi.advanceTimersByTimeAsync(1);
            await renewIfDue(AAA);
            expect(refreshCalls).toHaveBeenCalledTimes(2);
        });

        it.each([
            ["an older aaa's answer (refresh_by)", {
                refresh_by: "2026-12-08T12:30:00Z", session_ends_at: "2026-12-11T12:00:00Z"}],
            ["an answer whose refresh_after_seconds is not a number", {
                claims_expire_at: "2026-12-08T12:30:00Z", refresh_after_seconds: "360",
                session_ends_at: "2026-12-11T12:00:00Z"}],
            ["an answer with no claims_expire_at", {
                refresh_after_seconds: 360, session_ends_at: "2026-12-11T12:00:00Z"}],
        ])("plans nothing from %s", async (_label, body) => {
            const refreshCalls = vi.fn(async () => ({
                status: 200, ok: true, headers: new Headers(), json: async () => body,
            }));
            vi.stubGlobal("fetch", refreshCalls);

            await renewSession(AAA);

            expect(localStorage.getItem(PLAN_KEY)).toBeNull();
            expect(refreshCalls).toHaveBeenCalledTimes(1);
        });

        it("plans nothing when the claims already run to the end of the session", async () => {
            const refreshCalls = stubRefresh({status: 200, claimsExpireInMs: HOUR_MS, sessionEndsInMs: HOUR_MS});

            startSession(AAA);
            await vi.advanceTimersByTimeAsync(4 * HOUR_MS);
            await renewIfDue(AAA);

            expect(refreshCalls).toHaveBeenCalledTimes(1);
        });

        it.each([401, 403])("plans nothing after a %i", async (status) => {
            const refreshCalls = stubRefresh(status);

            startSession(AAA);
            await vi.advanceTimersByTimeAsync(24 * HOUR_MS);
            await renewIfDue(AAA);

            expect(refreshCalls).toHaveBeenCalledTimes(1);
        });

        it("drops the plan when a later refresh is refused", async () => {
            const refreshCalls = stubRefresh(200, 401);

            startSession(AAA);
            await vi.advanceTimersByTimeAsync(FIRST_PLAN_MS);
            await renewIfDue(AAA);
            expect(refreshCalls).toHaveBeenCalledTimes(2);

            await vi.advanceTimersByTimeAsync(24 * HOUR_MS);
            await renewIfDue(AAA);
            expect(refreshCalls).toHaveBeenCalledTimes(2);
        });

        describe("the first refresh, before aaa has said when to refresh by", () => {
            it.each([
                ["a 500", 500 as RefreshAnswerSpec],
                ["a network failure", new TypeError("Failed to fetch") as RefreshAnswerSpec],
            ])("after %s, tries again every minute with no user action, until aaa answers", async (_label, answer) => {
                const refreshCalls = stubRefresh(answer, answer, 200, 200);

                startSession(AAA);
                await vi.advanceTimersByTimeAsync(RETRY_AFTER_UNKNOWN_MS - 1);
                expect(refreshCalls).toHaveBeenCalledTimes(1);

                await vi.advanceTimersByTimeAsync(1);
                expect(refreshCalls).toHaveBeenCalledTimes(2);

                await vi.advanceTimersByTimeAsync(RETRY_AFTER_UNKNOWN_MS);
                expect(refreshCalls).toHaveBeenCalledTimes(3);

                // That one renewed. From here on only activity renews, once its wait is over.
                await vi.advanceTimersByTimeAsync(FIRST_PLAN_MS - 1);
                await renewIfDue(AAA);
                expect(refreshCalls).toHaveBeenCalledTimes(3);

                await vi.advanceTimersByTimeAsync(1);
                await renewIfDue(AAA);
                expect(refreshCalls).toHaveBeenCalledTimes(4);
            });

            it("activity does not renew while there is no plan", async () => {
                const refreshCalls = stubRefresh(500, 200);

                startSession(AAA);
                await vi.advanceTimersByTimeAsync(RETRY_AFTER_UNKNOWN_MS - 1);
                await renewIfDue(AAA);

                expect(refreshCalls).toHaveBeenCalledTimes(1);
            });

            it.each([401, 403])("stops trying once aaa answers %i", async (status) => {
                const refreshCalls = stubRefresh(500, status);

                startSession(AAA);
                await vi.advanceTimersByTimeAsync(24 * HOUR_MS);

                expect(refreshCalls).toHaveBeenCalledTimes(2);
            });

            it("stops trying when told to stop", async () => {
                const refreshCalls = stubRefresh(500);

                const stop = startSession(AAA);
                await vi.advanceTimersByTimeAsync(0);
                stop();
                await vi.advanceTimersByTimeAsync(24 * HOUR_MS);

                expect(refreshCalls).toHaveBeenCalledTimes(1);
            });

            it("stops trying when stopped before the first refresh has come back", async () => {
                const refreshCalls = stubRefresh(500);

                const stop = startSession(AAA);
                stop();
                await vi.advanceTimersByTimeAsync(24 * HOUR_MS);

                expect(refreshCalls).toHaveBeenCalledTimes(1);
            });

            it("does not try again when a 401's refresh got aaa's answer first", async () => {
                const refreshCalls = stubRefresh(500, 200);

                startSession(AAA);
                await vi.advanceTimersByTimeAsync(RETRY_AFTER_UNKNOWN_MS / 2);
                const request = vi.fn()
                    .mockRejectedValueOnce(apiError(401))
                    .mockResolvedValueOnce("data");
                await withSessionRenewal(AAA, request);
                expect(refreshCalls).toHaveBeenCalledTimes(2);

                await vi.advanceTimersByTimeAsync(RETRY_AFTER_UNKNOWN_MS);
                expect(refreshCalls).toHaveBeenCalledTimes(2);
            });
        });

        describe("a later refresh without a verdict, once aaa has answered", () => {
            it("is not tried again while idle", async () => {
                const refreshCalls = stubRefresh(200, 500);

                startSession(AAA);
                await vi.advanceTimersByTimeAsync(FIRST_PLAN_MS);
                await renewIfDue(AAA);
                expect(refreshCalls).toHaveBeenCalledTimes(2);

                await vi.advanceTimersByTimeAsync(24 * HOUR_MS);
                expect(refreshCalls).toHaveBeenCalledTimes(2);
            });

            it("is tried again by activity a minute later, not sooner", async () => {
                const refreshCalls = stubRefresh(200, 500, 200);

                startSession(AAA);
                await vi.advanceTimersByTimeAsync(FIRST_PLAN_MS);
                await renewIfDue(AAA);
                expect(refreshCalls).toHaveBeenCalledTimes(2);

                await vi.advanceTimersByTimeAsync(RETRY_AFTER_UNKNOWN_MS - 1);
                await renewIfDue(AAA);
                expect(refreshCalls).toHaveBeenCalledTimes(2);

                await vi.advanceTimersByTimeAsync(1);
                await renewIfDue(AAA);
                expect(refreshCalls).toHaveBeenCalledTimes(3);
            });
        });

        it("keeps a plan that is still ahead when a refresh has no verdict", async () => {
            const refreshCalls = stubRefresh(200, 500, 200);

            startSession(AAA);
            await vi.advanceTimersByTimeAsync(MINUTE_MS);
            // A 401 from the API asks for a refresh, which fails.
            await expect(withSessionRenewal(AAA, vi.fn().mockRejectedValue(apiError(401)))).rejects.toThrow();
            expect(refreshCalls).toHaveBeenCalledTimes(2);

            await vi.advanceTimersByTimeAsync(2 * RETRY_AFTER_UNKNOWN_MS);
            await renewIfDue(AAA);
            expect(refreshCalls).toHaveBeenCalledTimes(2);

            await vi.advanceTimersByTimeAsync(FIRST_PLAN_MS - MINUTE_MS - 2 * RETRY_AFTER_UNKNOWN_MS);
            await renewIfDue(AAA);
            expect(refreshCalls).toHaveBeenCalledTimes(3);
        });

        it("plans from the latest renewal, including one after a 401", async () => {
            const refreshCalls = stubRefresh(200, 200, 200);

            startSession(AAA);
            await vi.advanceTimersByTimeAsync(2 * MINUTE_MS);
            const request = vi.fn()
                .mockRejectedValueOnce(apiError(401))
                .mockResolvedValueOnce("data");
            await withSessionRenewal(AAA, request);
            expect(refreshCalls).toHaveBeenCalledTimes(2);

            // The first answer's plan passes with no renewal: the second moved it on.
            await vi.advanceTimersByTimeAsync(FIRST_PLAN_MS - 1);
            await renewIfDue(AAA);
            expect(refreshCalls).toHaveBeenCalledTimes(2);

            await vi.advanceTimersByTimeAsync(1);
            await renewIfDue(AAA);
            expect(refreshCalls).toHaveBeenCalledTimes(3);
        });
    });

    describe("renewal timing (WOMBAT-1116)", () => {
        const PAGE_NOW = Date.parse("2026-12-08T12:00:00Z");

        beforeEach(() => {
            vi.useFakeTimers();
            vi.setSystemTime(PAGE_NOW);
        });

        it("plans the renewal 6 minutes on in a 30-minute idle window", async () => {
            stubRefresh({status: 200, claimsExpireInMs: 30 * MINUTE_MS, refreshAfterSeconds: 360});

            await renewSession(AAA);

            expect(localStorage.getItem(PLAN_KEY)).toBe(String(PAGE_NOW + 6 * MINUTE_MS));
        });

        it("renews on a click after the planned time, not on one before it", async () => {
            const refreshCalls = stubRefresh(200, 200);

            await renewSession(AAA);
            await vi.advanceTimersByTimeAsync(6 * MINUTE_MS - 1);
            await renewIfDue(AAA);
            expect(refreshCalls).toHaveBeenCalledTimes(1);

            await vi.advanceTimersByTimeAsync(1);
            await renewIfDue(AAA);
            expect(refreshCalls).toHaveBeenCalledTimes(2);
        });

        it("keeps to the minute in a window shortened near the session's end", async () => {
            // 2.5 minutes of claims left before the session ends; a fifth of that is 30 seconds.
            const refreshCalls = stubRefresh(
                {status: 200, claimsExpireInMs: 150_000, refreshAfterSeconds: 30, sessionEndsInMs: 200_000}, 200);

            await renewSession(AAA);
            expect(localStorage.getItem(PLAN_KEY)).toBe(String(PAGE_NOW + MIN_RENEW_DELAY_MS));

            await vi.advanceTimersByTimeAsync(30_000);
            await renewIfDue(AAA);
            expect(refreshCalls).toHaveBeenCalledTimes(1);

            await vi.advanceTimersByTimeAsync(MIN_RENEW_DELAY_MS - 30_000);
            await renewIfDue(AAA);
            expect(refreshCalls).toHaveBeenCalledTimes(2);
        });
    });

    describe("the plan shared by the browser's tabs", () => {
        const PAGE_NOW = Date.parse("2026-12-08T12:00:00Z");
        const FIRST_PLAN_MS = 6 * MINUTE_MS;

        beforeEach(() => {
            vi.useFakeTimers();
            vi.setSystemTime(PAGE_NOW);
        });

        it("is stored when aaa renews", async () => {
            stubRefresh(200);

            await renewSession(AAA);

            expect(localStorage.getItem(PLAN_KEY)).toBe(String(PAGE_NOW + FIRST_PLAN_MS));
        });

        it("startSession asks nothing when another tab's plan is still ahead", async () => {
            const refreshCalls = stubRefresh();
            localStorage.setItem(PLAN_KEY, String(PAGE_NOW + HOUR_MS));

            startSession(AAA);
            await vi.advanceTimersByTimeAsync(0);

            expect(refreshCalls).not.toHaveBeenCalled();
        });

        it("startSession renews when the stored plan has passed", async () => {
            const refreshCalls = stubRefresh(200);
            localStorage.setItem(PLAN_KEY, String(PAGE_NOW - 1));

            startSession(AAA);
            await vi.advanceTimersByTimeAsync(0);

            expect(refreshCalls).toHaveBeenCalledTimes(1);
        });

        it("activity renews by another tab's plan, without a session started here", async () => {
            const refreshCalls = stubRefresh(200);
            localStorage.setItem(PLAN_KEY, String(PAGE_NOW + HOUR_MS));

            await vi.advanceTimersByTimeAsync(HOUR_MS - 1);
            await renewIfDue(AAA);
            expect(refreshCalls).not.toHaveBeenCalled();

            await vi.advanceTimersByTimeAsync(1);
            await renewIfDue(AAA);
            expect(refreshCalls).toHaveBeenCalledTimes(1);
        });

        it("activity follows a renewal that another tab made", async () => {
            const refreshCalls = stubRefresh(200, 200);

            startSession(AAA);
            await vi.advanceTimersByTimeAsync(FIRST_PLAN_MS - 1);
            // Another tab renews, and moves the plan an hour on.
            localStorage.setItem(PLAN_KEY, String(Date.now() + HOUR_MS));

            await vi.advanceTimersByTimeAsync(HOUR_MS - 1);
            await renewIfDue(AAA);
            expect(refreshCalls).toHaveBeenCalledTimes(1);

            await vi.advanceTimersByTimeAsync(1);
            await renewIfDue(AAA);
            expect(refreshCalls).toHaveBeenCalledTimes(2);
        });

        it.each([401])("is removed when aaa refuses (%i)", async (status) => {
            stubRefresh(status);
            localStorage.setItem(PLAN_KEY, String(PAGE_NOW - 1));

            await renewSession(AAA);

            expect(localStorage.getItem(PLAN_KEY)).toBeNull();
        });

        it("is removed when the claims already run to the end of the session", async () => {
            stubRefresh({status: 200, claimsExpireInMs: HOUR_MS, sessionEndsInMs: HOUR_MS});
            localStorage.setItem(PLAN_KEY, String(PAGE_NOW - 1));

            await renewSession(AAA);

            expect(localStorage.getItem(PLAN_KEY)).toBeNull();
        });

        it("stays put when a refresh has no verdict", async () => {
            stubRefresh(500);
            localStorage.setItem(PLAN_KEY, String(PAGE_NOW - 1));

            await renewSession(AAA);

            expect(localStorage.getItem(PLAN_KEY)).toBe(String(PAGE_NOW - 1));
        });

        it.each([
            ["not a number", "soon"],
            ["empty", ""],
            ["further ahead than any session lasts", String(PAGE_NOW + MAX_PLAN_AHEAD_MS + 1)],
        ])("is not believed when it is %s", async (_label, stored) => {
            const refreshCalls = stubRefresh(200);
            localStorage.setItem(PLAN_KEY, stored);

            // Not a plan to renew by ...
            await renewIfDue(AAA);
            expect(refreshCalls).not.toHaveBeenCalled();

            // ... and not a plan that puts off the renewal at load.
            startSession(AAA);
            await vi.advanceTimersByTimeAsync(0);
            expect(refreshCalls).toHaveBeenCalledTimes(1);
        });

        it("is kept by the page alone when the browser refuses localStorage", async () => {
            const refreshCalls = stubRefresh(200, 200);
            const refuse = () => {
                throw new DOMException("denied", "SecurityError");
            };
            vi.spyOn(Storage.prototype, "getItem").mockImplementation(refuse);
            vi.spyOn(Storage.prototype, "setItem").mockImplementation(refuse);
            vi.spyOn(Storage.prototype, "removeItem").mockImplementation(refuse);

            startSession(AAA);
            await vi.advanceTimersByTimeAsync(FIRST_PLAN_MS - 1);
            await renewIfDue(AAA);
            expect(refreshCalls).toHaveBeenCalledTimes(1);

            await vi.advanceTimersByTimeAsync(1);
            await renewIfDue(AAA);
            expect(refreshCalls).toHaveBeenCalledTimes(2);
        });
    });

    describe("one tab at a time asks aaa", () => {
        const PAGE_NOW = Date.parse("2026-12-08T12:00:00Z");

        /*
          navigator.locks, as far as renewSession uses it. `whileWaiting` runs before the
          lock is granted: what another tab did while this one waited its turn.
         */
        const stubLocks = (whileWaiting: () => void = () => {}) => {
            const request = vi.fn(async (_name: string, work: () => Promise<unknown>) => {
                whileWaiting();
                return work();
            });
            vi.stubGlobal("navigator", {locks: {request}});
            return request;
        };

        beforeEach(() => {
            vi.useFakeTimers();
            vi.setSystemTime(PAGE_NOW);
        });

        it("asks under the lock", async () => {
            const refreshCalls = stubRefresh(200);
            const lockRequests = stubLocks();

            await expect(renewSession(AAA)).resolves.toBe("renewed");

            expect(lockRequests).toHaveBeenCalledTimes(1);
            expect(lockRequests.mock.calls[0][0]).toBe(LOCK_NAME);
            expect(refreshCalls).toHaveBeenCalledTimes(1);
        });

        it("a due renewal asks nothing when another tab renewed while it waited", async () => {
            const refreshCalls = stubRefresh();
            localStorage.setItem(PLAN_KEY, String(PAGE_NOW - 1));
            stubLocks(() => localStorage.setItem(PLAN_KEY, String(PAGE_NOW + HOUR_MS)));
            const refused = vi.fn();
            onSessionRefused(refused);

            await renewIfDue(AAA);

            expect(refreshCalls).not.toHaveBeenCalled();
            expect(refused).not.toHaveBeenCalled();
            expect(localStorage.getItem(PLAN_KEY)).toBe(String(PAGE_NOW + HOUR_MS));
        });

        it("a 401 is sent again without a refresh when another tab renewed while it waited", async () => {
            const refreshCalls = stubRefresh();
            // The plan was still ahead: the claims ran out early, or the API refused them.
            localStorage.setItem(PLAN_KEY, String(PAGE_NOW + HOUR_MS));
            stubLocks(() => localStorage.setItem(PLAN_KEY, String(PAGE_NOW + 2 * HOUR_MS)));
            const request = vi.fn()
                .mockRejectedValueOnce(apiError(401))
                .mockResolvedValueOnce("data");

            await expect(withSessionRenewal(AAA, request)).resolves.toBe("data");

            expect(request).toHaveBeenCalledTimes(2);
            expect(refreshCalls).not.toHaveBeenCalled();
        });

        it("a 401 still refreshes when the plan is ahead and no tab has renewed", async () => {
            const refreshCalls = stubRefresh(200);
            localStorage.setItem(PLAN_KEY, String(PAGE_NOW + HOUR_MS));
            stubLocks();
            const request = vi.fn()
                .mockRejectedValueOnce(apiError(401))
                .mockResolvedValueOnce("data");

            await expect(withSessionRenewal(AAA, request)).resolves.toBe("data");

            expect(refreshCalls).toHaveBeenCalledTimes(1);
        });

        it("asks when another tab's refresh was refused while it waited", async () => {
            const refreshCalls = stubRefresh(401);
            localStorage.setItem(PLAN_KEY, String(PAGE_NOW - 1));
            stubLocks(() => localStorage.removeItem(PLAN_KEY));

            await expect(renewSession(AAA)).resolves.toBe("refused");

            expect(refreshCalls).toHaveBeenCalledTimes(1);
        });

        it("asks without the lock when the lock can't be had", async () => {
            const refreshCalls = stubRefresh(200);
            const request = vi.fn(async () => {
                throw new DOMException("denied", "SecurityError");
            });
            vi.stubGlobal("navigator", {locks: {request}});

            await expect(renewSession(AAA)).resolves.toBe("renewed");

            expect(refreshCalls).toHaveBeenCalledTimes(1);
        });

        it("asks without the lock in a browser that has none", async () => {
            const refreshCalls = stubRefresh(200);
            vi.stubGlobal("navigator", {});

            await expect(renewSession(AAA)).resolves.toBe("renewed");

            expect(refreshCalls).toHaveBeenCalledTimes(1);
        });

        it("gives up on a refresh that does not answer, and lets the lock go", async () => {
            const refreshCalls = vi.fn((_input: string | URL, init?: RequestInit) =>
                new Promise((_resolve, reject) => {
                    init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
                }));
            vi.stubGlobal("fetch", refreshCalls);
            stubLocks();

            let outcome: string | undefined;
            void renewSession(AAA).then((result) => {
                outcome = result;
            });
            await vi.advanceTimersByTimeAsync(REFRESH_TIMEOUT_MS - 1);
            expect(outcome).toBeUndefined();

            await vi.advanceTimersByTimeAsync(1);
            expect(outcome).toBe("unknown");
        });
    });

    describe("renewal listeners", () => {
        const PAGE_NOW = Date.parse("2026-12-08T12:00:00Z");

        const anotherTabWrites = (newValue: string | null, oldValue: string | null = null, key: string = PLAN_KEY) => {
            window.dispatchEvent(new StorageEvent("storage", {key, newValue, oldValue}));
        };

        beforeEach(() => {
            vi.useFakeTimers({toFake: ["Date"]});
            vi.setSystemTime(PAGE_NOW);
        });

        it("hear of each renewal by this tab, until they stop listening", async () => {
            stubRefresh(200, 200);
            const listener = vi.fn();
            const stop = onSessionRenewed(listener);

            await renewSession(AAA);
            expect(listener).toHaveBeenCalledTimes(1);

            stop();
            vi.advanceTimersByTime(RECENT_OUTCOME_MS + 1);
            await renewSession(AAA);
            expect(listener).toHaveBeenCalledTimes(1);
        });

        it.each([401, 403, 500])("hear nothing of a %i", async (status) => {
            stubRefresh(status);
            const listener = vi.fn();
            onSessionRenewed(listener);

            await renewSession(AAA);

            expect(listener).not.toHaveBeenCalled();
        });

        it("hear once of a renewal that later callers reuse", async () => {
            stubRefresh(200);
            const listener = vi.fn();
            onSessionRenewed(listener);

            await renewSession(AAA);
            await renewSession(AAA);

            expect(listener).toHaveBeenCalledTimes(1);
        });

        it("hear of a renewal by another tab", () => {
            const listener = vi.fn();
            onSessionRenewed(listener);

            anotherTabWrites(String(PAGE_NOW + HOUR_MS));

            expect(listener).toHaveBeenCalledTimes(1);
        });

        it.each([
            ["the plan is removed", null, String(PAGE_NOW)],
            ["the plan is written again unchanged", String(PAGE_NOW), String(PAGE_NOW)],
        ])("hear nothing when %s in another tab", (_label, newValue, oldValue) => {
            const listener = vi.fn();
            onSessionRenewed(listener);

            anotherTabWrites(newValue, oldValue);

            expect(listener).not.toHaveBeenCalled();
        });

        it("hear nothing of another key", () => {
            const listener = vi.fn();
            onSessionRenewed(listener);

            anotherTabWrites("1", null, "something-else");

            expect(listener).not.toHaveBeenCalled();
        });

        it("hear once, by the storage event, of a renewal another tab made while this one waited", async () => {
            const refreshCalls = stubRefresh();
            const listener = vi.fn();
            onSessionRenewed(listener);
            localStorage.setItem(PLAN_KEY, String(PAGE_NOW - 1));
            const later = String(PAGE_NOW + HOUR_MS);
            vi.stubGlobal("navigator", {
                locks: {
                    request: async (_name: string, work: () => Promise<unknown>) => {
                        localStorage.setItem(PLAN_KEY, later);
                        anotherTabWrites(later, String(PAGE_NOW - 1));
                        return work();
                    },
                },
            });

            await expect(renewSession(AAA)).resolves.toBe("renewed");

            expect(refreshCalls).not.toHaveBeenCalled();
            expect(listener).toHaveBeenCalledTimes(1);
        });
    });
});
