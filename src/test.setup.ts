/*
  Node 22+ defines its own global localStorage, which is undefined unless Node is given
  --localstorage-file, and it hides the one jsdom provides. Put jsdom's back, so the
  tests see what a browser page sees.
 */
import {beforeEach} from "vitest";

const dom = (globalThis as unknown as { jsdom: { window: Window } }).jsdom;

Object.defineProperty(globalThis, "localStorage", {
    value: dom.window.localStorage,
    configurable: true,
    writable: true,
});

beforeEach(() => {
    localStorage.clear();
});
