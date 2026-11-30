// A recipe text with the three marked sections, for tests that need a book.
export const MARKED = (name: string) => `<!-- section: ${name} -->`;
// A recipe text with the three marked sections.
export const FIXTURE = [
  "# Core",
  "intro",
  MARKED("accounts"),
  "### A",
  "a body",
  "```",
  "# not a heading",
  "### nor this",
  "```",
  "still a",
  MARKED("fromVideo"),
  "### V",
  "v body",
  MARKED("pullRequests"),
  "### P",
  "p body",
  "## Next core heading",
  "tail",
].join("\n");
