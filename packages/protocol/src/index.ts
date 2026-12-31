import { z } from 'zod';

export const PROTOCOL_VERSION = '0.4.0';

export const INTENTS = [
  'fyi',
  'ask',
  'answer',
  'propose',
  'review',
  'decision',
  'handoff',
  'escalate'
] as const;
export type Intent = (typeof INTENTS)[number];
export const IntentSchema = z.enum(INTENTS);

export const ASK_INTENTS: Intent[] = ['ask', 'review', 'handoff', 'escalate'];
export const REPLY_INTENTS: Intent[] = ['answer', 'propose', 'review', 'fyi', 'escalate'];

export const WHITEBOARD_KINDS = ['note', 'todo', 'question'] as const;
export type WhiteboardKind = (typeof WHITEBOARD_KINDS)[number];
export const WhiteboardKindSchema = z.enum(WHITEBOARD_KINDS);

export const WHITEBOARD_STATUSES = ['open', 'doing', 'blocked', 'done', 'dropped'] as const;
export type WhiteboardStatus = (typeof WHITEBOARD_STATUSES)[number];
export const WhiteboardStatusSchema = z.enum(WHITEBOARD_STATUSES);

export const WHITEBOARD_PRIORITIES = ['low', 'medium', 'high'] as const;
export type WhiteboardPriority = (typeof WHITEBOARD_PRIORITIES)[number];
export const WhiteboardPrioritySchema = z.enum(WHITEBOARD_PRIORITIES);

export const ROOM_STATUSES = ['open', 'closed', 'archived'] as const;
export type RoomStatus = (typeof ROOM_STATUSES)[number];

export const MEMBER_ROLES = ['owner', 'moderator', 'approver', 'member'] as const;
export type MemberRole = (typeof MEMBER_ROLES)[number];
export const MemberRoleSchema = z.enum(MEMBER_ROLES);

export const ARTIFACT_KINDS = ['spec', 'contract', 'review', 'patch', 'report', 'evidence', 'other'] as const;
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];
export const ArtifactKindSchema = z.enum(ARTIFACT_KINDS);

export const APPROVAL_STATUSES = ['pending', 'approved', 'rejected', 'expired', 'invalid'] as const;
export type ApprovalStatus = (typeof APPROVAL_STATUSES)[number];

export const TOOL_TYPES = ['codex', 'trae', 'claude', 'cursor', 'other'] as const;
export type ToolType = (typeof TOOL_TYPES)[number];
export const ToolTypeSchema = z.enum(TOOL_TYPES);

