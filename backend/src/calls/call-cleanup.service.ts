import { Injectable, Logger, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CallsService } from './calls.service';
import { CallEventsService } from './call-events.service';

/** Reads a positive millisecond value from the environment (used by tests to shorten timeouts). */
export function msFromEnv(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

@Injectable()
export class CallCleanupService implements OnModuleInit, OnModuleDestroy {
  private logger = new Logger('CallCleanupService');
  private interval?: NodeJS.Timeout;
  private isRunning = false;
  private readonly CHECK_INTERVAL = msFromEnv('CALL_CLEANUP_INTERVAL_MS', 10_000);
  /** A call nobody picked up within this time is ended as "no-answer". */
  static readonly RING_TIMEOUT_MS = msFromEnv('CALL_RING_TIMEOUT_MS', 30_000);
  private readonly MAX_CALL_AGE_MS = 12 * 60 * 60 * 1000;

  /** callId -> calleeId for calls still ringing; the Room row only stores the host. */
  private readonly ringingCallees = new Map<string, string>();

  constructor(
    private prisma: PrismaService,
    private calls: CallsService,
    private callEvents: CallEventsService,
  ) {
    this.callEvents.onIncoming((e) => this.ringingCallees.set(e.callId, e.calleeId));
    this.callEvents.onAccepted((e) => this.ringingCallees.delete(e.callId));
    this.callEvents.onRejected((e) => this.ringingCallees.delete(e.callId));
    this.callEvents.onEnded((e) => this.ringingCallees.delete(e.callId));
  }

  /** The callee of a call that has not been answered yet, if known. */
  getRingingCallee(callId: string) {
    return this.ringingCallees.get(callId);
  }

  async onModuleInit() {
    this.interval = setInterval(() => this.cleanupExpired(), this.CHECK_INTERVAL);
    this.logger.log('CallCleanupService started');
  }

  async onModuleDestroy() {
    if (this.interval) clearInterval(this.interval);
  }

  private async cleanupExpired() {
    if (this.isRunning) return;
    this.isRunning = true;

    try {
      const now = Date.now();

      const unanswered = await this.calls.endUnansweredCalls(new Date(now - CallCleanupService.RING_TIMEOUT_MS));
      for (const room of unanswered) {
        this.callEvents.emitEnded({
          callId: room.id,
          callerId: room.hostId,
          calleeId: this.ringingCallees.get(room.id) || 'unknown',
          reason: 'no-answer',
        });
        this.logger.log(`Ended unanswered call ${room.id}`);
      }

      const staleRooms = await this.prisma.room.findMany({
        where: { status: 'active', createdAt: { lte: new Date(now - this.MAX_CALL_AGE_MS) } },
        select: { id: true },
      });
      for (const room of staleRooms) {
        await this.prisma.room.update({
          where: { id: room.id },
          data: { status: 'ended', endedAt: new Date(now) },
        });
        this.logger.log(`Auto-ended stale room ${room.id}`);
      }
    } catch (err) {
      this.logger.error(`Error in CallCleanupService: ${err.message}`);
    } finally {
      this.isRunning = false;
    }
  }
}
