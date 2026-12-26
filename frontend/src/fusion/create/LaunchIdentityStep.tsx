"use client";
import { type ReactNode } from "react";
import { type CreateForm } from "../core";
import { cx } from "../ui/classNames";
import { Field } from "../ui/Field";
import { R_CTRL } from "../ui/tokens";
import { LaunchImageField, LaunchLinkFields } from "./LaunchFrame";
import { startImagePick } from "./launchImage";
import { Section } from "./Section";
import { OptionalFields } from "./VaultLaunchParts";

import type { useCreateFlow } from "./useCreateFlow";
export function LaunchIdentityStep({ flow, title }: { flow: ReturnType<typeof useCreateFlow>; title: ReactNode }) {
  const { ui, form, feeVault, set, image, pickImage, imageFailed, setImage, setName, symbolEdited, setSymbolEdited } =
    flow;
  return (
    <Section className="space-y-5">
      <div id="launch-identity" className="space-y-5">
        {title}
        <LaunchImageField
          ui={ui}
          inputId="launch-image"
          preview={form.imagePreview}
          uploading={image.status === "uploading"}
          error={image.status === "error" ? ui.t(image.error ?? "launch.image.failed") : undefined}
          done={!!form.image}
          hint={ui.t("launch.image.portfolioHint")}
          onPick={(file) => startImagePick(() => pickImage(file), imageFailed)}
          onRemove={() => {
            set({ image: "", imagePreview: "" });
            setImage({ status: "idle" });
          }}
        />
        <div className="grid gap-3 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
          <Field
            id="fusion-create-name"
            label={`${ui.t("launch.tokenName")} *`}
            value={form.name}
            onChange={setName}
            inputMode="text"
            maxLength={32}
          />
          <Field
            id="fusion-create-symbol"
            label={`${ui.t("launch.tokenSymbol")} *`}
            hint={symbolEdited ? ui.t("launch.symbolRule") : ui.t("launch.symbolSuggested")}
            value={form.symbol}
            onChange={(symbol) => {
              setSymbolEdited(symbol !== "");
              set({
                symbol: Array.from(symbol.replace(/\s/g, "")).slice(0, 10).join(""),
              });
            }}
            inputMode="text"
          />
        </div>
        <div>
          <label htmlFor="fusion-create-description" className="text-xs text-[#9BA19A]">
            {ui.t("launch.tokenDescription")}
          </label>
          <textarea
            id="fusion-create-description"
            rows={3}
            maxLength={500}
            value={form.description}
            onChange={(event: { target: { value: string } }) => set({ description: event.target.value })}
            className={cx(
              "mt-1 w-full resize-y border border-white/15 bg-black/50 px-3 py-2 text-sm text-white outline-none focus:border-[var(--fusion-accent,#D0FF00)]",
              R_CTRL,
            )}
          />
        </div>
        {(() => {
          const links = (
            <LaunchLinkFields
              ui={ui}
              values={form}
              onChange={(key, value) => set({ [key]: value } as Partial<CreateForm>)}
            />
          );
          return feeVault ? (
            <OptionalFields
              summary={ui.t("vaultLaunch.links")}
              initiallyOpen={[form.website, form.twitter, form.telegram, form.github, form.youtube, form.debox].some(
                Boolean,
              )}
            >
              {links}
            </OptionalFields>
          ) : (
            <div>
              <p className="text-xs text-[#9BA19A]">{ui.t("launch.links")}</p>
              {links}
            </div>
          );
        })()}
      </div>
    </Section>
  );
}