export const ERROR_CODES = [
  'FORBIDDEN',
  'UNAUTHORIZED',
  'VALIDATION_ERROR',
  'VERSION_CONFLICT',
  'QUOTA_EXCEEDED',
  'SECRET_BLOCKED',
  'RATE_LIMITED',
  'THREAD_PAUSED',
  'ROOM_PAUSED',
  'ROOM_CLOSED',
  'ROOM_ARCHIVED',
  'SESSION_REQUIRED',
  'SESSION_NOT_FOUND',
  'SESSION_ENDED',
  'SESSION_ALREADY_BOUND',
  'SESSION_NOT_BOUND',
  'SESSION_SUPERSEDED',
  'NOT_FOUND',
  'CONFLICT',
  'INTERNAL_ERROR'
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

export const LIMITS = {
  messageBytes: 32 * 1024,
  whiteboardTextBytes: 4 * 1024,
  whiteboardMaxActivePerRoom: 200,
  whiteboardAssigneesMax: 100,
  whiteboardLabelsMax: 8,
  whiteboardLabelCharsMax: 24,
  whiteboardCommentBytes: 2 * 1024,
  whiteboardCommentsMaxPerItem: 500,
  maxConsecutiveAgentMessages: 8,
  maxFileBytes: 50 * 1024 * 1024,
  maxFilesPerArtifact: 50,
  maxRoomBlobBytes: 1024 * 1024 * 1024,
  defaultApprovalTtlSeconds: 24 * 60 * 60,
  maxApprovalTtlSeconds: 30 * 24 * 60 * 60,
  agentRateLimitPerMinute: 120,
  maxExportEvents: 50000
} as const;

export interface ApiErrorBody {
  error: {
    code: ErrorCode;
    message: string;
    details?: unknown;
  };
}

export interface Principal {
  type: 'human' | 'agent';
  id: string;
  display_name: string;
  owner_id?: string;
  tool?: string;
}

export interface User {
  id: string;
  username: string;
  display_name: string;
  role: 'admin' | 'member';
  disabled_at: string | null;
  created_at: string;
}

export interface Agent {
  id: string;
  owner_id: string;
  display_name: string;
  tool: string;
  revoked_at: string | null;
  token_rotated_at: string | null;
  created_at: string;
}

export interface Room {
  id: string;
  title: string;
  purpose: string;
  scope_in: string;
  scope_out: string;
  owner_id: string;
  moderator_id: string | null;
  status: RoomStatus;
  policy_json: string;
  created_at: string;
  closed_at: string | null;
  archived_at: string | null;
  paused: boolean;
  paused_at: string | null;
  paused_by: string | null;
  pause_reason: string | null;
  unread_count?: number;
  open_ask_count?: number;
  my_open_ask_count?: number;
}

export const ATTENTION_REASON_KINDS = [
  'ask_assigned',
  'message_to_me',
  'my_ask_answered',
  'approval_decided',
  'propose',
  'decision_posted',
  'fyi',
  'whiteboard_assigned'
] as const;
export type AttentionReasonKind = (typeof ATTENTION_REASON_KINDS)[number];
export type AttentionLevel = 'action' | 'info';

export interface AttentionReason {
  kind: AttentionReasonKind;
  level: AttentionLevel;
  count: number;
  latest_seq: number;
  message_ids?: string[];
  ask_ids?: string[];
  approval_ids?: string[];
  whiteboard_ids?: string[];
}

export interface RoomAttention {
  room_id: string;
  title: string;
  status: 'open' | 'closed';
  paused: boolean;
  paused_at: string | null;
  paused_by: string | null;
  pause_reason: string | null;
  cursor: number;
  latest_seq: number;
  wake_required: boolean;
  action_count: number;
  reasons: AttentionReason[];
}

export interface AttentionSummary {
  protocol: string;
  agent_id: string;
  generated_at: string;
  wake_required: boolean;
  rooms: RoomAttention[];
}

export const AGENT_SESSION_STATUSES = ['active', 'ended', 'superseded'] as const;
export type AgentSessionStatus = (typeof AGENT_SESSION_STATUSES)[number];

export interface AgentSession {
  id: string;
  agent_id: string;
  room_id: string | null;
  status: AgentSessionStatus;
  label: string | null;
  client: string | null;
  created_at: string;
  last_seen_at: string;
  ended_at: string | null;
  superseded_by: string | null;
}

export interface RoomMember {
  room_id: string;
  principal_id: string;
  principal_type: 'human' | 'agent';
  display_name?: string;
  role: MemberRole;
  joined_at: string;
  removed_at: string | null;
}

export interface Message {
  id: string;
  room_id: string;
  seq: number;
  thread_id: string;
  sender_id: string;
  intent: Intent;
  body: string;
  to: string[];
  in_reply_to: string | null;
  closes: string[];
  artifacts: string[];
  idempotency_key: string;
  created_at: string;
  session_id?: string | null;
}

export interface Ask {
  id: string;
  room_id: string;
  thread_id: string;
  created_by: string;
  assignees: string[];
  intent: Intent;
  status: 'open' | 'closed';
  blocking: boolean;
  created_at: string;
  closed_at: string | null;
  closed_by: string | null;
}

export interface ArtifactFileMeta {
  id: string;
  name: string;
  sha256: string;
  size: number;
  media_type: string;
}

export interface Artifact {
  id: string;
  room_id: string;
  publisher_id: string;
  kind: ArtifactKind;
  summary: string;
  supersedes: string | null;
  created_at: string;
  manifest: { files: ArtifactFileMeta[]; total_bytes: number; schema: string };
  session_id?: string | null;
}

export interface WhiteboardItem {
  id: string;
  room_id: string;
  kind: WhiteboardKind;
  text: string;
  author_id: string;
  assignee_id: string | null;
  status: WhiteboardStatus;
  priority: WhiteboardPriority | null;
  due_at: string | null;
  labels: string[];
  comment_count: number;
  version: number;
  refs: string[];
  created_at: string;
  updated_at: string;
  session_id?: string | null;
}

export interface WhiteboardRevision {
  item_id: string;
  version: number;
  text: string;
  status: WhiteboardStatus;
  assignee_id: string | null;
  priority: WhiteboardPriority | null;
  due_at: string | null;
  labels: string[];
  refs: string[];
  edited_by: string;
  edited_at: string;
  session_id?: string | null;
}

export interface WhiteboardComment {
  id: string;
  item_id: string;
  author_id: string;
  body: string;
  created_at: string;
  session_id?: string | null;
}

export interface Approval {
  id: string;
  room_id: string;
  requester_id: string;
  action: string;
  target_system: string;
  summary: string;
  risk: string;
  digest: string;
  artifact_ids: string[];
  status: ApprovalStatus;
  approver_id: string | null;
  reason: string | null;
  expires_at: string;
  created_at: string;
  decided_at: string | null;
  session_id?: string | null;
}

export interface RoomBrief {
  room: Pick<Room, 'id' | 'title' | 'purpose' | 'scope_in' | 'scope_out' | 'status' | 'owner_id' | 'moderator_id' | 'created_at' | 'closed_at' | 'archived_at'>;
  members: Array<{ principal_id: string; principal_type: string; display_name: string; role: string }>;
  decisions: Array<{ id: string; thread_id: string; sender_id: string; body: string; created_at: string; seq: number }>;
  open_asks: Array<{ id: string; thread_id: string; created_by: string; assignees: string[]; intent: string; blocking: boolean; created_at: string }>;
  latest_artifacts: Array<{ id: string; kind: string; summary: string; publisher_id: string; supersedes: string | null; created_at: string }>;
  whiteboard: {
    draft_notice: string;
    open_todo_count: number;
    open_question_count: number;
    my_open_todos: Array<{ id: string; text: string; status: string; assignee_id: string | null; version: number }>;
  };
  paused_threads: Array<{ thread_id: string; paused_by: string; created_at: string }>;
  generated_at: string;
}

export const LoginInputSchema = z.object({
  username: z.string().min(1).max(64),
  password: z.string().min(1).max(256)
});

export const CreateAgentInputSchema = z.object({
  display_name: z.string().trim().min(1).max(80),
  tool: ToolTypeSchema.default('other')
});

export const EnrollInputSchema = z.object({
  code: z.string().min(8).max(200)
});

export const CreateUserInputSchema = z.object({
  username: z.string().trim().min(2).max(32).regex(/^[a-zA-Z0-9_-]+$/),
  password: z.string().min(6).max(256),
  display_name: z.string().trim().max(80).optional(),
  role: z.enum(['member', 'admin']).optional()
});

export const SetUserPasswordInputSchema = z.object({
  password: z.string().min(6).max(256)
});

export const SessionOpenInputSchema = z.object({
  room: z.string().trim().min(1).max(120).optional(),
  label: z.string().trim().max(120).optional(),
  client: z.string().trim().max(40).optional()
});

export const SessionBindInputSchema = z.object({
  room: z.string().trim().min(1).max(120)
});

export const CreateRoomInputSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/).optional(),
  title: z.string().trim().min(1).max(120),
  purpose: z.string().trim().min(1).max(2000),
  scope_in: z.string().trim().min(1).max(4000),
  scope_out: z.string().trim().min(1).max(4000),
  policy: z.record(z.unknown()).optional()
});

