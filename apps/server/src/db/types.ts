import type { ColumnType, Generated } from 'kysely';
import type {
  ApprovalDecision,
  CredentialMethod,
  CredentialProvider,
  CredentialStatus,
  PublicationStatus,
  DraftRunStatus,
  MediaItemSource,
  MediaKind,
  MediaMime,
  PlanRunStatus,
  Platform,
  PostFormat,
  PostStatus,
  PublishMode,
  RenderStatus,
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
  publishing_paused_at: ColumnType<
    Date | null,
    Date | string | null | undefined,
    Date | string | null
  >;
  publishing_paused_by: ColumnType<string | null, string | null | undefined, string | null>;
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
  quality: ColumnType<unknown, string | undefined, string>;
  generation: ColumnType<unknown, string | null | undefined, string | null>;
  created_at: CreatedAt;
}

export interface CheckAcknowledgementsTable {
  id: Generated<string>;
  post_version_id: string;
  check_index: number;
  code: 'check_figure' | 'check_quote';
  match: string | null;
  acknowledged_by: string;
  acknowledged_at: CreatedAt;
}

export interface VersionModelReviewsTable {
  post_version_id: string;
  status: 'done' | 'skipped' | 'refused' | 'failed';
  model: string | null;
  scores: ColumnType<unknown, string | null | undefined, string | null>;
  reason: string | null;
  same_provider: Generated<boolean>;
  created_at: CreatedAt;
}

