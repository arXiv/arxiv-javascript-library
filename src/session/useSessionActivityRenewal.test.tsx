import {act} from "react";
import {createRoot, type Root} from "react-dom/client";
import {describe, it, expect, beforeEach, afterEach, vi} from "vitest";

const session = vi.hoisted(() => ({
    stopSession: vi.fn(),
    startSession: vi.fn(),
    renewIfDue: vi.fn(async () => undefined),
}));
vi.mock("./sessionRefresh", () => session);

import {ACTIVITY_CHECK_MS} from "./activity";
import {useSessionActivityRenewal} from "./useSessionActivityRenewal";

const AAA = "https://arxiv.org/services/aaa";

const Renewal = ({aaaUrl}: { aaaUrl: string | null }) => {
    useSessionActivityRenewal(aaaUrl);
    return null;
};

describe("useSessionActivityRenewal", () => {
    let container: HTMLDivElement;
    let root: Root;

    const render = (aaaUrl: string | null) => {
        act(() => {
            root.render(<Renewal aaaUrl={aaaUrl}/>);
        });
    };

    const userDoes = (eventName: string) => {
        act(() => {
            document.dispatchEvent(new Event(eventName));
        });
    };

    beforeEach(() => {
        (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
        vi.useFakeTimers({toFake: ["Date"]});
        vi.clearAllMocks();
        session.startSession.mockReturnValue(session.stopSession);
        container = document.createElement("div");
        document.body.appendChild(container);
        root = createRoot(container);
    });

    afterEach(() => {
        act(() => root.unmount());
        container.remove();
        vi.useRealTimers();
    });

    it("starts the session for a signed-in user", () => {
        render(AAA);

        expect(session.startSession).toHaveBeenCalledTimes(1);
        expect(session.startSession).toHaveBeenCalledWith(AAA);
    });

    it("asks nothing of aaa while nobody is signed in", () => {
        render(null);
        userDoes("keydown");

        expect(session.startSession).not.toHaveBeenCalled();
        expect(session.renewIfDue).not.toHaveBeenCalled();
    });

    it("checks for a due renewal when the user acts, at most once per ACTIVITY_CHECK_MS", () => {
        render(AAA);

        userDoes("pointerdown");
        userDoes("keydown");
        expect(session.renewIfDue).toHaveBeenCalledTimes(1);
        expect(session.renewIfDue).toHaveBeenCalledWith(AAA);

        vi.advanceTimersByTime(ACTIVITY_CHECK_MS);
        userDoes("keydown");
        expect(session.renewIfDue).toHaveBeenCalledTimes(2);
    });

    it("does not check on mouse movement", () => {
        render(AAA);

        userDoes("mousemove");

        expect(session.renewIfDue).not.toHaveBeenCalled();
    });

    it("does not start the session again when the app renders again", () => {
        render(AAA);
        render(AAA);

        expect(session.startSession).toHaveBeenCalledTimes(1);
    });

    it("stops when the user signs out", () => {
        render(AAA);
        render(null);

        expect(session.stopSession).toHaveBeenCalledTimes(1);
        userDoes("keydown");
        expect(session.renewIfDue).not.toHaveBeenCalled();
    });

    it("stops when it is unmounted", () => {
        render(AAA);
        act(() => root.render(null));

        expect(session.stopSession).toHaveBeenCalledTimes(1);
        userDoes("keydown");
        expect(session.renewIfDue).not.toHaveBeenCalled();
    });
});
