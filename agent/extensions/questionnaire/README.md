# questionnaire

A native questionnaire tool for the agent: one to four questions rendered together,
each with two to four authored options plus a free-text row, so a model that needs a
decision asks for it properly instead of guessing.

**Copied from gentle-pi** (`@npm/gentle-pi`, MIT — see `LICENSE`), extension
`ask-user-question.ts` and the seven library modules it needs. Kept as-is except for
the two changes below, which were forced by the move.

## What changed from gentle-pi

**`typebox` was removed.** gentle-pi builds the tool schema with `typebox`, which is
not resolvable from an extension directory — it exists only inside pi's own bundle
(`require.resolve("typebox")` from here fails with `MODULE_NOT_FOUND`). The schema in
`lib/questionnaire/schema.ts` is a plain JSON Schema object and the types
(`OptionData`, `QuestionData`, `QuestionParams`) are declared by hand. The limits
(`MAX_QUESTIONS`, `MIN_OPTIONS`, `MAX_OPTIONS`, `MAX_HEADER_LENGTH`, `MAX_LABEL_LENGTH`)
remain the single source for both.

**Imports were re-rooted**, from `../lib/…` to `./lib/…`, because the extension file
is now the directory's `index.ts`.

## Layout

| File | Origin |
| --- | --- |
| `index.ts` | `extensions/ask-user-question.ts` |
| `lib/questionnaire/schema.ts` | rewritten without typebox |
| `lib/questionnaire/validate.ts`, `lib/questionnaire/questionnaire-view.ts` | copied |
| `lib/questionnaire/dialogs.ts`, `lib/questionnaire/present.ts` | split out of `index.ts` so `goal` can reuse the fallback dialogs and the dock-swapped component |
| `lib/{auto-permission-answers,desktop-feed-answers,native-fullscreen-interaction,native-pointer-region,rpc-host,shell-hover}.ts` | copied |

## Tool

`ask_user_question` — parameters: `{ questions: [{ question, header, options: [{ label,
description, preview? }], multiSelect? }] }`. Returns the chosen labels (or the typed
text), the cancellation shape when the user presses Escape, and an error result when
used outside the interactive TUI.

## Keys

Movement and question switching come from the session's keybindings, not from hardcoded
keys: `tui.select.up`/`down` move the cursor and `tui.select.left`/`right` change
question, so whatever a session binds there — arrows, `ctrl+j`/`ctrl+k`,
`ctrl+h`/`ctrl+l`, `j`/`k` — works here too. `Tab`/`Shift+Tab` always switch question,
`space` toggles a multi-select row, `PageUp`/`PageDown` scroll a long preview, `Enter`
selects and `Esc` cancels. The hint line at the bottom names the ctrl keys only when the
session actually binds them.

`ctrl+h` and `ctrl+l` are handled by the view itself, because a terminal delivers them in
four different shapes and Pi decodes the legacy ones as backspace and clear before any
binding lookup:

| Bytes | Where it comes from |
| --- | --- |
| `0x08` | legacy BS: most terminals, and kitty in legacy mode |
| `0x7f` | DEL, after some terminals normalise backspace |
| `\x1b[104;5u` | Kitty CSI-u |
| `\x1b[27;5;104~` | xterm modifyOtherKeys |

All four switch question, and the editor branch returns before them, so `ctrl+h` still
deletes backward while the free-text row is open. `ctrl+j`/`ctrl+k` go through the
bindings instead, since `0x0a`/`0x0b` are ordinary bytes a terminal may use for other
things.

If a key still does nothing, set `ASK_USER_QUESTION_KEYLOG=/tmp/keys.log` before starting
pi: every keystroke the questionnaire receives is appended, escaped, so the exact bytes are
visible. It is off by default — it sees every key.

## The list

```text
Which colour?
▌ blue
│   cool and calm
│ green
│   somewhere between
│ Type something.
```

The focused row gets a solid rail and an accent + bold label; the rest a hairline rail. The
description under the focused option drops its dim, because a grey line under a highlighted
label was the least readable thing on screen and it is the explanation of the choice being
considered. Multi-select rows use `●`/`○` instead of `[x]`/`[ ]`. A side preview pane caps at
12 rows (or 40% of the terminal, whichever is smaller) and scrolls with `PageUp`/`PageDown`
instead of stretching the dialog — a long goal proposal stays compact.

## Shared with `goal`

The `goal` extension (vendored pi-goal-x) renders its drafting questions and proposal
confirmations with this view instead of its own dialog: `present.ts` exports
`createQuestionnaireComponent` (the view inside accent borders with the native dock swap) and
`dialogs.ts` exports `askThroughDialogs` (the per-question fallback). The view also accepts an
internal `recommended?: number` on a question — not part of the tool schema — that
pre-focuses that option and marks it `★`; an option with an empty `description` draws no
description line, so plain-label callers do not pay for a blank row per option.

Tests live in `tests/`; run them with `node --import ./tests/ts-resolve.mjs --test tests/*.test.ts`.
