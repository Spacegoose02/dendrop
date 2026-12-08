/**
 * Unsent text in each chat's composer, so switching to another chat and back keeps it. Kept in
 * memory only (never saved to disk, since a draft in an encrypted chat is plaintext) and cleared
 * on sign-out.
 */
const drafts = new Map<number, string>();

export function draftFor(conversationId: number): string {
  return drafts.get(conversationId) ?? "";
}

export function keepDraft(conversationId: number, text: string): void {
  if (text.trim()) drafts.set(conversationId, text);
  else drafts.delete(conversationId);
}

export function clearDrafts(): void {
  drafts.clear();
}
