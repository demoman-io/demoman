/**
 * The phrases the recipe's own tests pin, in one place: `recipe.test.ts`
 * keeps each one's test, and `recipe-book.test.ts` joins the core and every
 * section and asks that none was lost in the cut. Matched against the text
 * with its whitespace collapsed to single spaces.
 */
export const PINNED: Array<string | RegExp> = [
  /`click` \(optional `at: \{ x, y \}`/,
  /"trim": \{ "end": \{ "ms": 0 \} \}/,
  /`zoom`: `false` for none/,
  "`trimNotes`",
  "`zoomNotes`",
  /dev-only "sign in as" route, reachable only in development/,
  /`accounts\.json`, formatted as the repo's formatter writes it \(its CI lints it\)/,
  /reset script goes in `\.demoman\/app\.json` as `reset`/,
  "`running`",
  "`exporting`",
  "`stillRunning`",
  /`landedElsewhere[^`]*`[^\n]*sign/,
  /not a sign-in[^.]*`landedUrl`/,
  /only the page as it loads/,
  "`probe`",
  /acts on the app for real/,
  /the verdict says the actions happened; look at `still` against the brief before you export or run again/,
  "`endPage`",
  /only demo accounts/i,
  /never ask for (the user's|their) (own )?password/i,
  "A sign-in or sign-up demo is not signing in",
  ".demoman/accounts.json",
  "DEMOMAN_SECRET_",
  "DEMOMAN_SECRET_NAME_ORIGIN",
  ".demoman/secrets.env",
  "checkUrl",
  '"account"',
  "Leave `scriptVersion` out",
  /local development database/i,
  /commit none of it until a flow is added \(section 8\)/,
  /`add\(\{ flow, to \}\)` puts a flow in the repo; commit what it wrote and, if it signs in, its demo account's files\./,
  "`about`",
  "Phoenix",
  "Rails",
];

/** Whether `text` (whitespace collapsed) holds `pin`. */
export const holds = (text: string, pin: string | RegExp): boolean =>
  typeof pin === "string" ? text.includes(pin) : pin.test(text);
