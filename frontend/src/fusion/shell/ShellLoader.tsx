"use client";
import { RefreshCw } from "lucide-react";
import { Button } from "../ui/Button";
import { AppLoaderPage } from "./AppLoader";
import type { Ui } from "./context";

/** Fusion's community channels for the side menu. A channel without an account yet has no button. */
export function ShellLoader({ t }: { t: Ui["t"] }) {
  return (
    <AppLoaderPage
      name={t("app.name")}
      state="loading"
      status={t("load.loading")}
      slow={{
        status: t("load.slow"),
        action: (
          <Button
            data-fusion-btn="secondary"
            variant="outline"
            onClick={() => window.location.reload()}
            className="w-full sm:w-auto"
          >
            <RefreshCw aria-hidden="true" className="h-4 w-4" />
            {t("load.retry")}
          </Button>
        ),
      }}
    />
  );
}
