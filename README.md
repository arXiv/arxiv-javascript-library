# arxiv-javascript-library

JavaScript and TypeScript code shared by arXiv's web apps. One package,
`@arxiv/javascript-library`, with one import path per library:

| Import | What it is |
|---|---|
| `@arxiv/javascript-library/session` | Keeps a signed-in session renewed against aaa. [Details](#session) |

## Using it in an app

The package is not on npm. Apps install it from this repository, pinned to a tag:

```bash
npm install github:arXiv/arxiv-javascript-library#v0.1.1
```

To move an app to a newer version, run the same command with the newer tag.

`dist/` is committed, so an install needs no build step. React is an optional peer
dependency: only the libraries that say so need it.

## Changing it

```bash
npm install
npm test            # vitest, jsdom
npm run typecheck   # tsc --noEmit
npm run build       # writes dist/
```

1. Change the code under `src/` and its tests.
2. Run `npm run build` and commit `dist/` with the change. CI fails when `dist/` does
   not match `src/`.
3. To release, raise `version` in `package.json`, merge, and tag the commit
   `v<version>`. Apps get the change when they move to the new tag.

## Adding a library

1. Put it in its own directory, `src/<name>/`, with an `index.ts` that exports what
   apps may use. Tests sit beside the code as `*.test.ts` or `*.test.tsx`.
2. Add `./<name>` to `exports` in `package.json`, pointing at
   `dist/<name>/index.js` and `dist/<name>/index.d.ts`.
3. Add a row to the table above and a section below.

Inside `src/`, relative imports end in `.js` (`from "./activity.js"`), because the
built files are loaded as they are, by Node as well as by bundlers.

## session

Keeps a signed-in user's session renewed while they are active, against aaa's
`POST /refresh`. It needs React only for the hook.

| File | What it is |
|---|---|
| `src/session/sessionRefresh.ts` | The logic. No React, no API client. |
| `src/session/activity.ts` | `watchActivity`: reports clicks, taps and keys, throttled. |
| `src/session/useSessionActivityRenewal.ts` | The React hook that joins the two. |

```tsx
import {
    onSessionRefused, onSessionRenewed, useSessionActivityRenewal, withSessionRenewal,
} from "@arxiv/javascript-library/session";

// Once, near the root. Pass null while nobody is signed in.
useSessionActivityRenewal(signedIn ? AAA_URL : null);

// Around each API request: a 401 renews the session and sends the request once more.
const data = await withSessionRenewal(AAA_URL, () => api.get("/something"));

// aaa refused: the session is over. Send the user to log in.
useEffect(() => onSessionRefused(goToLogin), []);

// Renewed, by this tab or another: reconnect what closed when the claims ran out.
useEffect(() => onSessionRenewed(reconnect), []);
```

### When it renews

- When a signed-in user loads the app, unless a renewal is planned and still ahead.
- On a user action (click, tap or key) once the planned renewal has passed. Nothing
  renews while the page is idle, so an idle session runs out.
- On a 401 from an API wrapped in `withSessionRenewal`: renew, then retry once.

Each renewal plans the next one `refresh_after_seconds` later, from aaa's answer. aaa
makes that a fifth of its idle timeout (6 minutes of 30), so a user who stops just
before it still has four fifths of the idle timeout before the session ends. The
library keeps the wait between 60 seconds (`MIN_RENEW_DELAY_MS`) and the time the
claims have left (`claims_expire_at`, measured on aaa's clock from the `Date` header),
so a wrong value can't renew on every action or never. aaa sends a wait rather than a
time, so a wrong clock on the user's machine doesn't move the plan.

An answer without `refresh_after_seconds` or `claims_expire_at`, as from an aaa without
WOMBAT-1116, plans nothing: only page loads and 401s renew then.

### Across tabs

- The planned renewal time is in `localStorage` under `arxiv-session-renew-at`
  (milliseconds since the epoch). Activity in any tab renews for all of them.
- A refresh runs under the Web Lock `arxiv-session-refresh`, so one tab at a time
  asks aaa. A tab that waited for the lock asks nothing if another tab renewed
  meanwhile.
- Without `localStorage` or Web Locks (an old browser, or a page not on HTTPS) each
  tab plans and refreshes for itself.

The stored time is not a secret and is not trusted: aaa alone decides whether a
session goes on.

### Testing an app that uses it

`resetSessionRefreshForTests()` clears what the module remembers between tests. To
test an app's own code without the real renewal, mock the import path:

```ts
vi.mock("@arxiv/javascript-library/session", async (original) => ({
    ...(await original<typeof import("@arxiv/javascript-library/session")>()),
    useSessionActivityRenewal: vi.fn(),
}));
```
