import { useEffect, useState } from 'react';
import type { SetupStatus } from '@social-autopilot/core';
import { fetchSetup } from './api';
import { platformName } from './platformNames';

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * The setup checklist (issue #45): brand, AI (optional), sources, platforms, photos, the first
 * week, each done or missing with where to do it. The assistant's `setup_status` tool reads the
 * same data.
 */
export function SetupPage() {
  const [status, setStatus] = useState<SetupStatus | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    fetchSetup(controller.signal)
      .then(setStatus)
      .catch((e: unknown) => {
        if (!controller.signal.aborted) setError(errorText(e));
      });
    return () => controller.abort();
  }, []);

  return (
    <main className="mx-auto max-w-4xl space-y-4 p-4">
      <h1 className="text-xl font-semibold">Set up</h1>
      {error && (
        <p role="alert" className="text-red-700">
          {error}
        </p>
      )}
      {!status && !error && <p>Loading…</p>}
      {status && (
        <>
          <ol className="space-y-2" aria-label="Setup steps">
            {status.steps.map((step) => (
              <li
                key={step.id}
                className={`rounded border p-3 ${
                  step.done
                    ? 'border-emerald-200 bg-emerald-50'
                    : step.id === status.next
                      ? 'border-amber-300 bg-amber-50'
                      : 'border-slate-200 bg-white'
                }`}
              >
                <p className="font-medium">
                  <span aria-hidden="true">{step.done ? '✓ ' : '○ '}</span>
                  {step.label}{' '}
                  <span className="text-sm font-normal text-slate-600">
                    {step.done ? 'done' : step.optional ? 'optional' : 'missing'}
                    {step.id === status.next ? ' · next' : ''}
                  </span>
                </p>
                <p className="text-sm text-slate-700">{step.detail}</p>
                <a
                  className="text-sm underline"
                  href={step.link}
                  {...(step.link.startsWith('http')
                    ? { target: '_blank', rel: 'noopener noreferrer' }
                    : {})}
                >
                  {step.link.startsWith('#') ? 'Open' : 'How to'}
                </a>
              </li>
            ))}
          </ol>
          <section className="text-sm text-slate-700">
            <h2 className="font-medium text-slate-900">Details</h2>
            <p>
              Brand kit: {status.brand.kitDir}
              {status.brand.isExample ? ' (the fictional example)' : ''}
            </p>
            <p>
              AI keys:{' '}
              {status.ai.keys.length === 0
                ? 'none named'
                : status.ai.keys.map((k) => `${k.name} ${k.set ? 'set' : 'not set'}`).join(', ')}
            </p>
            <p>
              Platforms:{' '}
              {status.platforms.connections
                .map((c) => `${platformName(c.platform)} ${c.mode === 'api' ? 'API' : 'by hand'}`)
                .join(', ')}
            </p>
            <p>
              Photos: {status.photos.usable} usable of {status.photos.total}
            </p>
          </section>
        </>
      )}
    </main>
  );
}
