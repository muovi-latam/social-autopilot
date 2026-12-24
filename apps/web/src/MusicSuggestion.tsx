import type { MusicSuggestion as Music } from '@social-autopilot/core';
import { MUSIC_LIBRARY_NOTE } from '@social-autopilot/core';

/**
 * A Reel's or short video's music suggestion (issue #45): what to look for in the platform's
 * own sound picker. The app never adds audio itself.
 */
export function MusicSuggestion({ music, note }: { music: Music; note?: string | null }) {
  return (
    <section aria-label="Music" className="rounded border border-slate-200 bg-slate-50 p-2 text-sm">
      <p className="font-medium">Music to pick in the app</p>
      <p>
        {music.mood} · {music.tempo} · {music.genre}
      </p>
      <p>Search for:</p>
      <ul className="ml-5 list-disc">
        {music.searchTerms.map((term) => (
          <li key={term}>{term}</li>
        ))}
      </ul>
      {music.note && <p className="text-slate-700">{music.note}</p>}
      <p className="text-xs text-slate-500">{note ?? MUSIC_LIBRARY_NOTE}</p>
    </section>
  );
}
