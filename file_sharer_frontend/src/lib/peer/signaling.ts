import { signalingUrl } from '@/lib/publicConfig';
import type { Role } from './state';

export const HEARTBEAT_MS = 30_000;
export const JOIN_TIMEOUT_MS = 20_000;
export const NEGOTIATION_TIMEOUT_MS = 30_000;
export const RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000] as const;

export type SignalMessage =
  | { type: 'offer' | 'answer'; payload: RTCSessionDescriptionInit }
  | { type: 'ice-candidate'; payload: RTCIceCandidateInit }
  | { type: 'room_created' | 'room_joined' | 'join' | 'kicked' | 'room_not_found' | 'room_full' | 'code_taken' };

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

  constructor(readonly room: string, private readonly role: Role, private readonly events: Events) {}

  open() {
    const ws = new WebSocket(signalingUrl());
    this.socket = ws;
    this.active = true;
    const current = () => this.active && this.socket === ws;
    ws.onopen = () => {
      if (!current()) return;
      this.send('join');
      this.heartbeat = setInterval(() => this.send('heartbeat'), HEARTBEAT_MS);
    };
    ws.onmessage = e => {
      this.queue = this.queue.then(async () => {
        if (!current()) return;
        const message = JSON.parse(e.data);
        if (message?.code !== this.room || typeof message.type !== 'string') return;
        if (message.type === 'room_created' || message.type === 'room_joined') this.joined = true;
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
    this.clearDeadline();
    if (this.heartbeat !== null) clearInterval(this.heartbeat);
    this.heartbeat = null;
  }

  /** Retryable native close: the current socket's close handler owns recovery. */
  fail(reason: string) {
    if (this.active) this.socket?.close(4000, reason);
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
