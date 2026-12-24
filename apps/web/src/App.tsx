import { useCallback, useEffect, useState } from 'react';
import type { BrandInfo, BudgetStatus } from '@social-autopilot/core';
import { fetchBrand, fetchBudget } from './api';
import { ApprovePage } from './ApprovePage';
import { BrandSwitch } from './BrandSwitch';
import { BudgetBadge } from './BudgetBadge';
import { CalendarPage } from './CalendarPage';
import { ConnectionsPage } from './ConnectionsPage';
import { DraftsPage } from './DraftsPage';
import { LibraryPage } from './LibraryPage';
import { SetupPage } from './SetupPage';
import { ToPostPage } from './ToPostPage';
import { TopicsPage } from './TopicsPage';

type Page =
  'setup' | 'topics' | 'drafts' | 'library' | 'calendar' | 'to-post' | 'connections' | 'approve';

const PAGES: readonly Page[] = [
  'setup',
  'topics',
  'drafts',
  'library',
  'calendar',
  'to-post',
  'connections',
  'approve',
];

/** The page of `#/<page>`, with or without a query (`#/connections?oauth=…`). */
const pageFromHash = (): Page =>
  PAGES.find((page) => window.location.hash.split('?')[0] === `#/${page}`) ?? 'topics';

/** Header (brand, budget, navigation) and the current page. */
export function App() {
  const [page, setPage] = useState<Page>(pageFromHash);
  const [brand, setBrand] = useState<BrandInfo | null>(null);
  const [budget, setBudget] = useState<BudgetStatus | null>(null);

  useEffect(() => {
    const onHash = () => setPage(pageFromHash());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  const refreshBudget = useCallback(() => {
    fetchBudget()
      .then(setBudget)
      .catch(() => setBudget(null));
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    fetchBrand(controller.signal)
      .then(setBrand)
      .catch(() => setBrand(null));
    refreshBudget();
    return () => controller.abort();
  }, [refreshBudget]);

  const link = (target: Page, label: string) => (
    <a
      href={`#/${target}`}
      aria-current={page === target ? 'page' : undefined}
      className={
        page === target
          ? 'font-semibold text-slate-900 underline underline-offset-4'
          : 'text-slate-600 hover:text-slate-900'
      }
    >
      {label}
    </a>
  );

  return (
    <>
      <header className="border-b border-slate-200 bg-white">
        <div className="mx-auto flex max-w-4xl flex-wrap items-center justify-between gap-3 p-4">
          <div>
            <p className="text-lg font-semibold">{brand?.name ?? 'social-autopilot'}</p>
            <BudgetBadge budget={budget} />
            <BrandSwitch />
          </div>
          <nav aria-label="Main" className="flex flex-wrap gap-x-4 gap-y-1">
            {link('setup', 'Set up')}
            {link('topics', 'Topics')}
            {link('drafts', 'Drafts')}
            {link('library', 'Library')}
            {link('calendar', 'Calendar')}
            {link('to-post', 'To post')}
            {link('connections', 'Connections')}
          </nav>
        </div>
      </header>
      {page === 'topics' && <TopicsPage brand={brand} onSpend={refreshBudget} />}
      {page === 'drafts' && <DraftsPage onSpend={refreshBudget} />}
      {page === 'library' && <LibraryPage />}
      {page === 'calendar' && <CalendarPage brand={brand} onSpend={refreshBudget} />}
      {page === 'to-post' && <ToPostPage brand={brand} onSpend={refreshBudget} />}
      {page === 'connections' && <ConnectionsPage />}
      {page === 'setup' && <SetupPage />}
      {page === 'approve' && <ApprovePage brand={brand} onSpend={refreshBudget} />}
    </>
  );
}
