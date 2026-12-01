import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { databaseEnabled } from './persistence.js';
import { prisma } from './db.js';

export const EVENT_TOPICS = ['stock.changed','item.changed','lot.changed','count.changed','assignment.changed','campaign.changed','transfer.changed','pick.changed','receipt.changed','putaway.changed','import.committed','exception.changed','approval.changed','permission.changed','config.changed','connector.changed'] as const;
export type EventTopic = (typeof EVENT_TOPICS)[number];
export type DomainEvent = { id: number; topic: EventTopic; companyId: string; locationIds?: string[]; actorId?: string; requestId?: string; at: string };
export type EventSubscriber = { id: string; companyId: string; userId: string; locationIds: string[] | null; send: (event: DomainEvent) => void };

const BUFFER_MAX = 1000;
export const SERVER_EPOCH = randomUUID();
let sequence = 0;
const buffer: DomainEvent[] = [];
const subscribers = new Map<string, EventSubscriber>();

export function canReceive(subscriber: Pick<EventSubscriber, 'companyId' | 'locationIds'>, event: DomainEvent): boolean {
  if (subscriber.companyId !== event.companyId) return false;
  if (!event.locationIds?.length || subscriber.locationIds === null) return true;
  return event.locationIds.some((locationId) => subscriber.locationIds!.includes(locationId));
}

async function persistEvent(event: DomainEvent): Promise<void> {
  if (!databaseEnabled) return;
  await prisma.domainEventOutbox.create({
    data: {
      topic: event.topic,
      companyId: event.companyId,
      locationIds: event.locationIds?.length ? event.locationIds : undefined,
      actorId: event.actorId ?? null,
      requestId: event.requestId ?? null,
      occurredAt: new Date(event.at),
    },
  });
}

// ADR-006 / Week 7: `publishEvent` above persists the outbox row *after*
// business state has already committed - a crash in that gap loses the
// event silently. Callers that need the outbox row to be atomic with their
// own business write (the reservation primitive, the six transition maps)
// use this instead, passing the same `tx` they used for the business
// mutation, so the outbox row and the mutation commit or roll back together.
// Minimal client typing kept local: `domainEventOutbox.create` is all this
// needs, and importing Prisma.TransactionClient would tie this file to a
// generated type that varies by Prisma version.
type OutboxTxClient = { domainEventOutbox: { create: (args: { data: Record<string, unknown> }) => Promise<unknown> } };

export async function recordOutboxEventInTransaction(
  tx: OutboxTxClient,
  input: Omit<DomainEvent, 'id' | 'at'>,
): Promise<void> {
  if (!databaseEnabled) return;
  await tx.domainEventOutbox.create({
    data: {
      topic: input.topic,
      companyId: input.companyId,
      locationIds: input.locationIds?.length ? input.locationIds : undefined,
      actorId: input.actorId ?? null,
      requestId: input.requestId ?? null,
    },
  });
}

/** Local delivery is for memory mode. Database mode readers poll the durable outbox, including events from other replicas. */
export function publishEvent(input: Omit<DomainEvent, 'id' | 'at'>): DomainEvent {
  const event: DomainEvent = { ...input, id: ++sequence, at: new Date().toISOString() };
  buffer.push(event);
  if (buffer.length > BUFFER_MAX) buffer.splice(0, buffer.length - BUFFER_MAX);
  if (databaseEnabled) {
    void persistEvent(event).catch((error) => console.error('[events] durable outbox write failed', error));
    return event;
  }
  for (const subscriber of subscribers.values()) {
    if (!canReceive(subscriber, event)) continue;
    try { subscriber.send(event); } catch { subscribers.delete(subscriber.id); }
  }
  return event;
}

export function subscribe(subscriber: Omit<EventSubscriber, 'id'>): { id: string; unsubscribe: () => void } {
  const id = randomUUID();
  subscribers.set(id, { ...subscriber, id });
  return { id, unsubscribe: () => { subscribers.delete(id); } };
}
export function deliverPersistedEvent(event: DomainEvent): void {
  for (const subscriber of subscribers.values()) {
    if (!canReceive(subscriber, event)) continue;
    try { subscriber.send(event); } catch { subscribers.delete(subscriber.id); }
  }
}
export function subscriberCount(): number { return subscribers.size; }
type EventScope = Pick<EventSubscriber, 'companyId' | 'locationIds'>;

export function latestEventId(scope?: EventScope): number {
  if (!scope) return sequence;
  for (let index = buffer.length - 1; index >= 0; index -= 1) {
    const event = buffer[index];
    if (canReceive(scope, event)) return event.id;
  }
  return 0;
}
export type ReplayResult = { kind: 'replay'; events: DomainEvent[] } | { kind: 'reset' };
export function eventsSince(lastEventId: number, subscriber: Pick<EventSubscriber, 'companyId' | 'locationIds'>, clientEpoch?: string): ReplayResult {
  if (clientEpoch && clientEpoch !== SERVER_EPOCH) return { kind: 'reset' };
  if (lastEventId > sequence) return { kind: 'reset' };
  const oldest = buffer[0]?.id ?? sequence + 1;
  if (lastEventId + 1 < oldest && lastEventId < sequence) return { kind: 'reset' };
  return { kind: 'replay', events: buffer.filter((event) => event.id > lastEventId && canReceive(subscriber, event)) };
}

