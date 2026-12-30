"use client";

import { Component, type ReactNode } from "react";

/**
 * Crash isolation for Studio chrome regions (header, mobile top bar,
 * dock, board). Before this, a render crash in any of them propagated
 * to the route error page and took the whole Studio — chat included —
 * down with it. Now the region fails alone with an honest Retry state
 * (Board contract: honest states with Retry, never blank) and the
 * conversation beside it keeps working.
 *
 * The fallback is a plain div, never a <header>: the shell pins
 * exactly one header element on screen.
 */
interface StudioRegionBoundaryProps {
  /** Plain name of the region, shown in the failure state. */
  label: string;
  children: ReactNode;
}

interface StudioRegionBoundaryState {
  error: Error | null;
}

export default class StudioRegionBoundary extends Component<
  StudioRegionBoundaryProps,
  StudioRegionBoundaryState
> {
  state: StudioRegionBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): StudioRegionBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error) {
    console.error(`Studio region "${this.props.label}" crashed:`, error);
  }

  render() {
    if (this.state.error) {
      return (
        <div
          role="alert"
          data-testid="studio-region-error"
          className="flex items-center gap-3 px-4 py-2 text-sm"
          style={{
            backgroundColor: "var(--studio-surface, transparent)",
            color: "var(--text-main, inherit)",
            borderBottom: "1px solid var(--studio-border, transparent)",
          }}
        >
          <span>
            {this.props.label} hit a snag and stopped. Your chat is still
            here.
          </span>
          <button
            type="button"
            className="shrink-0 rounded-md px-3 py-1 font-medium"
            style={{
              border: "1px solid var(--studio-border, currentColor)",
              color: "inherit",
              backgroundColor: "transparent",
            }}
            onClick={() => this.setState({ error: null })}
          >
            Retry
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}