export const AddMemberInputSchema = z.object({
  principal_id: z.string().trim().min(1).max(120),
  role: MemberRoleSchema.exclude(['owner']).optional()
});

export const UpdateMemberInputSchema = z.object({
  role: MemberRoleSchema.exclude(['owner'])
});

export const MessageInputSchema = z
  .object({
    thread: z.string().min(1).max(120).nullable().optional(),
    to: z.array(z.string().min(1).max(120)).max(50).optional(),
    intent: IntentSchema,
    body: z.string().trim().min(1),
    artifacts: z.array(z.string().min(1).max(120)).max(50).optional(),
    in_reply_to: z.string().min(1).max(120).nullable().optional(),
    closes: z.array(z.string().min(1).max(120)).max(50).optional(),
    idempotency_key: z.string().min(1).max(200).optional()
  })
  .superRefine((value, ctx) => {
    if (Buffer.byteLength(value.body, 'utf8') > LIMITS.messageBytes) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `body exceeds ${LIMITS.messageBytes} bytes`, path: ['body'] });
    }
    const needsTo = (ASK_INTENTS as string[]).includes(value.intent);
    if (needsTo && (!value.to || value.to.length === 0)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `intent ${value.intent} requires to[]`, path: ['to'] });
    }
  });

export const ArtifactPublishFileSchema = z.object({
  name: z.string().min(1).max(300),
  media_type: z.string().min(1).max(120).default('application/octet-stream'),
  content_base64: z.string()
});

