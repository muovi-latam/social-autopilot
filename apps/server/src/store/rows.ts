import type { Selectable } from 'kysely';
import type {
  Approval,
  CostEntry,
  Post,
  PostContent,
  PostVersion,
  Signal,
  Topic,
} from '@social-autopilot/core';
import {
  draftCheckSchema,
  draftGenerationSchema,
  postContentSchema,
  qualityCheckSchema,
} from '@social-autopilot/core';
import type {
  ApprovalsTable,
  CostEntriesTable,
  PostVersionsTable,
  PostsTable,
  SignalsTable,
  TopicsTable,
} from '../db/types.js';

/** Row → domain record mappers. Timestamps leave as ISO strings, numerics as numbers. */

export const iso = (value: Date) => value.toISOString();
export const isoOrNull = (value: Date | null) => (value ? value.toISOString() : null);
const record = (value: unknown) => (value ?? {}) as Record<string, unknown>;

export const toSignal = (row: Selectable<SignalsTable>): Signal => ({
  id: row.id,
  brandId: row.brand_id,
  source: row.source,
  externalKey: row.external_key,
  summary: row.summary,
  sourceUrl: row.source_url,
  payload: record(row.payload),
  observedAt: iso(row.observed_at),
  createdAt: iso(row.created_at),
});

export const toTopic = (row: Selectable<TopicsTable>, signalIds: string[]): Topic => ({
  id: row.id,
  brandId: row.brand_id,
  weekStart: row.week_start,
  title: row.title,
  format: row.format,
  audience: row.audience,
  plannedFor: row.planned_for,
  status: row.status,
  signalIds,
  decidedBy: row.decided_by,
  decidedAt: isoOrNull(row.decided_at),
  decisionNote: row.decision_note,
  payload: record(row.payload),
  createdAt: iso(row.created_at),
});

export const toPost = (row: Selectable<PostsTable>): Post => ({
  id: row.id,
  brandId: row.brand_id,
  topicId: row.topic_id,
  platform: row.platform,
  format: row.format,
  status: row.status,
  publishMode: row.publish_mode,
  scheduledAt: isoOrNull(row.scheduled_at),
  publishedAt: isoOrNull(row.published_at),
  externalId: row.external_id,
  createdAt: iso(row.created_at),
});

export const toVersion = (row: Selectable<PostVersionsTable>): PostVersion => ({
  id: row.id,
  postId: row.post_id,
  versionNumber: row.version_number,
  content: postContentSchema.parse(row.content) satisfies PostContent,
  templateId: row.template_id,
  createdBy: row.created_by,
  instruction: row.instruction,
  checks: draftCheckSchema.array().parse(row.checks ?? []),
  quality: qualityCheckSchema.array().parse(row.quality ?? []),
  generation: row.generation ? draftGenerationSchema.parse(row.generation) : null,
  createdAt: iso(row.created_at),
});

export const toApproval = (row: Selectable<ApprovalsTable>): Approval => ({
  id: row.id,
  postId: row.post_id,
  postVersionId: row.post_version_id,
  approver: row.approver,
  decision: row.decision,
  note: row.note,
  createdAt: iso(row.created_at),
});

export const toCostEntry = (row: Selectable<CostEntriesTable>): CostEntry => ({
  id: row.id,
  brandId: row.brand_id,
  step: row.step,
  provider: row.provider,
  model: row.model,
  units: Number(row.units),
  unit: row.unit,
  usd: Number(row.cost),
  postId: row.post_id,
  postVersionId: row.post_version_id,
  topicId: row.topic_id,
  createdAt: iso(row.created_at),
});
