"use client";

import { ProtectedRoute } from "@/components/ProtectedRoute";

export default function AuthGuard({
  children,
  requiredRole,
}: {
  children: React.ReactNode;
  requiredRole?: "superadmin" | "draft-manager";
}) {
  return <ProtectedRoute requiredRole={requiredRole}>{children}</ProtectedRoute>;
}
