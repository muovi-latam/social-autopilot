import { useEffect, useState } from 'react';
import type { PostSummary } from '@social-autopilot/core';
import { fetchPosts } from './api';

type State =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; posts: PostSummary[] };

const formatDate = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : 'Not scheduled');

/** Placeholder calendar: lists posts from the API. Approval and editing come later. */
export function CalendarPage() {
  const [state, setState] = useState<State>({ kind: 'loading' });

  useEffect(() => {
    const controller = new AbortController();
    fetchPosts(controller.signal)
      .then((posts) => setState({ kind: 'ready', posts }))
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setState({
          kind: 'error',
          message: error instanceof Error ? error.message : String(error),
        });
      });
    return () => controller.abort();
  }, []);

  return (
    <main className="mx-auto max-w-3xl p-6">
      <h1 className="mb-6 text-2xl font-semibold">Calendar</h1>
      {state.kind === 'loading' && <p className="text-slate-500">Loading posts…</p>}
      {state.kind === 'error' && (
        <p role="alert" className="text-red-700">
          Could not load posts: {state.message}
        </p>
      )}
      {state.kind === 'ready' && state.posts.length === 0 && (
        <p className="text-slate-500">No posts yet.</p>
      )}
      {state.kind === 'ready' && state.posts.length > 0 && (
        <ul className="divide-y divide-slate-200 rounded-lg border border-slate-200 bg-white">
          {state.posts.map((post) => (
            <li key={post.id} className="flex items-center justify-between gap-4 p-4">
              <div>
                <p className="font-medium capitalize">
                  {post.platform} · {post.format}
                </p>
                <p className="text-sm text-slate-500">{formatDate(post.scheduledAt)}</p>
              </div>
              <span className="rounded-full bg-slate-100 px-3 py-1 text-sm">{post.status}</span>
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}
