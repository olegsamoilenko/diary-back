// Prefer the explicit account ID. Older clients sometimes sent only the UUID.
export const logUserMatch =
  '(l."userId" = u.id OR (l."userId" IS NULL AND l."userUuid" = u.uuid))';
