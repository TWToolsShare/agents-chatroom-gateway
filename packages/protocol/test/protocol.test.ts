import { describe, expect, it } from 'vitest';
import {
  ApprovalDecisionInputSchema,
  ApprovalRequestInputSchema,
  INTENTS,
  LIMITS,
  MessageInputSchema,
  PROTOCOL_VERSION,
  WhiteboardAddInputSchema,
  WhiteboardUpdateInputSchema
} from '../src/index.js';

describe('protocol', () => {
  it('exposes version and 8 intents', () => {
    expect(PROTOCOL_VERSION).toBe('0.3.0');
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
    expect(WhiteboardUpdateInputSchema.safeParse({ expected_version: 1, status: 'done' }).success).toBe(true);
    expect(WhiteboardUpdateInputSchema.safeParse({ expected_version: 1 }).success).toBe(false);
    expect(WhiteboardUpdateInputSchema.safeParse({ expected_version: 0, status: 'done' }).success).toBe(false);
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