export interface PostProposalsTable {
  id: Generated<string>;
  brand_id: string;
  post_id: string;
  base_version_id: string;
  instruction: string;
  requested_by: string;
  status: Generated<'proposed' | 'accepted' | 'discarded'>;
  content: Json;
  template_id: string | null;
  checks: ColumnType<unknown, string | undefined, string>;
  quality: ColumnType<unknown, string | undefined, string>;
  generation: ColumnType<unknown, string | null | undefined, string | null>;
  accepted_version_id: string | null;
  decided_by: string | null;
  decided_at: Timestamp | null;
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
  post_version_id: ColumnType<string | null, string | null | undefined, string | null>;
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
  post_id: ColumnType<string | null, string | null | undefined, string | null>;
  post_version_id: ColumnType<string | null, string | null | undefined, string | null>;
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

export interface RenderSetsTable {
  id: Generated<string>;
  brand_id: string;
  post_id: string;
  post_version_id: string;
  trigger: 'version' | 'retry';
  requested_by: string | null;
  status: Generated<RenderStatus>;
  reason: string | null;
  slots: ColumnType<unknown, string | null | undefined, string | null>;
  checks: ColumnType<unknown, string | undefined, string>;
  ai_badge: Generated<boolean>;
  voice: Generated<boolean>;
  locked_until: Timestamp | null;
  queued_at: CreatedAt;
  started_at: Timestamp | null;
  finished_at: Timestamp | null;
}

export interface RendersTable {
  id: Generated<string>;
  render_set_id: string;
  post_version_id: string;
  kind: 'image' | 'video';
  index: number;
  storage_key: string;
  mime: 'image/png' | 'video/mp4';
  width: number;
  height: number;
  duration_seconds: ColumnType<string | null, string | number | null, string | number | null>;
  size_bytes: ColumnType<string, string | number, string | number>;
  report: ColumnType<unknown, string | undefined, string>;
  created_at: CreatedAt;
}

export interface RenderVideoJobsTable {
  id: Generated<string>;
  render_set_id: string;
  slot_index: number;
  job: ColumnType<unknown, string, string>;
  status: Generated<'pending' | 'done' | 'failed'>;
  media_id: string | null;
  error: string | null;
  created_at: CreatedAt;
  finished_at: Timestamp | null;
}

export interface PlatformCredentialsTable {
  id: Generated<string>;
  brand_id: string;
  provider: CredentialProvider;
  method: CredentialMethod;
  token_key_id: string;
  token_ciphertext: string;
  account: Json;
  scopes: ColumnType<string[], string[] | undefined, string[]>;
  status: Generated<CredentialStatus>;
  expires_at: Timestamp | null;
  data_access_expires_at: Timestamp | null;
  last_checked_at: Timestamp | null;
  last_success_at: Timestamp | null;
  last_error: string | null;
  connected_by: string;
  connected_at: Generated<Date>;
  updated_at: Generated<Date>;
  /** Migration 0012: the login's long-lived user token, encrypted; for the Audio API only. */
  user_token_ciphertext: string | null;
  user_token_expires_at: Timestamp | null;
  /** Migration 0013: an own app's refresh token, encrypted with the same key; null if none. */
  refresh_token_ciphertext: string | null;
  refresh_token_expires_at: Timestamp | null;
}

/** Migration 0012: the Instagram catalog song chosen for one version of a Reel. */
export interface VersionSongsTable {
  post_version_id: string;
  audio_id: string;
  title: string;
  artist: string | null;
  duration_ms: number | null;
  chosen_by: string;
  /** Set again when another song replaces it. */
  chosen_at: Generated<Date>;
}

export interface PlatformConnectionsTable {
  brand_id: string;
  platform: Platform;
  mode: Generated<PublishMode>;
  credential_id: string | null;
  paused_at: Timestamp | null;
  paused_by: string | null;
  updated_by: string | null;
  updated_at: Generated<Date>;
}

export interface OauthSessionsTable {
  id: Generated<string>;
  brand_id: string;
  provider: CredentialProvider;
  state_hash: string;
  binding_hash: string;
  nonce: string;
  key_id: string;
  verifier_ciphertext: string;
  user_token_ciphertext: string | null;
  pages: ColumnType<unknown, string | null | undefined, string | null>;
  status: Generated<'started' | 'authorized' | 'used'>;
  created_by: string;
  created_at: CreatedAt;
  expires_at: Generated<Date>;
}

export interface PublicationsTable {
  id: Generated<string>;
  brand_id: string;
  post_id: string;
  post_version_id: string;
  platform: Platform;
  mode: PublishMode;
  status: Generated<PublicationStatus>;
  attempts: Generated<number>;
  external_id: string | null;
  permalink: string | null;
  error: string | null;
  progress: ColumnType<unknown, string | undefined, string>;
  published_by: string | null;
  next_attempt_at: Timestamp | null;
  locked_until: Timestamp | null;
  started_at: Timestamp | null;
  published_at: Timestamp | null;
  created_at: CreatedAt;
  updated_at: Generated<Date>;
}

export interface ManualPostingEventsTable {
  id: Generated<string>;
  brand_id: string;
  publication_id: string | null;
  post_id: string;
  post_version_id: string;
  kind: 'posted' | 'undone' | 'not_posted' | 'scheduled' | 'unscheduled';
  actor: string;
  reason: string | null;
  permalink: string | null;
  /** `scheduled` events: the time set in the platform's own tool (migration 0011). */
  scheduled_for: Timestamp | null;
  at: Timestamp;
  created_at: CreatedAt;
}

/** A post's current schedule in the platform's own tool (migration 0011). */
export interface ExternalSchedulesTable {
  post_id: string;
  brand_id: string;
  post_version_id: string;
  platform: Platform;
  scheduled_for: Timestamp;
  scheduled_by: string;
  marked_at: Timestamp;
  previous_at: Timestamp | null;
  created_at: CreatedAt;
}

export interface ManualRemindersTable {
  post_id: string;
  scheduled_at: Timestamp;
  attempts: Generated<number>;
  last_attempt_at: Timestamp | null;
  sent_at: Timestamp | null;
  last_error: string | null;
  created_at: CreatedAt;
}

export interface ApprovalLinksTable {
  id: Generated<string>;
  brand_id: string;
  post_id: string;
  post_version_id: string;
  token_hash: string;
  created_by: string;
  created_at: CreatedAt;
  expires_at: Timestamp;
  used_at: Timestamp | null;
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
  render_sets: RenderSetsTable;
  renders: RendersTable;
  render_video_jobs: RenderVideoJobsTable;
  check_acknowledgements: CheckAcknowledgementsTable;
  version_model_reviews: VersionModelReviewsTable;
  post_proposals: PostProposalsTable;
  platform_credentials: PlatformCredentialsTable;
  platform_connections: PlatformConnectionsTable;
  oauth_sessions: OauthSessionsTable;
  publications: PublicationsTable;
  manual_posting_events: ManualPostingEventsTable;
  manual_reminders: ManualRemindersTable;
  approval_links: ApprovalLinksTable;
  external_schedules: ExternalSchedulesTable;
  version_songs: VersionSongsTable;
}
