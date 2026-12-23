import type { ColumnType, Generated } from 'kysely';
import type {
  ApprovalDecision,
  DraftRunStatus,
  MediaItemSource,
  MediaKind,
  MediaMime,
  PlanRunStatus,
  Platform,
  PostFormat,
  PostStatus,
  PublishMode,
  TopicStatus,
} from '@social-autopilot/core';

type Timestamp = ColumnType<Date, Date | string | undefined, Date | string>;
type CreatedAt = ColumnType<Date, Date | string | undefined, never>;
type Json = ColumnType<unknown, string, string>;
/** A `date` column, read as `YYYY-MM-DD` (see database.ts). */
type DateOnly = ColumnType<string, string, string>;

export interface BrandsTable {
  id: Generated<string>;
  slug: string;
  name: string;
  created_at: CreatedAt;
  updated_at: Timestamp;
}

export interface SignalsTable {
  id: Generated<string>;
  brand_id: string;
  source: string;
  external_key: string | null;
  summary: string;
  source_url: string | null;
  payload: Json;
  observed_at: Timestamp;
  created_at: CreatedAt;
}

export interface TopicsTable {
  id: Generated<string>;
  brand_id: string;
  week_start: DateOnly;
  title: string;
  format: PostFormat;
  audience: string | null;
  planned_for: ColumnType<string | null, string | null | undefined, string | null>;
  status: Generated<TopicStatus>;
  decided_by: string | null;
  decided_at: Timestamp | null;
  decision_note: string | null;
  payload: Json;
  created_at: CreatedAt;
  updated_at: Timestamp;
}

export interface TopicSignalsTable {
  topic_id: string;
  signal_id: string;
}

export interface PostsTable {
  id: Generated<string>;
  brand_id: string;
  topic_id: string | null;
  platform: Platform;
  format: PostFormat;
  status: Generated<PostStatus>;
  publish_mode: Generated<PublishMode>;
  scheduled_at: Timestamp | null;
  published_at: Timestamp | null;
  external_id: string | null;
  created_at: CreatedAt;
  updated_at: Timestamp;
}

export interface PostVersionsTable {
  id: Generated<string>;
  post_id: string;
  version_number: number;
  content: Json;
  template_id: string | null;
  created_by: string;
  instruction: string | null;
  checks: ColumnType<unknown, string | undefined, string>;
  generation: ColumnType<unknown, string | null | undefined, string | null>;
  created_at: CreatedAt;
}

export interface ApprovalsTable {
  id: Generated<string>;
  post_id: string;
  post_version_id: string;
  approver: string;
  decision: ApprovalDecision;
  note: string | null;
  created_at: CreatedAt;
}

export interface CostEntriesTable {
  id: Generated<string>;
  brand_id: string;
  step: string;
  provider: string;
  model: string | null;
  units: ColumnType<string, string | number, string | number>;
  unit: string;
  cost: ColumnType<string, string | number, string | number>;
  currency: Generated<string>;
  post_id: string | null;
  topic_id: string | null;
  created_at: CreatedAt;
}

export interface BudgetReservationsTable {
  id: Generated<string>;
  brand_id: string;
  week_start: DateOnly;
  step: string;
  estimate_usd: ColumnType<string, string | number, string | number>;
  cost_entry_id: string | null;
  settled_at: Timestamp | null;
  released_at: Timestamp | null;
  expires_at: Generated<Date>;
  created_at: CreatedAt;
}

export interface PlanRunsTable {
  id: Generated<string>;
  brand_id: string;
  week_start: DateOnly;
  status: Generated<PlanRunStatus>;
  trigger: 'schedule' | 'api';
  force: Generated<boolean>;
  prompt_version: string;
  model: string | null;
  reason: string | null;
  attempts: ColumnType<unknown, string | undefined, string>;
  topics_created: Generated<number>;
  topics_replaced: Generated<number>;
  rejected_topics: ColumnType<unknown, string | undefined, string>;
  started_at: CreatedAt;
  finished_at: Timestamp | null;
}

export interface SourceRunsTable {
  id: Generated<string>;
  brand_id: string;
  source_id: string;
  plugin: string;
  status: 'succeeded' | 'failed' | 'refused';
  window_start: Timestamp;
  window_end: Timestamp;
  signals_created: Generated<number>;
  signals_existing: Generated<number>;
  warnings: ColumnType<unknown, string | undefined, string>;
  error: string | null;
  started_at: Timestamp;
  finished_at: CreatedAt;
}

export interface TeamNotesTable {
  id: Generated<string>;
  brand_id: string;
  text: string;
  observed_at: Timestamp;
  kind: Generated<'event' | 'aggregate' | 'content'>;
  url: string | null;
  tags: ColumnType<unknown, string | undefined, string>;
  created_by: string;
  signal_id: string | null;
  collected_at: Timestamp | null;
  created_at: CreatedAt;
}

export interface DraftRunsTable {
  id: Generated<string>;
  brand_id: string;
  topic_id: string;
  post_id: string | null;
  kind: 'draft' | 'redraft';
  trigger: 'schedule' | 'api';
  status: Generated<DraftRunStatus>;
  prompt_version: string;
  model: string | null;
  reason: string | null;
  platforms: ColumnType<unknown, string | undefined, string>;
  started_at: CreatedAt;
  finished_at: Timestamp | null;
}

export interface MediaItemsTable {
  id: Generated<string>;
  brand_id: string;
  kind: MediaKind;
  mime: MediaMime;
  size_bytes: ColumnType<string, string | number, string | number>;
  width: number | null;
  height: number | null;
  duration_seconds: ColumnType<string | null, string | number | null, string | number | null>;
  sha256: string;
  storage_key: string;
  thumb_key: string | null;
  tags: ColumnType<string[], string[] | undefined, string[]>;
  description: string | null;
  alt: string | null;
  source: MediaItemSource;
  ai_provider: string | null;
  ai_model: string | null;
  people_visible: Generated<boolean>;
  consent_recorded_by: string | null;
  consent_recorded_at: Timestamp | null;
  consent_scope: string | null;
  uploaded_by: string;
  created_at: CreatedAt;
  updated_at: Timestamp;
  deleted_at: Timestamp | null;
  usable: ColumnType<boolean, never, never>;
  search: ColumnType<string, never, never>;
}

export interface MediaUsagesTable {
  post_version_id: string;
  post_id: string;
  slot_index: number;
  slot: string;
  media_id: string;
  created_at: CreatedAt;
}

export interface Database {
  brands: BrandsTable;
  signals: SignalsTable;
  topics: TopicsTable;
  topic_signals: TopicSignalsTable;
  posts: PostsTable;
  post_versions: PostVersionsTable;
  approvals: ApprovalsTable;
  cost_entries: CostEntriesTable;
  budget_reservations: BudgetReservationsTable;
  plan_runs: PlanRunsTable;
  source_runs: SourceRunsTable;
  team_notes: TeamNotesTable;
  draft_runs: DraftRunsTable;
  media_items: MediaItemsTable;
  media_usages: MediaUsagesTable;
}
