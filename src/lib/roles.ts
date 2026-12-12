export const userRoles = ["superadmin", "organizer", "player"] as const;

export type UserRole = (typeof userRoles)[number];

export function getUserRole(value: unknown): UserRole | null {
  switch (value) {
    case "superadmin":
    case "admin":
      return "superadmin";
    case "organizer":
      return "organizer";
    case "player":
    case "participant":
      return "player";
    default:
      return null;
  }
}

export function getSafeUserRole(value: unknown): UserRole {
  return getUserRole(value) ?? "player";
}

export function canManageDrafts(role: UserRole | null | undefined) {
  return role === "superadmin" || role === "organizer";
}
