"use client";
import { useState } from "react";
import type { Option, Result } from "@fusion/catalog-contracts";
import { LaunchImageField, LaunchLinkFields } from "../create/LaunchFrame";
import { readImagePreview, startImagePick } from "../create/launchImage";
import { suggestTicker } from "../create/suggestTicker";
import type { Ui } from "../shell/context";
import { cx } from "../ui/classNames";
import { Field } from "../ui/Field";
import { SecNo } from "../ui/SectionTitle";
import { R_CTRL } from "../ui/tokens";
import type { CombinedDraft, CombinedPolicy, CombinedPort, DraftIssue } from "./types";
import { issuesFor } from "./view";

const IMAGE_TYPES = /^image\/(png|jpeg|gif|webp)$/;
const MAX_IMAGE_BYTES = 3 * 1024 * 1024;

export function IssueText({ issues }: { issues: readonly DraftIssue[] }) {
  return issues.length ? (
    <>
      {issues.map((issue) => (
        <p key={issue.code} className="mt-1 text-xs text-[#FF9AA6]">
          {issue.message}
        </p>
      ))}
    </>
  ) : null;
}

/** Both identities a launch creates, from the naming policy. The UI never shortens or rewrites a symbol. */
function IdentityPair({
  ui,
  symbol,
  portfolio,
}: {
  ui: Ui;
  symbol: string;
  portfolio: Option<Result<string, string>>;
}) {
  const derived = portfolio.kind === "some" ? portfolio.value : undefined;
  const row = (tag: string, title: string, note: string, value: string | undefined) => (
    <li className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1 py-2.5">
      <span className="min-w-0">
        <span className="block text-sm font-semibold">{title}</span>
        <span className="block text-xs leading-5 text-[#7C827C]">{note}</span>
      </span>
      <span className="flex items-center gap-2 font-mono text-sm font-bold">
        <span className="border border-white/15 px-1.5 text-[10px] text-[#9BA19A]">{tag}</span>
        {value ?? "—"}
      </span>
    </li>
  );
  return (
    <div>
      <p className="text-xs text-[#9BA19A]">{ui.t("combined.identity.pair")}</p>
      <ul aria-live="polite" className={cx("mt-2 divide-y divide-white/[0.06] border border-white/10 px-3", R_CTRL)}>
        {row(
          "C",
          ui.t("combined.identity.community"),
          ui.t("combined.identity.communityNote"),
          symbol.trim() || undefined,
        )}
        {row(
          "F",
          ui.t("combined.identity.portfolio"),
          ui.t("combined.identity.portfolioNote"),
          derived?.kind === "ok" ? derived.value : undefined,
        )}
      </ul>
      {!symbol.trim() ? (
        <p className="mt-1 text-xs text-[#7C827C]">{ui.t("combined.identity.symbolPending")}</p>
      ) : derived?.kind === "error" ? (
        <p className="mt-1 text-xs text-[#FF9AA6]">{derived.error}</p>
      ) : null}
    </div>
  );
}

