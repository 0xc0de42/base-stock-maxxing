"use client";
import { useEffect, useState, type ReactNode } from "react";
import {
  ArrowLeft,
  Check,
  ChevronRight,
  Github,
  Globe,
  ImagePlus,
  MessageCircle,
  RefreshCw,
  Send,
  Twitter,
  X,
  Youtube,
} from "lucide-react";
import { LAUNCH_LINK_EXAMPLES } from "../../config/constants";
import { linkBad, type LinkKey } from "../core";
import type { Ui } from "../shell/context";
import { Button } from "../ui/Button";
import { cx } from "../ui/classNames";
import { ACCENT_TEXT, QUIET_BTN, R_CTRL } from "../ui/tokens";

/** Shared pieces of the four-step launch wizard. Legacy and combined launches render the same frame. */

const pad = (n: number) => String(n).padStart(2, "0");

export const LAUNCH_STEP_CSS =
  "@keyframes h-step-next{from{opacity:0;transform:translateX(32px)}to{opacity:1;transform:none}}@keyframes h-step-prev{from{opacity:0;transform:translateX(-32px)}to{opacity:1;transform:none}}@keyframes h-rise{from{opacity:0;transform:translateY(14px)}to{opacity:1;transform:none}}@media (prefers-reduced-motion:no-preference){[data-fusion-step]{animation:.42s cubic-bezier(.2,.8,.2,1) both}[data-fusion-step=next]{animation-name:h-step-next}[data-fusion-step=prev]{animation-name:h-step-prev}}";

/** Which way a step slides in. The stylesheet above runs it only for visitors who allow motion. */
export const stepDirection = (dir: 1 | -1) => (dir > 0 ? "next" : "prev");

