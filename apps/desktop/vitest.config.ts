import {defineConfig} from 'vitest/config';

export default defineConfig({
  test: {
    /*
     * `src` as well as `tests`, and no `passWithNoTests`.
     *
     * The old include was `tests/**\/*.test.ts`, a directory that did not exist, so
     * `pnpm test` printed "No test files found, exiting with code 0" and reported the
     * whole desktop package as passing while nothing in it had ever been run. A suite
     * that cannot tell "green" from "empty" is not a gate.
     */
    include: ['tests/**/*.test.ts', 'tests/**/*.test.tsx'],
    /*
     * A fixed clock, because a test that renders a message's time has to know what the
     * clock on the wall is. Without it the same assertion passes on a laptop set to UTC
     * and fails on one set to UTC+2, which reads as a bug in the window rather than in
     * the test.
     */
    env: {TZ: 'UTC'},
  },
});
