// What the console says when a Claude transcript cannot be read.

/** The error's code, else its name: never its message, which can carry transcript content. */
export function transcriptErrorReason(error: unknown): string {
  return (error as NodeJS.ErrnoException | undefined)?.code ?? (error instanceof Error ? error.name : "unknown");
}

/**
 * Says that a transcript a decision depends on could not be read, unless it
 * simply does not exist (which the caller treats as an empty transcript). The
 * error's code (else its name) only, never its message or transcript content.
 */
export function warnUnreadTranscript(purpose: string, error: unknown): void {
  if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return;
  const reason = transcriptErrorReason(error);
  console.warn(`uatu: could not read a Claude transcript while ${purpose} (${reason}); continuing as if it were empty`);
}
