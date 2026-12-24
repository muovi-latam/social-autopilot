import { useEffect, useState } from 'react';
import type { BrandKitsResponse } from '@social-autopilot/core';
import { activateBrand, fetchBrandKits, waitForBrand } from './api';

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * The header's brand switch (issue #45), shown when the data folder holds more than one brand
 * kit. Switching makes the local app start its worker and API again on the other brand, which
 * takes a few seconds; the page reloads once it answers with it.
 */
export function BrandSwitch() {
  const [kits, setKits] = useState<BrandKitsResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    fetchBrandKits(controller.signal)
      .then(setKits)
      .catch(() => setKits(null));
    return () => controller.abort();
  }, []);

  if (!kits || !kits.canSwitch || kits.brands.length < 2) return null;
  const active = kits.brands.find((b) => b.active)?.slug ?? '';

  const choose = async (slug: string) => {
    if (!slug || slug === active) return;
    setBusy(true);
    setError(null);
    try {
      const changed = await activateBrand(slug);
      if (changed.applies === 'restarting' && (await waitForBrand(changed.slug))) {
        window.location.reload();
        return;
      }
      setError(changed.note);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="text-sm">
      <label className="flex items-center gap-2">
        <span className="text-slate-600">Brand</span>
        <select
          className="rounded border border-slate-300 px-1 py-0.5"
          value={active}
          disabled={busy}
          onChange={(e) => void choose(e.target.value)}
          title={kits.note ?? undefined}
        >
          {!active && <option value="">(other kit)</option>}
          {kits.brands.map((b) => (
            <option key={b.slug} value={b.slug}>
              {b.name}
            </option>
          ))}
        </select>
        {busy && <span className="text-slate-600">switching…</span>}
      </label>
      {error && (
        <p role="alert" className="text-red-700">
          {error}
        </p>
      )}
    </div>
  );
}
