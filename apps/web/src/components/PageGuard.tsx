import { Component, type ReactNode } from "react";

/**
 * What a visitor sees instead of an empty page when a part of it could not be drawn or loaded, for
 * example because the page was open while a new version went live. React writes the error to the
 * console, and `monitoring.ts` reports it from there.
 */
export class PageGuard extends Component<{ children: ReactNode; reload?: () => void }, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override render() {
    if (!this.state.failed) return this.props.children;
    return (
      <main className="mx-auto max-w-md px-5 py-16 text-center" role="alert" data-testid="page-guard">
        <h1 className="text-2xl font-bold text-white">This page did not load completely</h1>
        <p className="mt-3 text-base leading-relaxed text-slate-300">Wallets, limits and payments are on the ledger, so nothing is lost. Loading the page again usually helps.</p>
        <button
          type="button"
          className="mt-6 rounded-lg bg-white px-6 py-3 text-base font-semibold text-slate-900"
          onClick={() => (this.props.reload ? this.props.reload() : window.location.reload())}
        >
          Load the page again
        </button>
      </main>
    );
  }
}
