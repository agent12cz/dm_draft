"use client";

import { useEffect, useMemo, useState } from "react";
import { Navbar } from "@/components/Navbar";
import { PageContainer } from "@/components/PageContainer";
import { useAuth } from "@/components/AuthProvider";
import AuthGuard from "@/app/auth-guard";
import { callFirestoreWorker } from "@/lib/firestoreWorker";
import { userRoles, type UserRole } from "@/lib/roles";

type ManagedUserRole = UserRole | "unknown";

type ManagedUser = {
  uid: string;
  displayName: string;
  email: string;
  role: ManagedUserRole;
};

type RoleChange = {
  user: ManagedUser;
  role: "organizer" | "player";
};

type RoleFilter = "all" | ManagedUserRole;

function isRoleFilter(value: string): value is RoleFilter {
  return value === "all" || value === "unknown" || userRoles.some((role) => role === value);
}

const roleLabels: Record<ManagedUserRole, string> = {
  superadmin: "Superadmin",
  organizer: "Organizátor",
  player: "Hráč",
  unknown: "Neznámá role",
};

function UsersPageContent() {
  const { user: currentUser } = useAuth();
  const [users, setUsers] = useState<ManagedUser[]>([]);
  const [search, setSearch] = useState("");
  const [roleFilter, setRoleFilter] = useState<RoleFilter>("all");
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [roleChange, setRoleChange] = useState<RoleChange | null>(null);
  const [savingUid, setSavingUid] = useState<string | null>(null);

  useEffect(() => {
    let active = true;

    async function loadUsers() {
      try {
        const result = await callFirestoreWorker<{ users: ManagedUser[] }>("users.list");
        if (!Array.isArray(result.users)) {
          throw new Error("Server vrátil neplatný seznam uživatelů.");
        }
        if (active) {
          setUsers(result.users);
          setError(null);
        }
      } catch (loadError) {
        console.error(loadError);
        if (active) {
          setError(loadError instanceof Error
            ? loadError.message
            : "Nepodařilo se načíst uživatele.");
        }
      } finally {
        if (active) setIsLoading(false);
      }
    }

    void loadUsers();
    return () => {
      active = false;
    };
  }, []);

  const filteredUsers = useMemo(() => {
    const query = search.trim().toLocaleLowerCase("cs-CZ");
    return users.filter((user) => {
      const matchesRole = roleFilter === "all" || user.role === roleFilter;
      const matchesSearch = !query ||
        `${user.displayName} ${user.email}`.toLocaleLowerCase("cs-CZ").includes(query);
      return matchesRole && matchesSearch;
    });
  }, [roleFilter, search, users]);

  async function confirmRoleChange() {
    if (!roleChange || savingUid) return;

    const pendingChange = roleChange;
    setSavingUid(pendingChange.user.uid);
    setError(null);
    setSuccessMessage(null);
    try {
      const result = await callFirestoreWorker<{
        status: "updated" | "unchanged";
        role: "organizer" | "player";
      }>("users.set-role", {
        uid: pendingChange.user.uid,
        role: pendingChange.role,
      });
      setUsers((currentUsers) => currentUsers.map((user) =>
        user.uid === pendingChange.user.uid ? { ...user, role: result.role } : user,
      ));
      setSuccessMessage(
        result.status === "updated"
          ? `Role uživatele ${pendingChange.user.displayName || pendingChange.user.email} byla změněna na ${roleLabels[result.role]}.`
          : "Uživatel již tuto roli má.",
      );
      setRoleChange(null);
    } catch (changeError) {
      console.error(changeError);
      setError(changeError instanceof Error
        ? changeError.message
        : "Nepodařilo se změnit roli uživatele.");
    } finally {
      setSavingUid(null);
    }
  }

  return (
    <>
      <Navbar />
      <PageContainer className="py-6 lg:py-8">
        <div className="mx-auto flex w-full max-w-7xl flex-col gap-6">
          <header className="flex flex-col gap-3">
            <span className="w-fit rounded-full border border-[#18C964]/30 bg-[#18C964]/10 px-3 py-1 text-xs font-bold uppercase tracking-[0.25em] text-[#8ef0b5]">
              Administrace
            </span>
            <div>
              <h1 className="text-2xl font-black tracking-tight text-white sm:text-3xl">Uživatelé</h1>
              <p className="mt-1 text-sm text-slate-400">
                Správa rolí registrovaných účtů. Změny oprávnění se kontrolují také na serveru.
              </p>
            </div>
          </header>

          {error ? (
            <div role="alert" className="rounded-2xl border border-red-500/40 bg-red-500/10 px-4 py-3 text-sm text-red-300">
              {error}
            </div>
          ) : null}
          {successMessage ? (
            <div role="status" className="rounded-2xl border border-[#18C964]/30 bg-[#18C964]/10 px-4 py-3 text-sm text-[#8ef0b5]">
              {successMessage}
            </div>
          ) : null}

          <section aria-label="Filtry uživatelů" className="grid gap-3 rounded-3xl border border-slate-800 bg-slate-900/70 p-4 sm:grid-cols-[minmax(0,1fr)_15rem] sm:p-5">
            <label className="flex flex-col gap-2 text-sm font-medium text-slate-300">
              Hledat podle jména nebo e-mailu
              <input
                type="search"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                autoComplete="off"
                className="min-h-11 rounded-xl border border-slate-700 bg-slate-950 px-3 text-base text-white outline-none transition placeholder:text-slate-500 focus:border-[#18C964]/60 focus:ring-2 focus:ring-[#18C964]/20"
                placeholder="Jméno nebo e-mail"
              />
            </label>
            <label className="flex flex-col gap-2 text-sm font-medium text-slate-300">
              Filtrovat podle role
              <select
                value={roleFilter}
                onChange={(event) => {
                  if (isRoleFilter(event.target.value)) setRoleFilter(event.target.value);
                }}
                className="min-h-11 rounded-xl border border-slate-700 bg-slate-950 px-3 text-base text-white outline-none transition focus:border-[#18C964]/60 focus:ring-2 focus:ring-[#18C964]/20"
              >
                <option value="all">Všechny role</option>
                {userRoles.map((role) => (
                  <option key={role} value={role}>{roleLabels[role]}</option>
                ))}
                <option value="unknown">{roleLabels.unknown}</option>
              </select>
            </label>
          </section>

          <div className="flex items-center justify-between text-sm text-slate-400">
            <span>{isLoading ? "Načítám uživatele…" : `${filteredUsers.length} z ${users.length} uživatelů`}</span>
          </div>

          {isLoading ? (
            <div role="status" className="rounded-3xl border border-slate-800 bg-slate-900/70 p-8 text-center text-slate-400">
              Načítám seznam uživatelů…
            </div>
          ) : filteredUsers.length ? (
            <div
              role="table"
              aria-label="Seznam uživatelů"
              className="overflow-hidden rounded-2xl border border-slate-800 bg-slate-900/70"
            >
              <div role="rowgroup">
                <div
                  role="row"
                  className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)_4.25rem_3.75rem] gap-1 border-b border-slate-700 px-2 py-2 text-[10px] font-bold uppercase tracking-wide text-slate-400 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)_9rem_15rem] sm:gap-3 sm:px-4 sm:text-xs"
                >
                  <span role="columnheader" className="truncate">Jméno</span>
                  <span role="columnheader" className="truncate">E-mail</span>
                  <span role="columnheader">Role</span>
                  <span role="columnheader" className="text-right">Akce</span>
                </div>
              </div>
              <ul role="rowgroup">
                {filteredUsers.map((user) => {
                  const nextRole = user.role === "player"
                    ? "organizer"
                    : user.role === "organizer"
                      ? "player"
                      : null;
                  const actionLabel = user.role === "player"
                    ? "Povýšit na organizátora"
                    : "Degradovat na hráče";
                  return (
                    <li
                      key={user.uid}
                      role="row"
                      className="grid h-12 grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)_4.25rem_3.75rem] items-center gap-1 border-b border-slate-800/80 px-2 last:border-b-0 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)_9rem_15rem] sm:gap-3 sm:px-4"
                    >
                      <span
                        role="cell"
                        title={user.displayName || "Bez jména"}
                        className="truncate text-xs font-semibold text-white sm:text-sm"
                      >
                        {user.displayName || "Bez jména"}
                      </span>
                      <span
                        role="cell"
                        title={user.email || "E-mail není uveden"}
                        className="truncate text-[11px] text-slate-400 sm:text-sm"
                      >
                        {user.email || "E-mail není uveden"}
                      </span>
                      <span role="cell" className="min-w-0">
                        <span
                          title={roleLabels[user.role]}
                          className={`inline-flex max-w-full truncate rounded-full border px-1.5 py-0.5 text-[10px] font-bold sm:px-2.5 sm:text-xs ${
                            user.role === "superadmin"
                              ? "border-amber-400/30 bg-amber-400/10 text-amber-200"
                              : user.role === "organizer"
                                ? "border-[#18C964]/30 bg-[#18C964]/10 text-[#8ef0b5]"
                                : user.role === "player"
                                  ? "border-slate-600 bg-slate-800 text-slate-200"
                                  : "border-red-400/30 bg-red-400/10 text-red-200"
                          }`}
                        >
                          {roleLabels[user.role]}
                        </span>
                      </span>
                      <span role="cell" className="flex justify-end">
                        {nextRole && user.uid !== currentUser?.uid ? (
                          <button
                            type="button"
                            aria-label={actionLabel}
                            disabled={savingUid !== null}
                            onClick={() => {
                              setError(null);
                              setRoleChange({ user, role: nextRole });
                            }}
                            className="h-8 whitespace-nowrap rounded-lg border border-slate-700 bg-slate-950 px-1.5 text-[10px] font-semibold text-slate-100 transition hover:border-[#18C964]/50 hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50 sm:px-3 sm:text-xs"
                          >
                            {user.role === "player" ? "Povýšit" : "Degradovat"}
                          </button>
                        ) : (
                          <span
                            title="Roli nelze změnit zde"
                            aria-label="Roli nelze změnit zde"
                            className="text-center text-xs text-slate-500"
                          >
                            <span className="sm:hidden">—</span>
                            <span className="hidden sm:inline">Nelze změnit</span>
                          </span>
                        )}
                      </span>
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : (
            <div className="rounded-3xl border border-slate-800 bg-slate-900/70 p-8 text-center text-sm text-slate-400">
              {users.length ? "Žádní uživatelé neodpovídají filtru." : "Seznam uživatelů je prázdný."}
            </div>
          )}
        </div>
      </PageContainer>

      {roleChange ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 p-4 backdrop-blur-sm"
          onKeyDown={(event) => {
            if (event.key === "Escape" && savingUid === null) setRoleChange(null);
          }}
        >
          <section
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="role-change-title"
            aria-describedby="role-change-description"
            className="w-full max-w-lg rounded-3xl border border-slate-700 bg-slate-900 p-5 shadow-2xl shadow-black/50 sm:p-7"
          >
            <h2 id="role-change-title" className="text-xl font-bold text-white">Potvrdit změnu role</h2>
            <p id="role-change-description" className="mt-3 text-sm leading-6 text-slate-300">
              Uživatel {roleChange.user.displayName || roleChange.user.email} bude mít roli{" "}
              <strong className="text-white">{roleLabels[roleChange.role]}</strong>.
              Jeho drafty ani ostatní uživatelská data se nemažou.
            </p>
            {error ? (
              <p role="alert" className="mt-4 rounded-xl border border-red-500/40 bg-red-500/10 px-3 py-2 text-sm text-red-300">
                {error}
              </p>
            ) : null}
            <div className="mt-6 flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
              <button
                type="button"
                disabled={savingUid !== null}
                onClick={() => setRoleChange(null)}
                className="min-h-11 rounded-xl border border-slate-700 px-4 py-2 text-sm font-semibold text-slate-200 transition hover:bg-slate-800 disabled:opacity-50"
              >
                Zrušit
              </button>
              <button
                type="button"
                disabled={savingUid !== null}
                onClick={() => void confirmRoleChange()}
                className="min-h-11 rounded-xl bg-gradient-to-r from-[#18C964] to-[#13b15a] px-4 py-2 text-sm font-bold text-slate-950 transition hover:brightness-110 disabled:cursor-wait disabled:opacity-60"
              >
                {savingUid ? "Ukládám…" : "Potvrdit změnu"}
              </button>
            </div>
          </section>
        </div>
      ) : null}
    </>
  );
}

export default function UsersPage() {
  return (
    <AuthGuard>
      <UsersPageContent />
    </AuthGuard>
  );
}
