import type { ColumnType, Generated } from 'kysely';
import type {
  ApprovalDecision,
  Platform,
  PostFormat,
  PostStatus,
  PublishMode,
  TopicStatus,
} from '@social-autopilot/core';

type Timestamp = ColumnType<Date, Date | string | undefined, Date | string>;
type CreatedAt = ColumnType<Date, Date | string | undefined, never>;
type Json = ColumnType<unknown, string, string>;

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
  summary: string;
  source_url: string | null;
  payload: Json;
  observed_at: Timestamp;
  created_at: CreatedAt;
}

export interface TopicsTable {
  id: Generated<string>;
  brand_id: string;
  week_start: ColumnType<Date, Date | string, Date | string>;
  title: string;
  format: PostFormat;
  audience: string | null;
  planned_for: ColumnType<Date | null, Date | string | null, Date | string | null>;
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
  created_by: string;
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

export interface Database {
  brands: BrandsTable;
  signals: SignalsTable;
  topics: TopicsTable;
  topic_signals: TopicSignalsTable;
  posts: PostsTable;
  post_versions: PostVersionsTable;
  approvals: ApprovalsTable;
  cost_entries: CostEntriesTable;
}
