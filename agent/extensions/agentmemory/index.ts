/**
 * agentmemory — vendored from `@agentmemory/pi`, with one change.
 *
 * The bundle is plain JavaScript (`agentmemory.mjs`), kept byte-identical to the
 * published build except for `getBaseUrl`: this copy also reads `AGENTMEMORY_URL` from
 * `~/.agentmemory/.env`, because that file existed for the secret and was the obvious
 * home for the URL too. The environment variable still wins, so nothing changes for
 * anyone who sets it.
 */
export { default } from "./agentmemory.mjs";
