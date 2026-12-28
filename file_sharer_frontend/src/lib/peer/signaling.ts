import { signalingUrl } from '@/lib/publicConfig';
import type { Role } from './state';
import { parseTurnServers } from './turn';

export const TURN_RESPONSE_TIMEOUT_MS = 6_000;
export const HEARTBEAT_MS = 30_000;
export const JOIN_TIMEOUT_MS = 20_000;
export const NEGOTIATION_TIMEOUT_MS = 30_000;
export const RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000] as const;

export type SignalMessage =
  | { type: 'offer' | 'answer'; payload: RTCSessionDescriptionInit }
  | { type: 'ice-candidate'; payload: RTCIceCandidateInit }
  | { type: 'room_created' | 'room_joined' | 'join' | 'kicked' | 'room_not_found' | 'room_full' | 'code_taken' | 'resume_rejected' };

export interface ReconnectClaim { reconnectToken: string; attempt: number; resume: boolean }

interface Events {
  message(message: SignalMessage): void | Promise<void>;
  error(): void;
  closed(code: number, reason: string): void;
  timeout(): void;
  negotiationError(): void;
}

/** One signaling socket, serialized message handling, and its own timers. */
export class SignalingClient {
  private socket: WebSocket | null = null;
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private deadline: ReturnType<typeof setTimeout> | null = null;
  private queue = Promise.resolve();
  private active = false;
  joined = false;
  private reportedFailure = false;
  private turnEnabled = false;
  private turnRequestId = 0;
  private pendingTurn: { id: number; timer: ReturnType<typeof setTimeout>; resolve: (servers: RTCIceServer[]) => void } | null = null;
  turnUnavailable = false;

  constructor(readonly room: string, private readonly role: Role, private readonly events: Events, private readonly claim: ReconnectClaim) {}

  open() {
    const ws = new WebSocket(signalingUrl());
    this.socket = ws;
    this.active = true;
    const current = () => this.active && this.socket === ws;
    ws.onopen = () => {
      if (!current()) return;
      this.send('join', this.claim);
      this.heartbeat = setInterval(() => this.send('heartbeat'), HEARTBEAT_MS);
    };
    ws.onmessage = e => {
      if (!current()) return;
      let message;
      try { message = JSON.parse(e.data); }
      catch { this.events.negotiationError(); return; }
      if (message?.code !== this.room || typeof message.type !== 'string') return;
      // TURN replies must bypass the serialized SDP queue: offer/answer may be
      // waiting for this response. Only the current socket and request may resolve it.
      if (message.type === 'turn_response') {
        if (this.pendingTurn && message.role === this.role && message.payload?.requestId === this.pendingTurn.id) {
          this.finishTurn(parseTurnServers(message.payload.iceServers));
        }
        return;
      }
      if (message.type === 'kicked') {
        // Intentional departure must not wait behind a credential request.
        void Promise.resolve(this.events.message(message as SignalMessage)).catch(() => {});
        return;
      }
      this.queue = this.queue.then(async () => {
        if (!current()) return;
        if (message.type === 'room_created' || message.type === 'room_joined') {
          this.joined = true;
          this.turnEnabled = message.payload?.turnEnabled === true;
        }
        await this.events.message(message as SignalMessage);
      }).catch(() => {
        if (current()) this.events.negotiationError();
      });
    };
    ws.onerror = () => { if (current()) this.events.error(); };
    ws.onclose = e => {
      if (!current()) return;
      this.active = false;
      this.clearTimers();
      this.events.closed(e.code, e.reason);
    };
    this.armDeadline(JOIN_TIMEOUT_MS);
  }

  get isOpen() { return this.active && this.socket?.readyState === WebSocket.OPEN; }
  send(type: string, payload?: unknown): boolean {
    if (!this.isOpen) return false;
    try {
      this.socket!.send(JSON.stringify({ type, code: this.room, role: this.role, ...(payload ? { payload } : {}) }));
      return true;
    } catch { return false; }
  }

  /** Request credentials only on negotiation, never on a waiting room or a file request. */
  requestTurnServers(): Promise<RTCIceServer[]> {
    this.cancelTurnRequest();
    this.turnUnavailable = false;
    if (!this.joined || !this.turnEnabled || !this.isOpen) return Promise.resolve([]);
    const id = ++this.turnRequestId;
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        if (this.pendingTurn?.id === id) this.finishTurn([]);
      }, TURN_RESPONSE_TIMEOUT_MS);
      this.pendingTurn = { id, timer, resolve };
      if (!this.send('turn_request', id)) this.finishTurn([]);
    });
  }

  private finishTurn(servers: RTCIceServer[], unavailable = servers.length === 0) {
    const request = this.pendingTurn;
    if (!request) return;
    this.pendingTurn = null;
    clearTimeout(request.timer);
    this.turnUnavailable = unavailable;
    request.resolve(servers);
  }

  cancelTurnRequest() { this.finishTurn([], false); }

  resetFailureReport() { this.reportedFailure = false; }
  reportFailure() {
    if (this.joined && !this.reportedFailure && this.send('negotiation_failed')) this.reportedFailure = true;
  }

  armDeadline(ms: number) {
    this.clearDeadline();
    const id = setTimeout(() => {
      if (this.active && this.deadline === id) {
        this.deadline = null;
        this.events.timeout();
      }
    }, ms);
    this.deadline = id;
  }

  clearDeadline() {
    if (this.deadline !== null) clearTimeout(this.deadline);
    this.deadline = null;
  }

  private clearTimers() {
    this.cancelTurnRequest();
    this.clearDeadline();
    if (this.heartbeat !== null) clearInterval(this.heartbeat);
    this.heartbeat = null;
  }

  /** Retry immediately even if a dead network prevents a WebSocket close handshake. */
  fail(reason: string) {
    if (!this.active) return;
    this.active = false;
    this.clearTimers();
    const socket = this.socket;
    this.socket = null;
    try { socket?.close(4000, reason); }
    finally { this.events.closed(4000, reason); }
  }

  /** Intentional disposal is silent and invalidates old queued messages immediately. */
  close() {
    this.active = false;
    this.clearTimers();
    const socket = this.socket;
    this.socket = null;
    socket?.close();
  }
}
