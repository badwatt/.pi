# pi-shift-router

Local TypeScript fork of [pi-shift-router v1.10.0](https://github.com/green-dalii/pi-shift-router/tree/v1.10.0). Pi discovers `index.ts` automatically; do not install the npm package alongside it. The upstream license is in `LICENSE`.

Use `/router config` and save the changes to the user or project configuration:

- **Judge → Decision model (Beta)** lists classifiers available through Pi, including Clef or Jev when your provider offers them. Add the desired `provider/model` first in the judge chain. Pi handles authentication for that provider; no separate TypeSafe key is needed. The upstream legacy endpoint and LLM fallback paths remain available.
- **Fast / Smart → Add model → `defaultModel [pi]`** follows `defaultProvider` and `defaultModel` from Pi’s user `settings.json`. The saved chain stores `pi/defaultModel`, not the current model ID. Reload Pi after editing its defaults. If either setting is missing, the router skips this entry and can use the next model in the chain. Profiles support the same reference.
- Startup no longer prints the version banner. Routing warnings and `/router status` remain available.

Edit the router in `src/`; no build step or npm dependencies need to be installed. Run the default-model tests with `node --test tests/pi-default.test.ts` from this directory.
