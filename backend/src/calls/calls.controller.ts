import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { CallsService } from './calls.service';
import { CallEventsService } from './call-events.service';
import { CallCleanupService } from './call-cleanup.service';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';

@ApiTags('calls')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('calls')
export class CallsController {
  constructor(
    private calls: CallsService,
    private callEvents: CallEventsService,
    private callCleanup: CallCleanupService,
  ) {}

  @ApiOperation({ summary: 'Create Call' })
  @Post()
  async create(
    @Req() req: { user: { sub: string } },
    @Body('calleeId') calleeId: string,
  ) {
    const call = await this.calls.create(req.user.sub);

    // notify via server-side event so WsGateway can forward to callee if online
    this.callEvents.emitIncoming({
      callId: call.id,
      callerId: req.user.sub,
      calleeId: calleeId,
    });

    return call;
  }

  @ApiOperation({ summary: 'Check Number' })
  @Post('check-number')
  async checkNumber(@Body('phoneNumber') phoneNumber: string) {
    return this.calls.checkNumber(phoneNumber);
  }

  @ApiOperation({ summary: 'Get Calls History' })
  @Get('history')
  async history(@Req() req: { user: { sub: string } }) {
    return this.calls.history(req.user.sub);
  }

  @ApiOperation({ summary: 'Report Number' })
  @Post('report')
  async report(
    @Req() req: { user: { sub: string } },
    @Body('phoneNumber') phoneNumber: string,
    @Body('description') description?: string,
  ) {
    return this.calls.report(req.user.sub, phoneNumber, description);
  }

  @Get('live')
  async live(@Req() req: { user: { sub: string } }) {
    return this.calls.getActiveCallForUser(req.user.sub);
  }

  @ApiOperation({ summary: 'Accept Call' })
  @Post(':id/accept')
  async accept(
    @Req() req: { user: { sub: string } },
    @Param('id') id: string,
  ) {
    const call = await this.calls.join(id, req.user.sub);
    this.callEvents.emitAccepted({
      callId: call.id,
      callerId: call.hostId || 'unknown',
      calleeId: req.user.sub,
    });
    return call;
  }

  @ApiOperation({ summary: 'Reject Call' })
  @Post(':id/reject')
  async reject(
    @Req() req: { user: { sub: string } },
    @Param('id') id: string,
  ) {
    const call = await this.calls.reject(id, req.user.sub);
    this.callEvents.emitRejected({
      callId: call.id,
      callerId: 'unknown',
      calleeId: req.user.sub,
      reason: 'rejected',
    });
    return call;
  }

  @ApiOperation({ summary: 'Mark Call Active' })
  @Post(':id/active')
  async markActive(
    @Req() req: { user: { sub: string } },
    @Param('id') id: string,
  ) {
    return this.calls.markActive(id, req.user.sub);
  }

  @ApiOperation({ summary: 'Ingest Call Quality Sample' })
  @Post(':id/quality')
  async ingestQuality(
    @Req() req: { user: { sub: string } },
    @Param('id') id: string,
    @Body() body: {
      rttMs?: number;
      jitterMs?: number;
      packetLossPct?: number;
      mosLike?: number;
      bitrateKbps?: number;
    },
  ) {
    return this.calls.ingestQualitySample(id, req.user.sub, body);
  }

  @ApiOperation({ summary: 'End Call (Only For Tests)' })
  @Post(':id/end')
  async end(
    @Req() req: { user: { sub: string } },
    @Param('id') id: string,
  ) {
    // Read before ending: the end event clears the "still ringing" record.
    const ringingCalleeId = this.callCleanup.getRingingCallee(id);
    const call = await this.calls.end(id, req.user.sub);
    const participantIds: string[] = (call as any).participantIds || [];
    const calleeJoined = participantIds.some((pid) => pid !== call.hostId);
    if (!calleeJoined && ringingCalleeId) {
      // Cancelled before it was answered: the callee is not a participant yet,
      // so tell them directly or their "Incoming call" screen stays up.
      this.callEvents.emitEnded({
        callId: call.id,
        callerId: call.hostId || 'unknown',
        calleeId: ringingCalleeId,
        reason: 'cancelled',
        endedBy: req.user.sub,
      });
      return call;
    }
    // Notify every participant that the call has ended
    for (const pid of participantIds) {
      this.callEvents.emitEnded({
        callId: call.id,
        callerId: call.hostId || 'unknown',
        calleeId: pid === call.hostId ? 'unknown' : pid,
        reason: 'ended-by-user',
        endedBy: req.user.sub,
      });
    }
    // Always also emit with the caller/callee pair from the room host
    if (participantIds.length === 0) {
      this.callEvents.emitEnded({
        callId: call.id,
        callerId: call.hostId || 'unknown',
        calleeId: 'unknown',
        reason: 'ended-by-user',
        endedBy: req.user.sub,
      });
    }
    return call;
  }

  @ApiOperation({ summary: 'Get My Pending Call' })
  @Get('pending/me')
  async getPending(
    @Req() req: { user: { sub: string } },
  ) {
    return this.calls.getPendingCallForUser(req.user.sub);
  }

  @ApiOperation({ summary: 'Get My Active Call' })
  @Get('active/me')
  async getActive(
    @Req() req: { user: { sub: string } },
  ) {
    return this.calls.getActiveCallForUser(req.user.sub);
  }

  @ApiOperation({ summary: 'Get Call By ID' })
  @Get(':id')
  async get(
    @Req() req: { user: { sub: string } },
    @Param('id') id: string,
  ) {
    return this.calls.findById(id, req.user.sub);
  }
}
