/**
 * Test-only resolver: map a relative `./x.js` specifier to `./x.ts`.
 *
 * The extension is loaded by pi's own bundler, which resolves the TypeScript
 * source behind a `.js` specifier — that is why every module imports its
 * sibling as `./x.js`. Node's type stripping does not do that remap, so a test
 * could only ever import modules with no runtime sibling imports (all the pure
 * ones, which is why `prompts.ts` had no test). This hook closes that gap
 * without changing a single specifier in `src/`.
 *
 * Used from the test command: node --import ./tests/ts-resolve.mjs --test ...
 */
import { register } from "node:module";

register("./ts-resolve-hooks.mjs", import.meta.url);
