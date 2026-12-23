import { useEffect, useId, useRef, useState } from 'react';
import type { BrandInfo, RedeemApprovalLinkResponse } from '@social-autopilot/core';
import { redeemApprovalLink } from './api';
import { PostPanel } from './PostPanel';

const REVIEWER_KEY = 'social-autopilot.reviewer';
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The token of `#/approve?token=…`, the link the assistant's `request_approval` gives. */
const tokenFromHash = () =>
  new URLSearchParams(window.location.hash.split('?')[1] ?? '').get('token');

/**
 * An approval link (issue #45): uses the link once and opens its post, where a person reads the
 * checks and approves or rejects it themselves. The link approves nothing.
 */
export function ApprovePage({ brand, onSpend }: { brand: BrandInfo | null; onSpend: () => void }) {
  // Read once, on the first render: the effect below takes the token out of the address.
  const [token] = useState(tokenFromHash);
  const [link, setLink] = useState<RedeemApprovalLinkResponse | null>(null);
  const [error, setError] = useState<string | null>(token ? null : 'This link has no token.');
  const [reviewer, setReviewer] = useState(() => localStorage.getItem(REVIEWER_KEY) ?? '');
  const reviewerId = useId();

  // A link works once: redeem it once, even when React runs the effect twice (StrictMode).
  const redeemed = useRef(false);

  useEffect(() => {
    if (!token || redeemed.current) return;
    redeemed.current = true;
    // Take the token out of the address bar: it works once.
    window.history.replaceState(null, '', '#/approve');
    redeemApprovalLink(token).then(setLink, (e: unknown) => setError(errorText(e)));
  }, [token]);

  return (
    <main className="mx-auto max-w-4xl space-y-4 p-4">
      <h1 className="text-xl font-semibold">Approve a post</h1>
      {error && (
        <p role="alert" className="text-red-700">
          {error}{' '}
          <a className="underline" href="#/calendar">
            Open the calendar
          </a>
        </p>
      )}
      {!link && !error && <p>Opening the post…</p>}
      {link && (
        <>
          <p className="text-sm text-slate-700">
            Your assistant asked you to review version {link.versionNumber}. Read the checks and
            approve or reject it below.
          </p>
          <label htmlFor={reviewerId} className="block text-sm">
            Your name{' '}
            <input
              id={reviewerId}
              className="rounded border border-slate-300 px-2 py-1"
              value={reviewer}
              onChange={(e) => {
                setReviewer(e.target.value);
                localStorage.setItem(REVIEWER_KEY, e.target.value);
              }}
            />
          </label>
          <PostPanel
            postId={link.postId}
            timeZone={brand?.timezone ?? 'UTC'}
            reviewer={reviewer}
            onClose={() => {
              window.location.hash = '#/calendar';
            }}
            onChange={async () => onSpend()}
          />
        </>
      )}
    </main>
  );
}