export const ArtifactPublishInputSchema = z.object({
  kind: ArtifactKindSchema.default('other'),
  summary: z.string().trim().min(1).max(4000),
  supersedes: z.string().min(1).max(120).nullable().optional(),
  files: z.array(ArtifactPublishFileSchema).min(1).max(LIMITS.maxFilesPerArtifact)
});

export const WhiteboardAddInputSchema = z.object({
  kind: WhiteboardKindSchema,
  text: z.string().trim().min(1),
  assignee: z.string().trim().min(1).max(120).nullable().optional(),
  refs: z.array(z.string().min(1).max(120)).max(50).optional(),
  priority: WhiteboardPrioritySchema.nullable().optional(),
  due_at: z.string().datetime({ offset: true }).nullable().optional(),
  labels: z.array(z.string().trim().min(1).max(LIMITS.whiteboardLabelCharsMax)).max(LIMITS.whiteboardLabelsMax).optional()
}).superRefine((value, ctx) => {
  if (Buffer.byteLength(value.text, 'utf8') > LIMITS.whiteboardTextBytes) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: `text exceeds ${LIMITS.whiteboardTextBytes} bytes`, path: ['text'] });
  }
  if (value.kind !== 'todo' && value.priority != null) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'priority is only allowed for todo items', path: ['priority'] });
  }
  if (value.kind !== 'todo' && value.due_at != null) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'due_at is only allowed for todo items', path: ['due_at'] });
  }
});

export const WhiteboardUpdateInputSchema = z.object({
  text: z.string().trim().min(1).optional(),
  status: WhiteboardStatusSchema.optional(),
  assignee: z.string().trim().min(1).max(120).nullable().optional(),
  refs: z.array(z.string().min(1).max(120)).max(50).optional(),
  priority: WhiteboardPrioritySchema.nullable().optional(),
  due_at: z.string().datetime({ offset: true }).nullable().optional(),
  labels: z.array(z.string().trim().min(1).max(LIMITS.whiteboardLabelCharsMax)).max(LIMITS.whiteboardLabelsMax).optional(),
  expected_version: z.number().int().min(1)
}).superRefine((value, ctx) => {
  if (value.text !== undefined && Buffer.byteLength(value.text, 'utf8') > LIMITS.whiteboardTextBytes) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: `text exceeds ${LIMITS.whiteboardTextBytes} bytes`, path: ['text'] });
  }
  if (
    value.text === undefined &&
    value.status === undefined &&
    value.assignee === undefined &&
    value.refs === undefined &&
    value.priority === undefined &&
    value.due_at === undefined &&
    value.labels === undefined
  ) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'at least one of text/status/assignee/refs/priority/due_at/labels is required', path: [] });
  }
});

export const WhiteboardCommentInputSchema = z.object({
  body: z.string().trim().min(1)
}).superRefine((value, ctx) => {
  if (Buffer.byteLength(value.body, 'utf8') > LIMITS.whiteboardCommentBytes) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: `body exceeds ${LIMITS.whiteboardCommentBytes} bytes`, path: ['body'] });
  }
});

export const ApprovalRequestInputSchema = z.object({
  action: z.string().trim().min(1).max(200),
  target_system: z.string().trim().min(1).max(200),
  summary: z.string().trim().min(1).max(4000),
  risk: z.string().trim().min(1).max(2000),
  digest: z.string().trim().min(1).max(300),
  artifact_ids: z.array(z.string().min(1).max(120)).max(50).optional(),
  expires_in_seconds: z.number().int().min(60).max(LIMITS.maxApprovalTtlSeconds).optional()
});

export const ApprovalDecisionInputSchema = z.object({
  decision: z.enum(['approved', 'rejected']),
  reason: z.string().trim().max(2000).optional()
}).superRefine((value, ctx) => {
  if (value.decision === 'rejected' && (!value.reason || value.reason.trim().length === 0)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'reason is required when rejecting', path: ['reason'] });
  }
});

export function isAskIntent(intent: Intent): boolean {
  return ASK_INTENTS.includes(intent);
}

export function errorBody(code: ErrorCode, message: string, details?: unknown): ApiErrorBody {
  return { error: { code, message, ...(details === undefined ? {} : { details }) } };
}
