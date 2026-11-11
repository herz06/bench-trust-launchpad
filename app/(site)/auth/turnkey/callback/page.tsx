"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { HomeView } from "@/app/components/site/home-view";
import { ConnectionLoader, Mark } from "@/app/components/site/shared";
import { finishXSignIn } from "@/app/lib/turnkey/client";

/**
 * X sends the member back here (phase 1's callback path, registered with the
 * X app). The page finishes the sign-in in the browser, then loads the page
 * the member started from, so that page is rendered for them from the start.
 */
export default function TurnkeyCallbackPage() {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const handled = useRef(false);

  useEffect(() => {
    if (handled.current) return;
    handled.current = true;
    finishXSignIn(window.location.search)
      .then((returnTo) => window.location.replace(returnTo))
      .catch((reason: unknown) =>
        setError(reason instanceof Error ? reason.message : "X sign-in failed")
      );
  }, []);

  return (
    <main className="relative min-h-dvh overflow-hidden bg-white text-[#002B2F]">
      <div
        inert
        aria-hidden="true"
        className="pointer-events-none fixed inset-0 scale-[1.015] select-none blur-[5px]"
      >
        <HomeView forceSignedOut />
      </div>
      <div className="fixed inset-0 grid place-items-center bg-white/35 p-6 backdrop-blur-[2px]">
        <section className="w-[min(calc(100%-32px),430px)] rounded-[28px] border border-white/70 bg-white/95 p-6 text-center shadow-[0_30px_90px_rgba(0,43,47,0.22)] sm:p-8">
          <Mark className="mx-auto mb-4 h-7 w-7 text-[#008B7F]" />
          <h1 className="text-sm font-medium tracking-[-0.015em]">
            {error ? "Sign-in failed" : "Connecting your X account..."}
          </h1>
          {error ? (
            <>
              <p className="mt-2 max-w-xs text-xs leading-5 text-[#002B2F]/50">
                {error}
              </p>
              <button
                className="mt-5 rounded-full bg-[#002B2F] px-5 py-2 text-xs font-medium text-white transition hover:bg-[#008B7F]"
                onClick={() => router.replace("/")}
              >
                Return home
              </button>
            </>
          ) : (
            <div className="mt-3">
              <ConnectionLoader />
            </div>
          )}
        </section>
      </div>
    </main>
  );
}
