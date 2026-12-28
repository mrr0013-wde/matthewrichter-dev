"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";

// Reloads the numbers once a minute, and right away when you come back to the tab.
// Scroll position and opened rows stay put. A hidden tab doesn't ask for anything.
export function AutoRefresh() {
  const router = useRouter();
  useEffect(() => {
    const refresh = () => {
      if (!document.hidden) router.refresh();
    };
    const timer = setInterval(refresh, 60_000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [router]);
  return null;
}
