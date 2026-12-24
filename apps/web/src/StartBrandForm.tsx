import { useState } from 'react';
import type { FormEvent } from 'react';
import { createBrandKit, waitForBrand } from './api';

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The browser's own time zone, the likely one of the brand. */
const browserTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
const browserLanguage = () =>
  (typeof navigator === 'undefined' ? 'en-US' : navigator.language) || 'en-US';

/**
 * "Start your brand" (issue #45): a blank brand kit in the data folder, made the active brand,
 * with no terminal. The kit is not filled in: the Set up page then lists what is missing, for
 * the person or their assistant to write.
 */
export function StartBrandForm({ firstKit }: { firstKit: boolean }) {
  const [name, setName] = useState('');
  const [language, setLanguage] = useState(browserLanguage);
  const [timeZone, setTimeZone] = useState(browserTimeZone);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const created = await createBrandKit({ name: name.trim(), language, timeZone });
      setMessage(`${created.name} is in ${created.dir}. ${created.note}`);
      if (created.applies === 'restarting') {
        if (await waitForBrand(created.slug)) window.location.reload();
        else
          setMessage(
            `${created.name} was created; the app did not answer on it yet: reload the page in a moment.`,
          );
      }
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      onSubmit={(e) => void submit(e)}
      className="space-y-2 rounded border border-slate-200 bg-white p-3"
      aria-label="Start your brand"
    >
      <p className="font-medium">{firstKit ? 'Start your brand' : 'Start another brand'}</p>
      <p className="text-sm text-slate-700">
        A blank brand kit in the data folder, used from now on. Then fill it in here or ask your
        assistant: &ldquo;set up my brand from my website&rdquo;.
      </p>
      <div className="flex flex-wrap gap-2 text-sm">
        <label className="flex flex-col">
          Name
          <input
            className="rounded border border-slate-300 px-2 py-1"
            value={name}
            onChange={(e) => setName(e.target.value)}
            required
            maxLength={120}
          />
        </label>
        <label className="flex flex-col">
          Language
          <input
            className="w-28 rounded border border-slate-300 px-2 py-1"
            value={language}
            onChange={(e) => setLanguage(e.target.value)}
            required
            placeholder="en-US"
          />
        </label>
        <label className="flex flex-col">
          Time zone
          <input
            className="rounded border border-slate-300 px-2 py-1"
            value={timeZone}
            onChange={(e) => setTimeZone(e.target.value)}
            required
            placeholder="Europe/Madrid"
          />
        </label>
      </div>
      <button
        type="submit"
        disabled={busy || name.trim() === ''}
        className="rounded bg-slate-900 px-3 py-1 text-sm text-white disabled:opacity-50"
      >
        {busy ? 'Starting…' : 'Start'}
      </button>
      {message && <p className="text-sm text-slate-700">{message}</p>}
      {error && (
        <p role="alert" className="text-sm text-red-700">
          {error}
        </p>
      )}
    </form>
  );
}
