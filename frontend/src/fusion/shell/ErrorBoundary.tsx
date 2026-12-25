"use client";
import { Component, type ReactNode } from "react";
import { logger } from "../../config/logger";

interface Props {
  /** Names the section in the log. */
  section: string;
  /** What the section shows. When it changes, a failed section is tried again. */
  resetKey?: unknown;
  fallback: (retry: () => void) => ReactNode;
  children: ReactNode;
}

interface State {
  failed: boolean;
}

/**
 * Shows `fallback` in place of children that throw while they render or in an effect. React has no hook for this, so it
 * is the app's one class component. Event handlers and promises are not covered: they catch their own failures.
 */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { failed: false };

  static getDerivedStateFromError(): State {
    return { failed: true };
  }

  componentDidCatch(error: unknown): void {
    logger.error("section.failed", { section: this.props.section, error });
  }

  componentDidUpdate(previous: Props, { failed }: State): void {
    // A failure that arrives together with the new key belongs to the new content, so it stays.
    if (failed && this.state.failed && !Object.is(previous.resetKey, this.props.resetKey)) this.retry();
  }

  retry = (): void => this.setState({ failed: false });

  render(): ReactNode {
    return this.state.failed ? this.props.fallback(this.retry) : this.props.children;
  }
}
