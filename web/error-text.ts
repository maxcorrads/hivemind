/**
 * A failure's reason, to go inside a sentence that then says what to do next: its message without a closing full
 * stop, so "Could not save the rules: <reason>. Save again." never reads "..".
 */
export function reasonOf(failure: unknown): string {
  return String((failure as Error)?.message || failure).trim().replace(/\.+$/, "");
}
