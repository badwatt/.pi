/**
 * Test-only resolver: map relative `./x.js` to `./x.ts`, and resolve the pi packages
 * from the pnpm store (see the hooks module for why both are needed).
 *
 * Usage: node --import ./tests/ts-resolve.mjs --test tests/*.test.ts
 */
import { register } from "node:module";

register("./ts-resolve-hooks.mjs", import.meta.url);
