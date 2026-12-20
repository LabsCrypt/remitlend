"use client";

/**
 * components/providers/QueryProvider.tsx
 *
 * Wraps the application with TanStack Query's QueryClientProvider.
 * Must be a client component since QueryClient is browser-side state.
 *
 * Usage: wrap your root layout children with <QueryProvider>
 */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ReactQueryDevtools } from "@tanstack/react-query-devtools";
import { useEffect, useState, type ReactNode } from "react";
import { rehydrateUserStore } from "../../stores/useUserStore";
import { SessionExpiryHandler } from "./SessionExpiryHandler";

interface QueryProviderProps {
  children: ReactNode;
}

export function QueryProvider({ children }: QueryProviderProps) {
  /**
   * useState ensures a new QueryClient is created per component instance
   * (not shared across requests in SSR environments).
   */
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            // Data is considered fresh for 60 seconds — avoids unnecessary refetches
            staleTime: 60 * 1000,
            // Retry failed requests (but don't spin when offline)
            retry: (failureCount) => {
              if (typeof navigator !== "undefined" && navigator.onLine === false) {
                return false;
              }
              return failureCount < 2;
            },
            // Refetch when the browser window regains focus
            refetchOnWindowFocus: true,
            // Refetch when connection is restored
            refetchOnReconnect: true,
          },
          mutations: {
            // Never retry mutations: most mutationFns are non-idempotent
            // (loan repayment, remittance creation, etc.) and retrying after
            // a transient error can duplicate a request the server already processed.
            retry: false,
          },
        },
      }),
  );

  // The user store uses `skipHydration` (#2301) to avoid SSR mismatches, so the
  // persisted session must be restored explicitly once on the client.
  useEffect(() => {
    rehydrateUserStore();
  }, []);

  return (
    <QueryClientProvider client={queryClient}>
      {/* Listen for 401 auth:session-expired events and trigger full logout */}
      <SessionExpiryHandler />
      {children}
      {/* DevTools only render in development */}
      <ReactQueryDevtools initialIsOpen={false} />
    </QueryClientProvider>
  );
}
