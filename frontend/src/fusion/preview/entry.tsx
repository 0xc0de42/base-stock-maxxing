"use client";
import { useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { FusionView } from "../FusionView";
import { createPreviewRuntime } from "./runtime";

/** The preview owns only sample data and presentation; it never creates a live host or wallet provider. */
function PreviewApp() {
  const [notice, setNotice] = useState("");
  const runtime = useMemo(() => createPreviewRuntime(setNotice), [setNotice]);
  return <>
    <FusionView runtime={runtime} />
    {notice && <div role="status" className="fixed bottom-24 right-4 z-[100] max-w-sm rounded-lg border border-white/20 bg-neutral-900 p-4 text-sm text-white">
      {notice}
      <button type="button" aria-label="Dismiss notification" onClick={() => setNotice("")} className="ml-4">×</button>
    </div>}
  </>;
}

const container = document.getElementById("fusion-preview-root");
if (!container) throw new Error("The Fusion preview mount is missing.");
createRoot(container).render(<PreviewApp />);
