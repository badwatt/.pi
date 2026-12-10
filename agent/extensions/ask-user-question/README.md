# ask-user-question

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

`ctrl+h` and `ctrl+l` are handled by the view itself, not only by the keybindings, because
legacy terminals send `0x08`/`0x0c` and Pi decodes those as backspace and clear before any
binding lookup. Outside the free-text editor those bytes have no other meaning here, so
they switch question on any terminal; while the editor is open, `ctrl+h` still deletes
backward. `ctrl+j`/`ctrl+k` do go through the bindings, since `0x0a`/`0x0b` are ordinary
bytes a terminal may use for other things.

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
considered. Multi-select rows use `●`/`○` instead of `[x]`/`[ ]`.

Verified loaded in a real pty: the extension installs and `ask_user_question` appears in
the session's tool list. No tests are shipped with the copy — gentle-pi's own tests
import its private `lib/` paths and its runner.
