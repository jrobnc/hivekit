/**
 * Prompts carry text hivekit did not write: tasks, intent files, check output, model answers. Claude Code reads an
 * `@` plus a path in a prompt as "attach this file", before any tool or permission rule runs, and a code fence does
 * not stop it. A zero-width space after the `@` makes it plain text.
 *
 * Applied to the WHOLE prompt at the one place a Claude session starts (claude.ts), so no caller has to remember it.
 * An `@` straight after a letter, digit or `/` (mail addresses, `node_modules/@scope`) never attaches and is left alone,
 * which also keeps the paths hivekit tells its agents to use intact. Everything else is escaped, known form or not.
 */
const ZERO_WIDTH_SPACE = "\u200b";

export const AT_NOTE =
  "Note: hivekit put an invisible character (U+200B) after some @ signs in this message. It is not part of the original " +
  "text. Take code from the files themselves, not from this message, and never write that character to a file or command.";

export function plainAtSigns(prompt: string): string {
  const out = prompt.replace(/(?<![A-Za-z0-9/])@(?=[^\s\u200b])/g, `@${ZERO_WIDTH_SPACE}`);
  return out === prompt ? prompt : `${out}\n\n${AT_NOTE}`;
}

/** The reverse, for what an agent answers: a quoted name or path must match the original again. */
export function originalAtSigns(answer: string): string {
  return answer.replaceAll(`@${ZERO_WIDTH_SPACE}`, "@");
}
