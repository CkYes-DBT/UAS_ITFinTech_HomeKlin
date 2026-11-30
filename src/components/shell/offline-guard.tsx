"use client";

import { WifiOff } from "lucide-react";
import { useTranslations } from "next-intl";
import { useEffect, useState } from "react";

// With no connection, following a link to another page would leave the site for the browser's error
// page (QA 2026-11-29, LNJ_072). The click is stopped instead, the page stays, and a line says why until
// the connection is back. Links to elsewhere (tel:, other sites, a new tab) and places on the same page
// work as they are. Capture on window, so it runs before the link's own click handling.
export function OfflineGuard() {
  const t = useTranslations("Offline");
  const [stopped, setStopped] = useState(false);

  useEffect(() => {
    function onClick(event: MouseEvent) {
      if (navigator.onLine || event.defaultPrevented || event.button !== 0) return;
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>("a[href]") : null;
      if (!link || link.target === "_blank") return;
      const url = new URL(link.href, window.location.href);
      if (url.origin !== window.location.origin) return;
      if (url.pathname === window.location.pathname && url.search === window.location.search) return;
      event.preventDefault();
      setStopped(true);
    }
    const onOnline = () => setStopped(false);
    window.addEventListener("click", onClick, true);
    window.addEventListener("online", onOnline);
    return () => {
      window.removeEventListener("click", onClick, true);
      window.removeEventListener("online", onOnline);
    };
  }, []);

  return (
    <div role="alert" aria-atomic="true" className="pointer-events-none fixed inset-x-4 bottom-24 z-(--z-toast) flex justify-center">
      {stopped ? (
        <p className="flex max-w-md items-start gap-2.5 rounded-md bg-warning-surface px-4 py-3 text-sm font-medium text-warning shadow-raised">
          <WifiOff className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
          <span>{t("stay")}</span>
        </p>
      ) : null}
    </div>
  );
}
