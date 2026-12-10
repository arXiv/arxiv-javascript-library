import {describe, it, expect, beforeEach, afterEach, vi} from "vitest";

import {ACTIVITY_CHECK_MS, watchActivity} from "./activity";

describe("watchActivity", () => {
    let stop: () => void = () => {};

    const userDoes = (eventName: string, target: EventTarget = document) => {
        target.dispatchEvent(new Event(eventName, {bubbles: true}));
    };

    beforeEach(() => {
        vi.useFakeTimers({toFake: ["Date"]});
    });

    afterEach(() => {
        stop();
        vi.useRealTimers();
    });

    it.each(["pointerdown", "keydown"])("reports a %s", (eventName) => {
        const onActivity = vi.fn();
        stop = watchActivity(onActivity);

        userDoes(eventName);

        expect(onActivity).toHaveBeenCalledTimes(1);
    });

    it.each(["mousemove", "scroll", "wheel", "visibilitychange", "focus"])("does not report a %s", (eventName) => {
        const onActivity = vi.fn();
        stop = watchActivity(onActivity);

        userDoes(eventName);

        expect(onActivity).not.toHaveBeenCalled();
    });

    it("reports at most once per ACTIVITY_CHECK_MS", () => {
        const onActivity = vi.fn();
        stop = watchActivity(onActivity);

        userDoes("keydown");
        userDoes("keydown");
        vi.advanceTimersByTime(ACTIVITY_CHECK_MS - 1);
        userDoes("pointerdown");
        expect(onActivity).toHaveBeenCalledTimes(1);

        vi.advanceTimersByTime(1);
        userDoes("pointerdown");
        expect(onActivity).toHaveBeenCalledTimes(2);
    });

    it("takes the throttle it is given", () => {
        const onActivity = vi.fn();
        stop = watchActivity(onActivity, 1_000);

        userDoes("keydown");
        vi.advanceTimersByTime(1_000);
        userDoes("keydown");

        expect(onActivity).toHaveBeenCalledTimes(2);
    });

    it("reports again after the clock is set back", () => {
        const onActivity = vi.fn();
        stop = watchActivity(onActivity);

        userDoes("keydown");
        vi.setSystemTime(Date.now() - 60 * 60_000);
        userDoes("keydown");

        expect(onActivity).toHaveBeenCalledTimes(2);
    });

    it("hears an event that a component stops from bubbling", () => {
        const onActivity = vi.fn();
        stop = watchActivity(onActivity);
        const button = document.createElement("button");
        button.addEventListener("pointerdown", (event) => event.stopPropagation());
        document.body.appendChild(button);

        userDoes("pointerdown", button);

        expect(onActivity).toHaveBeenCalledTimes(1);
        button.remove();
    });

    it("reports nothing once stopped", () => {
        const onActivity = vi.fn();
        stop = watchActivity(onActivity);

        stop();
        userDoes("keydown");

        expect(onActivity).not.toHaveBeenCalled();
    });
});
