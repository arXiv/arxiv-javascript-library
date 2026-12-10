import {defineConfig} from "vitest/config";

export default defineConfig({
    test: {
        // jsdom gives the tests document and localStorage without a browser.
        environment: "jsdom",
        include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
        setupFiles: ["src/test.setup.ts"],
    },
});