export function LaunchStepBar({
  ui,
  steps,
  stage,
  onStep,
  disabled,
  flagged,
}: {
  ui: Ui;
  steps: readonly string[];
  stage: number;
  onStep: (n: number) => void;
  disabled: (n: number) => boolean;
  flagged: (n: number) => boolean;
}) {
  return (
    <div className="mt-4">
      <nav
        aria-label={ui.t("launch.stepsLabel")}
        className="grid gap-1.5"
        style={{ gridTemplateColumns: `repeat(${steps.length}, minmax(0, 1fr))` }}
      >
        {steps.map((name, n) => (
          <button
            key={n}
            type="button"
            onClick={() => onStep(n)}
            disabled={disabled(n)}
            aria-current={n === stage ? "step" : undefined}
            aria-label={`${pad(n + 1)} ${name}`}
            className="group flex min-h-[44px] min-w-0 flex-col gap-1.5 text-left lg:min-h-0"
          >
            <span
              data-fusion-bar=""
              className={cx(
                "block h-1.5 w-full transition-colors",
                n <= stage ? "bg-accent" : "bg-white/10 group-hover:bg-white/25",
              )}
            />
            <span
              className={cx(
                "flex min-w-0 items-center gap-1.5 font-mono text-micro font-bold uppercase tracking-wider",
                n === stage ? "text-white" : "text-dim group-hover:text-white",
              )}
            >
              <span className={n <= stage ? ACCENT_TEXT : undefined}>{pad(n + 1)}</span>
              <span className="hidden truncate sm:inline">{name}</span>
              {flagged(n) && n < stage ? <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 bg-warning" /> : null}
            </span>
          </button>
        ))}
      </nav>
      <p className="mt-2 font-mono text-xs font-bold uppercase tracking-wider sm:hidden">
        <span className={ACCENT_TEXT}>{pad(stage + 1)}</span> {steps[stage]}
        <span className="text-dim"> / {pad(steps.length)}</span>
      </p>
    </div>
  );
}

export const MEGA_BUTTON =
  "flex min-h-[52px] items-center gap-3 border-[3px] border-ink bg-accent px-5 text-base font-black uppercase tracking-tight text-ink sm:text-lg";

/** Back, Start over (with confirmation), the draft notice and either Next or the final action. */
export function LaunchFooter({
  ui,
  steps,
  stage,
  onBack,
  onStep,
  nextDisabled,
  onStartOver,
  draftSession,
  finalAction,
}: {
  ui: Ui;
  steps: readonly string[];
  stage: number;
  onBack: () => void;
  onStep: (n: number) => void;
  nextDisabled: boolean;
  onStartOver: () => void;
  draftSession: boolean;
  finalAction: ReactNode;
}) {
  const [confirmReset, setConfirmReset] = useState(false);
  useEffect(() => {
    if (!confirmReset) return;
    const timer = setTimeout(() => setConfirmReset(false), 5000);
    return () => clearTimeout(timer);
  }, [confirmReset]);
  const last = stage === steps.length - 1;
  return (
    <div data-fusion-split="" className="flex flex-wrap items-center gap-3 border-t border-white/[0.08] p-4">
      <div className="mr-auto flex min-w-0 flex-wrap items-center gap-x-2 gap-y-3">
        <Button
          data-fusion-btn="secondary"
          variant="outline"
          onClick={() => (stage > 0 ? onStep(stage - 1) : onBack())}
          aria-label={ui.t("launch.backTo", { name: stage > 0 ? steps[stage - 1] : ui.t("launch.back") })}
          className="min-h-[52px] px-4"
        >
          <ArrowLeft aria-hidden="true" className="h-4 w-4" />
          {ui.t("common.back")}
          <span className="hidden font-semibold normal-case tracking-normal text-muted sm:inline">
            · {stage > 0 ? steps[stage - 1] : ui.t("launch.back")}
          </span>
        </Button>
        {confirmReset ? null : (
          <button
            type="button"
            data-fusion-btn="quiet"
            data-fusion-tone="danger"
            onClick={() => setConfirmReset(true)}
            aria-label={ui.t("launch.startOver")}
            className={QUIET_BTN}
          >
            <RefreshCw aria-hidden="true" className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">{ui.t("launch.startOver")}</span>
          </button>
        )}
        {draftSession ? (
          <span role="status" className="w-full text-xs font-semibold text-warning sm:w-auto">
            {ui.t("launch.draftSession")}
          </span>
        ) : null}
      </div>
      {confirmReset ? (
        <span
          role="group"
          aria-label={ui.t("launch.startOverConfirm")}
          className="order-last flex w-full flex-wrap items-center border border-down/40 bg-down/10 sm:order-none sm:w-auto"
        >
          <span className="px-2.5 text-xs font-semibold text-white">{ui.t("launch.startOverConfirm")}</span>
          <button
            type="button"
            data-fusion-btn="quiet"
            data-fusion-tone="danger"
            onClick={() => {
              setConfirmReset(false);
              onStartOver();
            }}
            className={cx(QUIET_BTN, "text-danger")}
          >
            {ui.t("launch.startOverYes")}
          </button>
          <button type="button" data-fusion-btn="quiet" onClick={() => setConfirmReset(false)} className={QUIET_BTN}>
            {ui.t("common.cancel")}
          </button>
        </span>
      ) : null}
      {!last ? (
        <button
          type="button"
          data-fusion-mega=""
          aria-label={ui.t("launch.nextStep", { name: steps[stage + 1] })}
          onClick={() => onStep(stage + 1)}
          disabled={nextDisabled}
          className={cx(MEGA_BUTTON, "disabled:cursor-not-allowed disabled:opacity-50")}
        >
          <span className="sm:hidden">{ui.t("common.next")}</span>
          <span className="hidden sm:inline">{ui.t("launch.nextStep", { name: steps[stage + 1] })}</span>
          <ChevronRight aria-hidden="true" className="h-5 w-5" />
        </button>
      ) : (
        <div className="contents max-sm:[&>button]:w-full max-sm:[&>button]:justify-center">{finalAction}</div>
      )}
    </div>
  );
}

/** Artwork picker with preview; uploading is the caller's adapter. */
export function LaunchImageField({
  ui,
  inputId,
  preview,
  uploading,
  error,
  done,
  hint,
  required = true,
  onPick,
  onRemove,
}: {
  ui: Ui;
  inputId: string;
  preview: string;
  uploading: boolean;
  error?: string;
  done: boolean;
  hint: string;
  required?: boolean;
  onPick: (file: File) => void;
  onRemove: () => void;
}) {
  return (
    <div className="flex flex-wrap items-start gap-4">
      <label
        htmlFor={inputId}
        className={cx(
          "relative grid h-28 w-28 shrink-0 cursor-pointer place-items-center overflow-hidden border-2 border-dashed",
          preview ? "border-white/15" : "border-white/30 hover:border-white/60",
        )}
      >
        {preview ? (
          <img src={preview} alt="" className="h-full w-full object-cover" />
        ) : (
          <span className="flex flex-col items-center gap-1 px-2 text-center text-xs text-muted">
            <ImagePlus aria-hidden="true" className="h-6 w-6" />
            {ui.t("launch.image.choose")}
          </span>
        )}
        {uploading ? (
          <span className="absolute inset-0 grid place-items-center bg-black/60 font-mono text-micro">
            {ui.t("launch.image.uploading")}
          </span>
        ) : null}
      </label>
      <input
        id={inputId}
        type="file"
        accept="image/png,image/jpeg,image/gif,image/webp"
        className="sr-only"
        onChange={(event: { target: { files: FileList | null; value: string } }) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) onPick(file);
        }}
      />
      <div className="min-w-0 flex-1 space-y-1.5">
        <p className="text-sm font-semibold">
          {ui.t("launch.image.label")}
          {required ? (
            <>
              {" "}
              <span className={ACCENT_TEXT}>*</span>
            </>
          ) : null}
        </p>
        <p className="text-xs leading-5 text-muted">{hint}</p>
        {error ? <p className="text-xs text-danger">{error}</p> : null}
        {done ? (
          <p className="text-micro text-dim">
            <Check aria-hidden="true" className={cx("mr-1 inline h-3 w-3", ACCENT_TEXT)} />
            {ui.t("launch.image.done")}
          </p>
        ) : null}
        {/* Before a pick the framed area is the button. */}
        {preview ? (
          <div className="flex gap-2 pt-1">
            <label
              htmlFor={inputId}
              className={cx(
                "inline-flex h-8 cursor-pointer items-center gap-1.5 border border-white/15 px-3 text-xs font-semibold hover:border-white/30",
                R_CTRL,
              )}
            >
              <ImagePlus aria-hidden="true" className="h-3.5 w-3.5" />
              {ui.t("launch.image.replace")}
            </label>
            <button
              type="button"
              onClick={onRemove}
              className={cx(
                "inline-flex h-8 items-center gap-1.5 border border-white/15 px-3 text-xs font-semibold hover:border-white/30",
                R_CTRL,
              )}
            >
              <X aria-hidden="true" className="h-3.5 w-3.5" />
              {ui.t("launch.image.remove")}
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
}

const LINKS: Array<{ key: LinkKey; icon: typeof Globe }> = [
  { key: "website", icon: Globe },
  { key: "twitter", icon: Twitter },
  { key: "telegram", icon: Send },
  { key: "github", icon: Github },
  { key: "youtube", icon: Youtube },
  { key: "debox", icon: MessageCircle },
];

export function LaunchLinkFields({
  ui,
  values,
  onChange,
}: {
  ui: Ui;
  values: Partial<Record<LinkKey, string>>;
  onChange: (key: LinkKey, value: string) => void;
}) {
  return (
    <div className="mt-2 grid gap-2 sm:grid-cols-2">
      {LINKS.map(({ key, icon: Icon }) => {
        const value = values[key] ?? "";
        return (
          <div key={key}>
            <label
              className={cx(
                "flex h-11 items-center gap-2 border bg-black/50 pl-3",
                R_CTRL,
                linkBad(value) ? "border-down/60" : "border-white/15 focus-within:border-accent",
              )}
            >
              <Icon aria-hidden="true" className="h-4 w-4 shrink-0 text-muted" />
              <span className="sr-only">{ui.t(`launch.link.${key}`)}</span>
              <input
                type="url"
                inputMode="url"
                autoComplete="off"
                placeholder={`${ui.t(`launch.link.${key}`)} · ${LAUNCH_LINK_EXAMPLES[key]}`}
                value={value}
                onChange={(event: { target: { value: string } }) => onChange(key, event.target.value)}
                className="h-full min-w-0 flex-1 border-0 bg-transparent pr-3 text-sm text-white outline-none"
                style={{ border: 0, background: "transparent", boxShadow: "none" }}
              />
            </label>
            {linkBad(value) ? <p className="mt-1 text-xs text-danger">{ui.t("launch.linkBad")}</p> : null}
          </div>
        );
      })}
    </div>
  );
}
