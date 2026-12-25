function generateId(prefix: string): string {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

export function generateAnnotationId(): string {
  return generateId("ann");
}

export function generateMessageId(): string {
  return generateId("msg");
}

export function generateEventId(): string {
  return generateId("evt");
}

export function generateReplyId(): string {
  return generateId("rpl");
}

export function generateNotificationId(): string {
  return generateId("ntf");
}

/**
 * A free id for piece `n` of a split authorship entry. It keeps the entry's id
 * before a `#`, which is how a later stamp finds the pieces it replaces. The
 * number alone is not enough: an earlier split may still hold it.
 */
export function pieceId(isTaken: (id: string) => boolean, base: string, n: number): string {
  let id = `${base}#${n}`;
  for (let bump = 2; isTaken(id); bump++) id = `${base}#${n}_${bump}`;
  return id;
}

export function generateDirectEditId(): string {
  return generateId("edit");
}

export function generateAuthorshipId(author: "user" | "claude"): string {
  return generateId(author);
}

export function generateCopyId(): string {
  return generateId("cpy");
}
