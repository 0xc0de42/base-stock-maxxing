import { forwardRef, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode } from "react";
import { Loader2 } from "lucide-react";
import { clsx } from "clsx";
import { twMerge } from "tailwind-merge";

const classes = (...values: Parameters<typeof clsx>) => twMerge(clsx(...values));
type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: "default" | "secondary" | "outline" | "ghost" | "destructive";
  size?: "default" | "sm" | "lg" | "icon";
  loading?: boolean;
};
const tones = {
  default: "bg-[#D0FF00] text-black hover:bg-[#BDE800]",
  secondary: "bg-neutral-800 text-white hover:bg-neutral-700",
  outline: "border border-neutral-700 bg-black text-neutral-200 hover:border-[#D0FF00]",
  ghost: "text-neutral-200 hover:bg-neutral-900",
  destructive: "border border-red-500 text-red-400 hover:bg-red-950",
};
const sizes = { default: "h-10 px-4", sm: "h-8 px-3 text-xs", lg: "h-12 px-5", icon: "h-10 w-10" };
export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = "default", size = "default", loading = false, disabled, className, children, ...props },
  ref,
) {
  return (
    <button
      ref={ref}
      data-ui="button"
      disabled={disabled || loading}
      className={classes(
        "inline-flex items-center justify-center gap-2 rounded-md text-sm font-semibold uppercase focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-lime-400 disabled:pointer-events-none disabled:opacity-50",
        tones[variant],
        sizes[size],
        className,
      )}
      {...props}
    >
      {loading && <Loader2 aria-hidden className="h-4 w-4 animate-spin" />}
      {children}
    </button>
  );
});
export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(function Input(
  { className, ...props },
  ref,
) {
  return (
    <input
      ref={ref}
      data-ui="input"
      className={classes(
        "h-11 w-full rounded-md border border-neutral-700 bg-black px-3 py-2 text-sm text-white outline-none placeholder:text-neutral-500 focus:border-lime-400 focus:ring-2 focus:ring-lime-400/20 disabled:opacity-50",
        className,
      )}
      {...props}
    />
  );
});
type Tone = "neutral" | "info" | "success" | "warning" | "danger";
const statusTones: Record<Tone, string> = {
  neutral: "border-neutral-700 text-neutral-200",
  info: "border-neutral-700 text-neutral-200",
  success: "border-lime-400/50 text-lime-300",
  warning: "border-amber-400/50 text-amber-200",
  danger: "border-red-400/50 text-red-300",
};
export function Alert({
  children,
  tone = "info",
  className,
}: {
  children: ReactNode;
  tone?: Tone;
  className?: string;
}) {
  return (
    <div
      role={tone === "danger" ? "alert" : "status"}
      className={classes("rounded-md border bg-black p-3 text-sm leading-6", statusTones[tone], className)}
    >
      {children}
    </div>
  );
}
export function StatusBadge({ children, tone = "neutral" }: { children: ReactNode; tone?: Tone }) {
  return (
    <span
      className={classes(
        "inline-flex rounded-md border px-2.5 py-1 text-xs font-semibold uppercase",
        statusTones[tone],
      )}
    >
      {children}
    </span>
  );
}
export type TxButtonState =
  | "idle"
  | "validating"
  | "approving"
  | "approval_confirming"
  | "simulating"
  | "writing"
  | "confirming"
  | "success"
  | "failed";
const labels: Record<TxButtonState, string> = {
  idle: "",
  validating: "Validating",
  approving: "Approving",
  approval_confirming: "Confirming approval",
  simulating: "Simulating",
  writing: "Sending",
  confirming: "Confirming",
  success: "Done",
  failed: "Retry",
};
export function TxButton({
  state = "idle",
  idleLabel,
  children,
  ...props
}: ButtonProps & { state?: TxButtonState; idleLabel: string }) {
  return (
    <Button loading={!["idle", "success", "failed"].includes(state)} {...props}>
      {children || labels[state] || idleLabel}
    </Button>
  );
}
