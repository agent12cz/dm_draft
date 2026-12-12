"use client";

import { useState } from "react";
import Image from "next/image";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useAuth } from "@/components/AuthProvider";

export function Navbar({ helpOpensInNewTab = false }: { helpOpensInNewTab?: boolean } = {}) {
  const router = useRouter();
  const { user, profile, loading, canManageDrafts, isSuperadmin, signOut } = useAuth();
  const [isLoggingOut, setIsLoggingOut] = useState(false);
  const [logoutError, setLogoutError] = useState<string | null>(null);

  async function handleLogout() {
    if (isLoggingOut) return;
    setIsLoggingOut(true);
    setLogoutError(null);
    try {
      await signOut();
      router.replace("/login");
    } catch (error) {
      console.error("NAVBAR SIGN OUT ERROR", error);
      setLogoutError("Nepodařilo se odhlásit. Zkuste to znovu.");
    } finally {
      setIsLoggingOut(false);
    }
  }

  return (
    <header className="sticky top-0 z-20 border-b border-white/10 bg-slate-950/80 backdrop-blur-xl">
      <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 px-6 py-3 lg:px-8">
        <Link href="/" className="flex items-center gap-3">
          <Image
            src="/logos/nhl/group_breaks.png"
            alt="Group Breaks Hockey Cards"
            width={1955}
            height={1827}
            className="h-12 w-auto shrink-0 object-contain"
          />
          <div>
            <p className="text-sm font-semibold tracking-[0.2em] text-slate-300 uppercase">
              DM Draft
            </p>
            <p className="text-xs text-slate-500">Kreativní workflow</p>
          </div>
        </Link>

        {!loading && user && canManageDrafts ? (
          <nav
            aria-label="Správa draftů"
            className="flex w-full flex-wrap items-center gap-x-4 gap-y-2 text-sm text-slate-400 md:w-auto md:flex-nowrap md:gap-6"
          >
            <Link href="/" className="transition hover:text-white">
              Přehled
            </Link>
            <Link href="/draft/new" className="transition hover:text-white">
              Nový draft
            </Link>
            <Link href="/join" className="transition hover:text-white">
              Připojit se
            </Link>
            <Link href="/products" className="transition hover:text-white">
              Boxy
            </Link>
            <Link href="/rankings" className="transition hover:text-white">
              Žebříčky
            </Link>
            {isSuperadmin ? (
              <>
                <Link href="/users" className="transition hover:text-white">
                  Uživatelé
                </Link>
              </>
            ) : null}
          </nav>
        ) : null}
        <NavbarAccountMenu
          loading={loading}
          userLabel={user
            ? profile?.displayName?.trim() || user.displayName?.trim() || user.email || "Uživatel"
            : null}
          isLoggingOut={isLoggingOut}
          logoutError={logoutError}
          helpOpensInNewTab={helpOpensInNewTab}
          onLogout={() => void handleLogout()}
        />
      </div>
    </header>
  );
}

export function NavbarAccountMenu({
  loading,
  userLabel,
  isLoggingOut,
  logoutError,
  helpOpensInNewTab = false,
  onLogout,
}: {
  loading: boolean;
  userLabel: string | null;
  isLoggingOut: boolean;
  logoutError: string | null;
  helpOpensInNewTab?: boolean;
  onLogout: () => void;
}) {
  return (
    <nav aria-label="Uživatelský účet" className="flex min-w-0 flex-wrap items-center gap-2 text-sm md:gap-3">
      <Link
        href="/navod"
        {...(helpOpensInNewTab ? { target: "_blank", rel: "noopener noreferrer" } : {})}
        className="flex items-center gap-1.5 rounded-full border border-slate-700 bg-slate-900/80 px-3 py-1.5 font-semibold text-slate-200 transition hover:bg-slate-800"
      >
        <svg
          aria-hidden="true"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          className="h-4 w-4 shrink-0 text-[#8ef0b5]"
        >
          <path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20" />
          <path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2Z" />
        </svg>
        Manuál
      </Link>
      {loading ? (
        <span role="status" className="text-xs text-slate-400">Načítám přihlášení…</span>
      ) : userLabel !== null ? (
        <>
          <span title={userLabel} className="max-w-40 truncate font-semibold text-slate-200 lg:max-w-48">
            {userLabel}
          </span>
          <button
            type="button"
            onClick={onLogout}
            disabled={isLoggingOut}
            className="rounded-full border border-slate-700 bg-slate-900/80 px-3 py-1.5 font-semibold text-slate-200 transition hover:bg-slate-800 disabled:cursor-wait disabled:opacity-60"
          >
            {isLoggingOut ? "Odhlašuji…" : "Odhlásit se"}
          </button>
        </>
      ) : (
        <>
          <Link
            href="/register"
            className="rounded-full border border-slate-700 bg-slate-900/80 px-3 py-1.5 font-semibold text-slate-200 transition hover:bg-slate-800"
          >
            Registrovat
          </Link>
          <Link
            href="/login"
            className="rounded-full border border-[#18C964]/20 bg-[#18C964]/10 px-3 py-1.5 font-semibold text-[#8ef0b5] transition hover:bg-[#18C964]/20"
          >
            Přihlásit
          </Link>
        </>
      )}
      {logoutError ? <p role="alert" className="w-full text-xs text-red-300">{logoutError}</p> : null}
    </nav>
  );
}