export function IdentityStep({
  ui,
  draft,
  patch,
  policy,
  portfolioSymbol,
  issues,
  upload,
}: {
  ui: Ui;
  draft: CombinedDraft;
  patch: (next: Partial<CombinedDraft>) => void;
  policy: Option<CombinedPolicy>;
  portfolioSymbol: Option<Result<string, string>>;
  issues: readonly DraftIssue[];
  upload: CombinedPort["uploadImage"];
}) {
  const [image, setImage] = useState<{ status: "idle" | "uploading" } | { status: "error"; message: string }>({
    status: "idle",
  });
  const [symbolEdited, setSymbolEdited] = useState(draft.symbol !== "" && draft.symbol !== suggestTicker(draft.name));
  const metadata = policy.kind === "some" ? policy.value.metadata : undefined;
  const uploadBlocked = metadata?.upload.status === "unavailable" ? metadata.upload.reason : undefined;
  const preview =
    draft.image.kind === "published"
      ? draft.image.preview
      : draft.image.kind === "url" && draft.image.text.startsWith("https://")
        ? draft.image.text
        : "";

  const imageFailed = () => setImage({ status: "error", message: ui.t("launch.image.failed") });
  const pick = async (file: File) => {
    if (uploadBlocked)
      return setImage({ status: "error", message: ui.t("combined.identity.imageBlocked", { reason: uploadBlocked }) });
    if (!IMAGE_TYPES.test(file.type)) return setImage({ status: "error", message: ui.t("launch.image.badType") });
    if (file.size > MAX_IMAGE_BYTES) return setImage({ status: "error", message: ui.t("launch.image.tooBig") });
    const local = await readImagePreview(file);
    if (local.kind === "error") return imageFailed();
    setImage({ status: "uploading" });
    const result = await upload(file);
    if (result.kind === "error") return setImage({ status: "error", message: result.error.message });
    patch({ image: { kind: "published", uri: result.value.uri, preview: local.value } });
    setImage({ status: "idle" });
  };
  const hasLinks = Object.values(draft.links).some(Boolean);

  return (
    <div id="launch-identity" className="space-y-5">
      <h3 className="text-base font-bold leading-snug">
        <SecNo n={1} />
        {ui.t("launch.sec.identity")}
      </h3>
      <div>
        <LaunchImageField
          ui={ui}
          inputId="combined-launch-image"
          preview={preview}
          uploading={image.status === "uploading"}
          error={
            image.status === "error"
              ? image.message
              : uploadBlocked
                ? ui.t("combined.identity.imageBlocked", { reason: uploadBlocked })
                : undefined
          }
          done={draft.image.kind === "published"}
          hint={ui.t("combined.identity.hint")}
          onPick={(file) => startImagePick(() => pick(file), imageFailed)}
          onRemove={() => {
            patch({ image: { kind: "none" } });
            setImage({ status: "idle" });
          }}
        />
        <IssueText issues={issuesFor(issues, "image")} />
      </div>
      <div className="grid gap-3 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        <div>
          <Field
            id="fusion-create-name"
            label={`${ui.t("launch.tokenName")} *`}
            inputMode="text"
            value={draft.name}
            onChange={(name) => patch(symbolEdited ? { name } : { name, symbol: suggestTicker(name) })}
          />
          <IssueText issues={issuesFor(issues, "name")} />
        </div>
        <div>
          <Field
            id="fusion-create-symbol"
            label={`${ui.t("launch.tokenSymbol")} *`}
            inputMode="text"
            value={draft.symbol}
            hint={symbolEdited ? undefined : ui.t("launch.symbolSuggested")}
            onChange={(symbol) => {
              setSymbolEdited(symbol !== "");
              patch({ symbol });
            }}
          />
          <IssueText issues={issuesFor(issues, "symbol")} />
        </div>
      </div>
      <IdentityPair ui={ui} symbol={draft.symbol} portfolio={portfolioSymbol} />
      <div>
        <label htmlFor="fusion-create-description" className="text-xs text-[#9BA19A]">
          {ui.t("launch.tokenDescription")}
        </label>
        <textarea
          id="fusion-create-description"
          rows={3}
          value={draft.description}
          onChange={(event: { target: { value: string } }) => patch({ description: event.target.value })}
          className={cx(
            "mt-1 w-full resize-y border border-white/15 bg-black/50 px-3 py-2 text-sm text-white outline-none focus:border-[var(--fusion-accent,#D0FF00)]",
            R_CTRL,
          )}
        />
        <IssueText issues={issuesFor(issues, "description")} />
      </div>
      <details open={hasLinks}>
        <summary className="cursor-pointer text-xs text-[#9BA19A]">{ui.t("combined.identity.optionalLinks")}</summary>
        <LaunchLinkFields
          ui={ui}
          values={draft.links}
          onChange={(key, value) => patch({ links: { ...draft.links, [key]: value } })}
        />
        <IssueText issues={issuesFor(issues, "links")} />
      </details>
    </div>
  );
}