function locations(value: unknown): string[] | undefined {
  if (Array.isArray(value)) return value.filter((id): id is string => typeof id === 'string');
  if (typeof value !== 'string') return undefined;
  try { const parsed = JSON.parse(value); return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : undefined; } catch { return undefined; }
}
function durableEventScope(scope: EventScope): Prisma.DomainEventOutboxWhereInput {
  return {
    companyId: scope.companyId,
    ...(scope.locationIds === null ? {} : { OR: [
      { locationIds: { equals: Prisma.AnyNull } },
      { locationIds: { equals: [] } },
      ...scope.locationIds.map((id) => ({ locationIds: { array_contains: [id] } })),
    ] }),
  };
}

export async function durableEventsSince(lastEventId: number, subscriber: EventScope): Promise<DomainEvent[]> {
  if (!databaseEnabled) return eventsSince(lastEventId, subscriber).kind === 'replay' ? (eventsSince(lastEventId, subscriber) as { events: DomainEvent[] }).events : [];
  const rows = await prisma.domainEventOutbox.findMany({
    where: { ...durableEventScope(subscriber), id: { gt: BigInt(lastEventId) } },
    orderBy: { id: 'asc' },
    take: 500,
  });
  return rows.map((row) => ({ id: Number(row.id), topic: row.topic as EventTopic, companyId: row.companyId, ...(locations(row.locationIds)?.length ? { locationIds: locations(row.locationIds) } : {}), ...(row.actorId ? { actorId: row.actorId } : {}), ...(row.requestId ? { requestId: row.requestId } : {}), at: new Date(row.occurredAt).toISOString() })).filter((event) => canReceive(subscriber, event));
}
export async function durableLatestEventId(scope: EventScope): Promise<number> {
  if (!databaseEnabled) return latestEventId(scope);
  const row = await prisma.domainEventOutbox.aggregate({ where: durableEventScope(scope), _max: { id: true } });
  return Number(row._max.id ?? 0);
}
export function resetEventBusForTests(): void { sequence = 0; buffer.length = 0; subscribers.clear(); }

// Week 14: `DomainEventOutbox` rows are written by every business mutation
// (`publishEvent`/`recordOutboxEventInTransaction`) and, before this week,
// were never deleted by anything - a genuine unbounded-growth bug found
// while investigating why `lib/outbox-worker.ts`'s `startOutboxWorker`
// (Week 7) had never been wired into a production entrypoint. That
// investigation's conclusion (see docs/week14-outbox-retention.md): the
// worker's DELIVERED/POISON/retry machinery has no real consumer to wire
// it to. `routes/events.ts`'s SSE stream reads this table directly via
// `durableEventsSince` (a plain "since cursor X" poll, independent of
// delivery status), and the existing webhook system
// (`lib/webhook-dispatcher.ts`) is a separate, already-working mechanism
// with its own entity payloads - these bare topic/companyId rows carry no
// entity data a webhook could deliver. So the worker itself stays
// deliberately unwired (there is nothing honest to wire it to), and this
// retention window is the actual fix: enough runway for a disconnected SSE
// client to reconnect and replay, not "forever".
export const OUTBOX_RETENTION_DAYS = 7;

/** Deletes DomainEventOutbox rows older than the retention window. Returns the number of rows removed. */
export async function pruneDomainEventOutbox(olderThanDays: number = OUTBOX_RETENTION_DAYS): Promise<number> {
  if (!databaseEnabled) return 0;
  const cutoff = new Date(Date.now() - olderThanDays * 24 * 60 * 60 * 1000);
  const result = await prisma.domainEventOutbox.deleteMany({ where: { occurredAt: { lt: cutoff } } });
  return result.count;
}

export type OutboxHealthSnapshot = {
  pending: number;
  poison: number;
  /** Age of the oldest still-PENDING row, in seconds - the durable-delivery equivalent of consumer lag. */
  oldestPendingAgeSeconds: number;
};

/**
 * Business SLI (Week 19 execution-guide scope: "outbox lag ... business
 * SLIs"): how far the outbox worker is behind, and how many events have
 * exhausted retries. `undefined` in memory mode, same convention as
 * `command-center.ts`'s other database-only extras - a missing database
 * never takes `/ops/metrics` down.
 */
export async function outboxHealthSnapshot(now: Date = new Date()): Promise<OutboxHealthSnapshot | undefined> {
  if (!databaseEnabled) return undefined;
  const [pending, poison, oldestPending] = await Promise.all([
    prisma.domainEventOutbox.count({ where: { status: 'PENDING' } }),
    prisma.domainEventOutbox.count({ where: { status: 'POISON' } }),
    prisma.domainEventOutbox.findFirst({ where: { status: 'PENDING' }, orderBy: { occurredAt: 'asc' }, select: { occurredAt: true } }),
  ]);
  const oldestPendingAgeSeconds = oldestPending ? Math.max(0, Math.round((now.getTime() - oldestPending.occurredAt.getTime()) / 1000)) : 0;
  return { pending, poison, oldestPendingAgeSeconds };
}