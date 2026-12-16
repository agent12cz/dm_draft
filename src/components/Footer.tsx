"use client";

import { usePathname } from "next/navigation";

export default function Footer() {
  const pathname = usePathname();

  if (
    pathname.startsWith("/play/") ||
    pathname.startsWith("/view/") ||
    (pathname.startsWith("/draft/") &&
      pathname !== "/draft/new")
  ) {
    return null;
  }

  return (
    <footer className="mt-auto border-t border-slate-800 bg-slate-950/90 px-4 py-4">
      <div className="mx-auto max-w-7xl text-center">
        <p className="font-semibold tracking-widest text-[#18c964]">
          DM DRAFT
        </p>

        <p className="mt-1 text-sm text-slate-400">
          Vytvořeno pod značkou DM Group Breaks.
        </p>

        <div className="mt-3 flex flex-wrap justify-center gap-6">
          <a
            href="https://www.facebook.com/groups/166407875292022"
            target="_blank"
            rel="noopener noreferrer"
            className="flex items-center gap-2 font-medium text-blue-400 transition hover:text-blue-300"
          >
            <svg
              viewBox="0 0 24 24"
              fill="currentColor"
              className="h-5 w-5"
              aria-hidden="true"
            >
              <path d="M24 12a12 12 0 1 0-13.875 11.854v-8.385H7.078V12h3.047V9.356c0-3.007 1.792-4.669 4.533-4.669 1.312 0 2.686.235 2.686.235v2.953h-1.513c-1.491 0-1.956.925-1.956 1.874V12h3.328l-.532 3.469h-2.796v8.385A12 12 0 0 0 24 12Z" />
            </svg>
            Facebook
          </a>

          <a
            href="https://www.youtube.com/@DMGroupBreaks"
            target="_blank"
            rel="noopener noreferrer"
            className="flex items-center gap-2 font-medium text-red-500 transition hover:text-red-400"
          >
            <svg
              viewBox="0 0 24 24"
              fill="currentColor"
              className="h-6 w-6"
              aria-hidden="true"
            >
              <path d="M23.5 6.2a3 3 0 0 0-2.1-2.1C19.5 3.6 12 3.6 12 3.6s-7.5 0-9.4.5A3 3 0 0 0 .5 6.2 31 31 0 0 0 0 12a31 31 0 0 0 .5 5.8 3 3 0 0 0 2.1 2.1c1.9.5 9.4.5 9.4.5s7.5 0 9.4-.5a3 3 0 0 0 2.1-2.1A31 31 0 0 0 24 12a31 31 0 0 0-.5-5.8ZM9.6 15.6V8.4l6.3 3.6-6.3 3.6Z" />
            </svg>
            YouTube
          </a>
        </div>

        <p className="mt-3 text-xs text-slate-400">
          © 2026 DM Draft | DM Group Breaks
        </p>

        <p className="mt-1 text-xs text-slate-500">
          Všechna práva vyhrazena.
        </p>
      </div>
    </footer>
  );
}
