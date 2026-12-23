import type { BudgetStatus } from '@social-autopilot/core';

const usd = (value: number) => `US$${value.toFixed(2)}`;

/** This week's AI budget: spent of the cap, what is left, and any switch that is off. */
export function BudgetBadge({ budget }: { budget: BudgetStatus | null }) {
  if (!budget) return <p className="text-sm text-slate-500">Budget unavailable</p>;
  return (
    <p className="text-sm" aria-label="AI budget this week">
      <span className="font-medium">
        {usd(budget.spentUsd)} of {usd(budget.capUsd)}
      </span>{' '}
      spent this week, {usd(budget.remainingUsd)} left
      {budget.reservedUsd > 0 && <> ({usd(budget.reservedUsd)} held by calls in progress)</>}
      {!budget.enabled && (
        <strong className="ml-2 rounded bg-amber-100 px-2 py-0.5 text-amber-900">AI is off</strong>
      )}
      {budget.enabled && budget.disabledSteps.length > 0 && (
        <span className="ml-2 rounded bg-amber-100 px-2 py-0.5 text-amber-900">
          Off: {budget.disabledSteps.join(', ')}
        </span>
      )}
    </p>
  );
}
