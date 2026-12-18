import {
  WebSocketGateway,
  WebSocketServer,
  SubscribeMessage,
  MessageBody,
  ConnectedSocket,
  OnGatewayConnection,
  OnGatewayDisconnect,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { Injectable, Logger } from '@nestjs/common';

const wsCorsOrigins = (process.env.CORS_ORIGIN || 'http://localhost:3000,http://localhost:3001')
  .split(',')
  .map((v) => v.trim())
  .filter(Boolean);
import { CallsService } from '../calls/calls.service';
import { JwtService } from '@nestjs/jwt';
import { CallEventsService } from '../calls/call-events.service';
import { CallCleanupService, msFromEnv } from '../calls/call-cleanup.service';
import { WsPresenceService } from './ws-presence.service';
import { SfuService } from '../sfu/sfu.service';

interface WebRTCOffer {
  callId: string;
  targetUserId: string;
  offer: RTCSessionDescription;
}

interface WebRTCAnswer {
  callId: string;
  targetUserId: string;
  answer: RTCSessionDescription;
}

interface ICECandidate {
  callId: string;
  targetUserId: string;
  candidate: RTCIceCandidate;
}

@WebSocketGateway({
  cors: {
    origin: wsCorsOrigins,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    credentials: true,
  },
  transports: ['websocket'],
})
@Injectable()
export class WsGateway implements OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer()
  server: Server;

  private logger = new Logger('WsGateway');

  /** How long a user may stay disconnected (e.g. a network blip) before their calls are ended. */
  private readonly DISCONNECT_GRACE_MS = msFromEnv('CALL_DISCONNECT_GRACE_MS', 15_000);
  private readonly pendingDisconnects = new Map<string, NodeJS.Timeout>();

  private emitCallEnded(callId: string, userIds: string[], reason: string, endedBy?: string | null) {
    const payload = {
      callId,
      reason,
      endedBy: endedBy || null,
    };

    const uniqueIds = [...new Set(userIds.filter(id => id && id !== 'unknown'))];
    for (const userId of uniqueIds) {
      const socketId = this.presence.getSocketIdByUserId(userId);
      if (socketId) {
        this.server.to(socketId).emit('call:ended', payload);
      }
    }
  }

  private rejectSocket(client: Socket, message: string) {
    client.emit('error', { message });
    client.disconnect();
  }

  private resolveCounterpartyUserId(
    call: any,
    senderId: string,
    fallbackTargetUserId?: string,
  ): string | null {
    if (call.hostId && call.participants) {
      if (call.hostId === senderId) {
        // Caller is host — find the first participant that isn't the host.
        // If callee hasn't joined yet (no participant other than host), fall back
        // to the explicitly requested targetUserId from the message.
        const participantUserId = call.participants.find((p: any) => p.userId !== senderId)?.userId;
        return participantUserId || fallbackTargetUserId || null;
      }
      return call.hostId;
    }
    return call.callerId === senderId ? call.calleeId : call.callerId;
  }

  private isSecureHandshake(client: Socket): boolean {
    const xfProto = `${client.handshake.headers['x-forwarded-proto'] || ''}`.toLowerCase();
    const referer = `${client.handshake.headers.referer || ''}`.toLowerCase();
    const origin = `${client.handshake.headers.origin || ''}`.toLowerCase();
    const host = `${client.handshake.headers.host || ''}`.toLowerCase();

    if (xfProto.includes('https') || xfProto.includes('wss')) return true;
    if (referer.startsWith('https://') || origin.startsWith('https://')) return true;
    if (host.startsWith('localhost') || host.startsWith('127.0.0.1')) return true;
    return false;
  }

  constructor(
    private callsService: CallsService,
    private jwtService: JwtService,
    private callEvents: CallEventsService,
    private presence: WsPresenceService,
    private sfuService: SfuService,
    private callCleanup: CallCleanupService,
  ) {
    // subscribe to server-side incoming call events
    this.callEvents.onIncoming((e) => {
      const calleeSocketId = this.presence.getSocketIdByUserId(e.calleeId);
      if (calleeSocketId) {
        this.server.to(calleeSocketId).emit('call:incoming', {
          callId: e.callId,
          callerId: e.callerId,
          callerName: e.callerName,
        });
      }
    });

    this.callEvents.onEnded((e) => {
      this.emitCallEnded(
        e.callId,
        [e.callerId, e.calleeId],
        e.reason || 'ended',
        e.endedBy || null,
      );
    });

    this.callEvents.onRejected((e) => {
      const callerSocketId = this.presence.getSocketIdByUserId(e.callerId);
      if (callerSocketId) {
        this.server.to(callerSocketId).emit('call:rejected', {
          callId: e.callId,
        });
      }

      this.emitCallEnded(e.callId, [e.callerId, e.calleeId], e.reason || 'rejected');
    });

    this.callEvents.onAccepted((e) => {
      const callerSocketId = this.presence.getSocketIdByUserId(e.callerId);
      if (callerSocketId) {
        this.server.to(callerSocketId).emit('call:accepted', {
          callId: e.callId,
        });
      }
    });
  }

  async handleConnection(client: Socket) {
    this.logger.log(`Client connected: ${client.id}`);

    const enforceSecure = process.env.ENFORCE_SECURE_SIGNALING === 'true';
    if (enforceSecure && !this.isSecureHandshake(client)) {
      this.logger.warn(`Rejected insecure socket connection: ${client.id}`);
      this.rejectSocket(client, 'Secure signaling required (HTTPS/WSS)');
      return;
    }

    const token = (client.handshake.auth && client.handshake.auth.token) || client.handshake.query?.token;
    if (!token) {
      this.logger.warn(`Socket ${client.id} connected without token`);
      this.rejectSocket(client, 'Authentication token required');
      return;
    }

    try {
      const payload = this.jwtService.verify(token as string);
      const userId = (payload as any).sub || (payload as any).userId || (payload as any).id;
      if (!userId) {
        this.rejectSocket(client, 'Invalid token payload');
        return;
      }

      this.presence.setOnline(userId, client.id);
      this.cancelPendingDisconnect(userId);
      this.logger.log(`User ${userId} authenticated on socket ${client.id}`);
      this.broadcastOnlineUsers();
    } catch (err) {
      this.logger.warn(`JWT verification failed for socket ${client.id}: ${err?.message || err}`);
      this.rejectSocket(client, 'Invalid token');
    }
  }

  handleDisconnect(client: Socket) {
    const userId = this.presence.getUserIdBySocketId(client.id);
    if (userId) {
      this.presence.clearSocket(client.id);
      this.logger.log(`User ${userId} disconnected`);
      this.broadcastOnlineUsers();
      if (!this.presence.getSocketIdByUserId(userId)) {
        this.scheduleDisconnectCleanup(userId);
      }
    }
  }

  private cancelPendingDisconnect(userId: string) {
    const timer = this.pendingDisconnects.get(userId);
    if (timer) {
      clearTimeout(timer);
      this.pendingDisconnects.delete(userId);
    }
  }

  private scheduleDisconnectCleanup(userId: string) {
    this.cancelPendingDisconnect(userId);
    const timer = setTimeout(() => {
      this.pendingDisconnects.delete(userId);
      if (this.presence.getSocketIdByUserId(userId)) return; // came back in time
      void this.endCallsOfDisconnectedUser(userId);
    }, this.DISCONNECT_GRACE_MS);
    timer.unref?.();
    this.pendingDisconnects.set(userId, timer);
  }

  private async endCallsOfDisconnectedUser(userId: string) {
    try {
      const ended = await this.callsService.endActiveCallsForUser(userId);
      for (const room of ended) {
        const calleeId =
          room.participantIds.find((id) => id !== room.hostId) ||
          this.callCleanup.getRingingCallee(room.id) ||
          'unknown';
        this.callEvents.emitEnded({
          callId: room.id,
          callerId: room.hostId,
          calleeId,
          reason: 'peer-disconnected',
          endedBy: userId,
        });
        this.logger.log(`Ended call ${room.id}: user ${userId} disconnected`);
      }
    } catch (err) {
      this.logger.error(`Failed to end calls of disconnected user ${userId}: ${err?.message || err}`);
    }
  }

  @SubscribeMessage('call:incoming')
  async handleIncomingCall(
    @MessageBody() data: { callId: string; calleeId: string; callerName?: string },
    @ConnectedSocket() client: Socket,
  ) {
    if (!data?.callId) {
      client.emit('error', { message: 'callId required' });
      return;
    }
    // validate that the sender is participant of this call
    const senderId = this.presence.getUserIdBySocketId(client.id);
    if (!senderId) {
      client.emit('error', { message: 'Not authenticated' });
      return;
    }
    let call;
    try {
      call = await this.callsService.findById(data.callId, senderId);
    } catch (err) {
      client.emit('error', { message: 'Not authorized for this call' });
      return;
    }

    const targetUserId = this.resolveCounterpartyUserId(call, senderId);
    if (!targetUserId) {
      client.emit('error', { message: 'Callee is not online' });
      return;
    }
    const calleeSocketId = this.presence.getSocketIdByUserId(targetUserId);
    if (!calleeSocketId) {
      // let the client know callee is offline; server-side create flow will still emit when callee reconnects
      client.emit('error', { message: 'Callee is not online' });
      return;
    }

    this.logger.log(`Incoming call: ${data.callId} to ${targetUserId}`);
    this.server.to(calleeSocketId).emit('call:incoming', {
      callId: data.callId,
      callerId: senderId,
      callerName: data.callerName,
    });
  }

  @SubscribeMessage('call:rejected')
  async handleCallRejected(
    @MessageBody() data: { callId: string; callerId: string },
    @ConnectedSocket() client: Socket,
  ) {
    const senderId = this.presence.getUserIdBySocketId(client.id);
    if (!senderId) {
      client.emit('error', { message: 'Not authenticated' });
      return;
    }
    let call;
    try {
      call = await this.callsService.findById(data.callId, senderId);
    } catch (err) {
      client.emit('error', { message: 'Not authorized for this call' });
      return;
    }

    const targetUserId = this.resolveCounterpartyUserId(call, senderId);
    if (targetUserId) {
      const callerSocketId = this.presence.getSocketIdByUserId(targetUserId);
      if (callerSocketId) {
        this.logger.log(`Call rejected: ${data.callId}`);
        this.server.to(callerSocketId).emit('call:rejected', {
          callId: data.callId,
        });
      }
    }
  }

  @SubscribeMessage('call:accepted')
  async handleCallAccepted(
    @MessageBody() data: { callId: string; callerId: string },
    @ConnectedSocket() client: Socket,
  ) {
    const senderId = this.presence.getUserIdBySocketId(client.id);
    if (!senderId) {
      client.emit('error', { message: 'Not authenticated' });
      return;
    }
    let call;
    try {
      call = await this.callsService.findById(data.callId, senderId);
    } catch (err) {
      client.emit('error', { message: 'Not authorized for this call' });
      return;
    }

    const targetUserId = this.resolveCounterpartyUserId(call, senderId);
    if (targetUserId) {
      const callerSocketId = this.presence.getSocketIdByUserId(targetUserId);
      if (callerSocketId) {
        this.logger.log(`Call accepted: ${data.callId}`);
        this.server.to(callerSocketId).emit('call:accepted', {
          callId: data.callId,
        });
      }
    }
  }

  @SubscribeMessage('webrtc:offer')
  async handleOffer(
    @MessageBody() data: WebRTCOffer,
    @ConnectedSocket() client: Socket,
  ) {
    if (!data?.callId || !data?.targetUserId || !data?.offer) {
      this.logger.warn(`[WebRTC] Invalid offer data: missing required fields`);
      client.emit('error', { message: 'callId, targetUserId and offer required' });
      return;
    }

    const senderId = this.presence.getUserIdBySocketId(client.id);
    if (!senderId) {
      this.logger.warn(`[WebRTC] Offer from unauthenticated socket`);
      client.emit('error', { message: 'Not authenticated' });
      return;
    }
    let call;
    try {
      call = await this.callsService.findById(data.callId, senderId, false);
    } catch (err) {
      this.logger.warn(`[WebRTC] Unauthorized offer: ${err?.message}`);
      client.emit('error', { message: 'Not authorized for this call' });
      return;
    }

    const targetUserId = this.resolveCounterpartyUserId(call, senderId, data.targetUserId);
    if (!targetUserId) {
      this.logger.warn(`[WebRTC] Cannot resolve counterparty for offer: ${data.callId}`);
      client.emit('error', { message: 'Cannot resolve target user for this call' });
      return;
    }
    const targetSocketId = this.presence.getSocketIdByUserId(targetUserId);
    if (!targetSocketId) {
      this.logger.warn(`[WebRTC] Target user offline for offer: ${targetUserId}`);
      client.emit('error', { message: 'Target user is not online' });
      return;
    }

    this.logger.log(`[WebRTC] Forwarding offer: ${data.callId} from ${senderId} to ${targetUserId}`);

    this.server.to(targetSocketId).emit('webrtc:offer', {
      callId: data.callId,
      senderId,
      offer: data.offer,
    });
  }

  @SubscribeMessage('webrtc:answer')
  async handleAnswer(
    @MessageBody() data: WebRTCAnswer,
    @ConnectedSocket() client: Socket,
  ) {
    if (!data?.callId || !data?.targetUserId || !data?.answer) {
      this.logger.warn(`[WebRTC] Invalid answer data: missing required fields`);
      client.emit('error', { message: 'callId, targetUserId and answer required' });
      return;
    }

    const senderId = this.presence.getUserIdBySocketId(client.id);
    if (!senderId) {
      this.logger.warn(`[WebRTC] Answer from unauthenticated socket`);
      client.emit('error', { message: 'Not authenticated' });
      return;
    }
    let call;
    try {
      call = await this.callsService.findById(data.callId, senderId, false);
    } catch (err) {
      this.logger.warn(`[WebRTC] Unauthorized answer: ${err?.message}`);
      client.emit('error', { message: 'Not authorized for this call' });
      return;
    }

    const targetUserId = this.resolveCounterpartyUserId(call, senderId, data.targetUserId);
    if (!targetUserId) {
      this.logger.warn(`[WebRTC] Cannot resolve counterparty for answer: ${data.callId}`);
      client.emit('error', { message: 'Cannot resolve target user for this call' });
      return;
    }
    const targetSocketId = this.presence.getSocketIdByUserId(targetUserId);
    if (!targetSocketId) {
      this.logger.warn(`[WebRTC] Target user offline for answer: ${targetUserId}`);
      client.emit('error', { message: 'Target user is not online' });
      return;
    }

    this.logger.log(`[WebRTC] Forwarding answer: ${data.callId} from ${senderId} to ${targetUserId}`);

    this.server.to(targetSocketId).emit('webrtc:answer', {
      callId: data.callId,
      senderId,
      answer: data.answer,
    });
  }

  @SubscribeMessage('webrtc:ice-candidate')
  async handleIce(
    @MessageBody() data: ICECandidate,
    @ConnectedSocket() client: Socket,
  ) {
    if (!data?.callId || !data?.targetUserId || !data?.candidate) {
      this.logger.warn(`[WebRTC] Invalid ICE data: missing required fields`);
      client.emit('error', { message: 'callId, targetUserId and candidate required' });
      return;
    }

    const senderId = this.presence.getUserIdBySocketId(client.id);
    if (!senderId) {
      this.logger.warn(`[WebRTC] ICE from unauthenticated socket`);
      client.emit('error', { message: 'Not authenticated' });
      return;
    }
    let call;
    try {
      call = await this.callsService.findById(data.callId, senderId, false);
    } catch (err) {
      this.logger.warn(`[WebRTC] Unauthorized ICE: ${err?.message}`);
      client.emit('error', { message: 'Not authorized for this call' });
      return;
    }

    const targetUserId = this.resolveCounterpartyUserId(call, senderId, data.targetUserId);
    if (!targetUserId) {
      this.logger.debug(`[WebRTC] Cannot resolve counterparty for ICE, ignoring: ${data.callId}`);
      return;
    }
    const targetSocketId = this.presence.getSocketIdByUserId(targetUserId);
    if (!targetSocketId) {
      // Silently ignore if target is offline
      this.logger.debug(`[WebRTC] Target offline for ICE, ignoring: ${targetUserId}`);
      return;
    }

    this.logger.debug(`[WebRTC] Forwarding ICE: ${data.callId}`);
    this.server.to(targetSocketId).emit('webrtc:ice-candidate', {
      callId: data.callId,
      senderId,
      candidate: data.candidate,
    });
  }

  private broadcastOnlineUsers() {
    const onlineCount = this.presence.getOnlineUserIds().length;
    this.logger.debug(`Broadcasting moderation presence change: ${onlineCount} online`);
    this.server.emit('moderation:presence-changed', {
      onlineCount,
      at: new Date().toISOString(),
    });
  }

  emitChatMessage(userIds: string[], payload: { chatId: string; message: unknown }) {
    for (const userId of userIds) {
      const socketId = this.presence.getSocketIdByUserId(userId);
      if (socketId) {
        this.server.to(socketId).emit('chat:message', payload);
      }
    }
  }

  // ─── SFU (mediasoup) message handlers ───────────────────────────────────────

  private peerToRoom = new Map<string, string>();

  @SubscribeMessage('joinRoom')
  async handleJoinRoom(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { roomId: string },
  ) {
    client.join(data.roomId);
    this.peerToRoom.set(client.id, data.roomId);
    this.logger.log(`[SFU] Peer ${client.id} joined room ${data.roomId}`);
    return { success: true };
  }

  @SubscribeMessage('getRouterRtpCapabilities')
  async handleGetRouterRtpCapabilities(@MessageBody() _data: any) {
    return this.sfuService.getRouterRtpCapabilities();
  }

  @SubscribeMessage('createWebRtcTransport')
  async handleCreateWebRtcTransport(@ConnectedSocket() client: Socket) {
    return this.sfuService.createWebRtcTransport(client.id);
  }

  @SubscribeMessage('connectWebRtcTransport')
  async handleConnectWebRtcTransport(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { transportId: string; dtlsParameters: any },
  ) {
    return this.sfuService.connectWebRtcTransport(client.id, data.transportId, data.dtlsParameters);
  }

  @SubscribeMessage('produce')
  async handleProduce(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { transportId: string; kind: 'audio' | 'video'; rtpParameters: any; appData?: any },
  ) {
    const result = await this.sfuService.produce(client.id, data.transportId, data.kind, data.rtpParameters);

    // Broadcast to others in the same room
    const roomId = this.peerToRoom.get(client.id);
    if (roomId) {
      this.server.to(roomId).except(client.id).emit('newProducer', {
        producerId: result.id,
        peerId: client.id,
        kind: data.kind,
      });
    }

    return result;
  }

  @SubscribeMessage('consume')
  async handleConsume(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { transportId: string; producerId: string; rtpCapabilities: any },
  ) {
    return this.sfuService.consume(client.id, data.transportId, data.producerId, data.rtpCapabilities);
  }
}
