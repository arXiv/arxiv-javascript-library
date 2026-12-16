import {useEffect} from "react";
import {watchActivity} from "./activity.js";
import {renewIfDue, startSession} from "./sessionRefresh.js";

/*
  Keep the session renewed by activity, not by a timer (WOMBAT-1063).

  With an aaaUrl: renew now unless a renewal is already planned, then on each user
  action renew once the planned renewal (aaa's refresh_after_seconds after the last
  renewal) has passed.
  An action before then asks nothing of aaa. Nothing renews while the page is idle, so
  an idle session runs out; the next request's 401 renews and retries.

  The plan is shared by the browser's tabs, so activity in any of them renews for all.

  The one exception to "no timer": until aaa has answered the first refresh there may
  be no plan, so startSession tries again every minute until there is one.

  Pass null while nobody is signed in: nothing is asked of aaa then.

  There is no idle timeout here: aaa decides when an idle session ends.
 */
export function useSessionActivityRenewal(aaaUrl: string | null): void {
    useEffect(() => {
        if (!aaaUrl) return;
        const stopSession = startSession(aaaUrl);
        const stopWatching = watchActivity(() => void renewIfDue(aaaUrl));
        return () => {
            stopSession();
            stopWatching();
        };
    }, [aaaUrl]);
}
