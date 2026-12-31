import { describe, expect, it } from 'vitest';
import {
  ApprovalDecisionInputSchema,
  ApprovalRequestInputSchema,
  INTENTS,
  LIMITS,
  MessageInputSchema,
  PROTOCOL_VERSION,
  WhiteboardCommentInputSchema,
  WhiteboardAddInputSchema,
  WhiteboardUpdateInputSchema
} from '../src/index.js';

describe('protocol', () => {
  it('exposes version and 8 intents', () => {
    expect(PROTOCOL_VERSION).toBe('0.4.0');
    expect(INTENTS).toHaveLength(8);
    expect(new Set(INTENTS).size).toBe(8);
  });

  it('validates message intents and explicit recipients', () => {
    expect(
      MessageInputSchema.safeParse({ intent: 'ask', to: ['bob.trae'], body: 'hello', idempotency_key: 'k1' }).success
    ).toBe(true);
    expect(MessageInputSchema.safeParse({ intent: 'ask', body: 'hello' }).success).toBe(false);
    expect(MessageInputSchema.safeParse({ intent: 'fyi', body: 'hello' }).success).toBe(true);
    expect(MessageInputSchema.safeParse({ intent: 'decision', to: ['alice'], body: 'adopt v1' }).success).toBe(true);
    expect(MessageInputSchema.safeParse({ intent: 'decision', body: 'adopt v1 without to' }).success).toBe(true);
    expect(MessageInputSchema.safeParse({ intent: 'nope', body: 'x' }).success).toBe(false);
    expect(MessageInputSchema.safeParse({ intent: 'fyi', body: 'x'.repeat(LIMITS.messageBytes + 1) }).success).toBe(false);
  });

  it('validates whiteboard add/update and version', () => {
    expect(WhiteboardAddInputSchema.safeParse({ kind: 'question', text: 'tenantId?' }).success).toBe(true);
    expect(WhiteboardAddInputSchema.safeParse({ kind: 'bad', text: 'x' }).success).toBe(false);
    expect(WhiteboardAddInputSchema.safeParse({ kind: 'note', text: 'x'.repeat(LIMITS.whiteboardTextBytes + 1) }).success).toBe(false);
    expect(WhiteboardAddInputSchema.safeParse({ kind: 'todo', text: '补契约', priority: 'high', due_at: '2026-12-31T10:00:00.000Z', labels: ['契约'] }).success).toBe(true);
    expect(WhiteboardAddInputSchema.safeParse({ kind: 'note', text: 'n', priority: 'high' }).success).toBe(false);
    expect(WhiteboardAddInputSchema.safeParse({ kind: 'question', text: 'q', due_at: '2026-12-31T10:00:00.000Z' }).success).toBe(false);
    expect(WhiteboardAddInputSchema.safeParse({ kind: 'todo', text: 't', priority: 'urgent' }).success).toBe(false);
    expect(WhiteboardAddInputSchema.safeParse({ kind: 'todo', text: 't', due_at: 'not-a-date' }).success).toBe(false);
    expect(WhiteboardAddInputSchema.safeParse({ kind: 'todo', text: 't', labels: ['x'.repeat(LIMITS.whiteboardLabelCharsMax + 1)] }).success).toBe(false);
    expect(WhiteboardAddInputSchema.safeParse({ kind: 'todo', text: 't', labels: Array.from({ length: LIMITS.whiteboardLabelsMax + 1 }, (_, i) => `l${i}`) }).success).toBe(false);
    expect(WhiteboardUpdateInputSchema.safeParse({ expected_version: 1, status: 'done' }).success).toBe(true);
    expect(WhiteboardUpdateInputSchema.safeParse({ expected_version: 1, status: 'doing' }).success).toBe(true);
    expect(WhiteboardUpdateInputSchema.safeParse({ expected_version: 1, status: 'blocked', priority: null, due_at: null, labels: ['阻塞'] }).success).toBe(true);
    expect(WhiteboardUpdateInputSchema.safeParse({ expected_version: 1 }).success).toBe(false);
    expect(WhiteboardUpdateInputSchema.safeParse({ expected_version: 0, status: 'done' }).success).toBe(false);
    expect(WhiteboardCommentInputSchema.safeParse({ body: '补充说明' }).success).toBe(true);
    expect(WhiteboardCommentInputSchema.safeParse({ body: '   ' }).success).toBe(false);
    expect(WhiteboardCommentInputSchema.safeParse({ body: 'x'.repeat(LIMITS.whiteboardCommentBytes + 1) }).success).toBe(false);
  });

  it('validates approvals and required rejection reason', () => {
    expect(
      ApprovalRequestInputSchema.safeParse({ action: 'deploy', target_system: 'test', summary: 's', risk: 'low', digest: 'sha256:abc' }).success
    ).toBe(true);
    expect(ApprovalDecisionInputSchema.safeParse({ decision: 'approved' }).success).toBe(true);
    expect(ApprovalDecisionInputSchema.safeParse({ decision: 'rejected' }).success).toBe(false);
    expect(ApprovalDecisionInputSchema.safeParse({ decision: 'rejected', reason: 'too risky' }).success).toBe(true);
  });
});
