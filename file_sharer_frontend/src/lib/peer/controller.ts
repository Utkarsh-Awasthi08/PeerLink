import { generateCode, isRoomCode } from '@/lib/roomCode';
import { signalingFailure } from './errors';
import { PeerStore, type Role } from './state';
import { SignalingClient, type SignalMessage, NEGOTIATION_TIMEOUT_MS, RETRY_DELAYS_MS } from './signaling';
import { TransferSession } from './transferSession';
import { WebRtcPeer } from './webrtc';

/** Coordinates independent signaling, peer, and file-transfer lifecycles. */
export class PeerLinkController {
  readonly store: PeerStore;
  readonly transfer: TransferSession;
  private readonly rtc: WebRtcPeer;
  private signaling: SignalingClient | null = null;
  private room: string;
  private confirmedRoom: string | null = null;
  // Private to this controller/tab; never placed in the invitation or peer payload.
  private reconnectToken = '';
  private claimAttempt = 0;
  private claimConfirmed = false;
  private generation = 0;
  private peerGeneration = 0;
  private retryCount = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private intentional = false;
  private rotating = false;
  private joinProblem: 'room_not_found' | 'room_full' | null = null;

  constructor(private readonly role: Role, code?: string) {
    this.room = code || '';
    this.store = new PeerStore(code);
    this.transfer = new TransferSession(role, this.store, {
      opened: () => {
        this.signaling?.clearDeadline();
        this.retryCount = 0;
        this.store.update({ isPeerConnected: true });
        this.store.status('ready', 'Peer connected! Ready for transfer.');
        this.rtc.monitorPath(connectionPath => {
          if (this.store.getSnapshot().connectionPath !== connectionPath)
            this.store.update({ connectionPath });
        });
      },
      closed: () => this.peerLost(),
      ended: () => this.remoteDeparture(),
      cancelled: () => this.stopAutomaticTransfers(),
      manualDownload: () => this.enableAutomaticTransfers(),
    });
    this.rtc = new WebRtcPeer({
      candidate: candidate => { this.signaling?.send('ice-candidate', candidate); },
      channel: channel => this.transfer.attach(channel, () => this.rtc.maxMessageSize),
      failed: () => {
        if (this.intentional) return;
        this.signaling?.reportFailure();
        this.peerLost();
      },
    });
  }

  private peerLost() {
    const generation = this.generation;
    ++this.peerGeneration;
    this.signaling?.clearDeadline();
    this.signaling?.cancelTurnRequest();
    this.store.update({ isPeerConnected: false, connectionPath: null });
    // Detach synchronously before closing the peer: late channel/ICE events
    // from the old network cannot restart or cancel a new negotiation.
    const cleanup = this.transfer.detach(!this.intentional);
    this.rtc.close();
    if (this.role === 'sender' && !this.intentional)
      this.store.status('waiting', 'Receiver connection closed. Waiting for the receiver to reconnect.');
    void cleanup.then(() => {
      if (generation === this.generation && this.role === 'receiver' && !this.intentional && !this.transfer.hasChannel)
        this.scheduleRetry();
    });
  }

  private clearClaim() {
    this.reconnectToken = '';
    this.claimAttempt = 0;
    this.claimConfirmed = false;
  }

  private clearRetry() {
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  private enableAutomaticTransfers() {
    this.intentional = false;
    this.store.update({ autoDownloadAllowed: true });
  }

  private stopAutomaticTransfers() {
    this.intentional = true;
    this.clearRetry();
    this.transfer.clearResume();
    const state = this.store.getSnapshot();
    this.store.update({ autoDownloadAllowed: false, cancelledTransferVersion: state.cancelledTransferVersion + 1 });
  }

  private scheduleRetry() {
    if (this.intentional || this.retryTimer !== null || (this.role === 'receiver' && this.transfer.isOpen)) return;
    if (this.retryCount >= RETRY_DELAYS_MS.length) {
      if (this.transfer.isOpen) return; // a signaling outage does not stop an active direct transfer
      const message = this.joinProblem === 'room_not_found'
        ? 'Room not found. Ask the sender to keep the original tab open or share a new invite.'
        : this.joinProblem === 'room_full'
          ? 'Room is busy. Ask the sender to disconnect the other receiver, then retry.'
          : this.role === 'sender' && this.confirmedRoom === this.room
            ? 'Could not restore signaling for this invite. Keep this tab open and retry the same invite.'
            : 'Connection lost. Check both networks and retry this invite to resume saved disk downloads.';
      this.store.status('error', this.signaling?.turnUnavailable && !this.joinProblem
        ? 'TURN relay is temporarily unavailable and the direct connection failed. Wait a minute, then retry this invite.'
        : message, true);
      return;
    }
    const delay = RETRY_DELAYS_MS[this.retryCount++];
    if (!this.transfer.isOpen)
      this.store.status('reconnecting', 'Connection interrupted. Reconnecting; saved disk downloads may resume.');
    const id = setTimeout(() => {
      if (this.retryTimer !== id) return;
      this.retryTimer = null;
      if (!this.intentional) void this.connectRoom(this.room);
    }, delay);
    this.retryTimer = id;
  }

  connect = async (room: string) => {
    if (!isRoomCode(room)) {
      this.store.status('error', 'Invalid invite code. Ask the sender for a valid 10-character code.');
      return;
    }
    this.retryCount = 0;
    this.joinProblem = null;
    this.enableAutomaticTransfers();
    await this.connectRoom(room);
  };

  retryConnection = () => this.connect(this.room);

  private async connectRoom(room: string) {
    const previousRoom = this.room;
    if (previousRoom !== room) { this.confirmedRoom = null; this.clearClaim(); }
    if (!this.reconnectToken) this.reconnectToken = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
    this.room = room;
    this.rotating = false;
    const generation = ++this.generation;
    ++this.peerGeneration;
    this.clearRetry();
    this.signaling?.close();
    this.signaling = null;
    const preservePeer = this.role === 'sender' && previousRoom === room && this.transfer.isOpen;
    if (!preservePeer) {
      this.store.update({ isPeerConnected: false, connectionPath: null, code: this.role === 'receiver' || this.confirmedRoom === room ? room : null });
      const cleanup = this.transfer.detach(previousRoom === room);
      this.rtc.close();
      if (this.role === 'receiver' && previousRoom !== room) this.transfer.clearManifest();
      await cleanup;
    }
    if (generation !== this.generation || this.intentional) return;
    if (!preservePeer) this.store.status('connecting', 'Connecting to signaling server…');

    const current = () => this.signaling === client && this.generation === generation;
    const client = new SignalingClient(room, this.role, {
      message: async message => { if (current()) await this.handleSignal(client, message); },
      error: () => {
        if (current() && !this.intentional && !this.transfer.isOpen)
          this.store.status('connecting', 'Signaling unavailable. Checking the connection…');
      },
      closed: (code, reason) => {
        if (!current() || this.intentional) return;
        if (code === 1008) {
          // Ownership may disappear during the other peer's network change.
          // The private claim will determine whether recovery is still allowed.
          if (/membership expired/i.test(reason) && this.claimConfirmed && !this.transfer.isOpen) {
            this.scheduleRetry();
            return;
          }
          if (!this.transfer.isOpen) this.store.status('error', signalingFailure(reason), true);
          return;
        }
        this.scheduleRetry();
      },
      timeout: () => {
        if (!current() || this.intentional || this.transfer.isOpen) return;
        this.negotiationFailed(client, 'Negotiation timed out');
      },
      negotiationError: () => {
        if (!current() || this.intentional || this.transfer.isOpen) return;
        this.negotiationFailed(client, 'Negotiation failed');
      },
    }, { reconnectToken: this.reconnectToken, attempt: ++this.claimAttempt, resume: this.claimConfirmed });
    this.signaling = client;
    try { client.open(); }
    catch {
      client.close();
      if (current()) this.store.status('error', 'Could not open signaling. Check the network and retry the invite.', true);
    }
  }

  private negotiationFailed(client: SignalingClient, reason: string) {
    client.reportFailure();
    client.cancelTurnRequest();
    if (this.role === 'sender' && client.joined && client.isOpen) {
      // A failed peer negotiation is not a signaling outage. Keep the room claim
      // alive so the receiver can retry the same invite on its own deadline.
      client.clearDeadline();
      ++this.peerGeneration;
      void this.transfer.detach(false);
      this.rtc.close();
      this.store.update({ isPeerConnected: false, connectionPath: null });
      this.store.status('waiting', 'Could not connect to receiver. Waiting for the receiver to retry this invite.');
    } else {
      client.fail(reason);
    }
  }

  private async handleSignal(client: SignalingClient, message: SignalMessage) {
    const current = () => this.signaling === client && client.isOpen;
    switch (message.type) {
      case 'room_created':
        this.claimConfirmed = true;
        client.clearDeadline();
        this.confirmedRoom = client.room;
        this.retryCount = 0;
        this.store.update({ code: client.room });
        if (!this.transfer.isOpen) this.store.status('waiting', 'Connected. Waiting for peer…');
        break;
      case 'room_joined':
        this.claimConfirmed = true;
        this.store.update({ code: client.room });
        this.joinProblem = null;
        client.armDeadline(NEGOTIATION_TIMEOUT_MS);
        this.store.status('connecting', 'Room joined. Establishing encrypted connection…');
        break;
      case 'join': {
        if (this.role !== 'sender' || this.rotating) return;
        this.enableAutomaticTransfers();
        client.resetFailureReport();
        client.armDeadline(NEGOTIATION_TIMEOUT_MS);
        const peerGeneration = ++this.peerGeneration;
        this.store.update({ isPeerConnected: false, connectionPath: null });
        this.store.status('connecting', 'Receiver joined. Establishing encrypted connection…');
        const cleanup = this.transfer.detach(false);
        // Stop stale ICE events immediately, including during slow transfer cleanup.
        this.rtc.close();
        await cleanup;
        if (!current() || this.peerGeneration !== peerGeneration || this.intentional) return;
        this.transfer.resetPeerProgress();
        const turnServers = await client.requestTurnServers();
        if (!current() || this.peerGeneration !== peerGeneration || this.intentional) return;
        client.armDeadline(NEGOTIATION_TIMEOUT_MS);
        const offer = await this.rtc.offer(turnServers);
        if (offer && current() && this.peerGeneration === peerGeneration) client.send('offer', offer);
        break;
      }
      case 'offer': {
        if (this.role !== 'receiver') return;
        client.armDeadline(NEGOTIATION_TIMEOUT_MS);
        const peerGeneration = ++this.peerGeneration;
        if (this.rtc.hasPeer) {
          this.store.update({ isPeerConnected: false, connectionPath: null });
          const cleanup = this.transfer.detach(true);
          this.rtc.close();
          await cleanup;
        }
        if (!current() || this.peerGeneration !== peerGeneration || this.intentional) return;
        const turnServers = await client.requestTurnServers();
        if (!current() || this.peerGeneration !== peerGeneration || this.intentional) return;
        client.armDeadline(NEGOTIATION_TIMEOUT_MS);
        const answer = await this.rtc.answer(message.payload, turnServers);
        if (answer && current() && this.peerGeneration === peerGeneration) client.send('answer', answer);
        break;
      }
      case 'answer': await this.rtc.acceptAnswer(message.payload); break;
      case 'ice-candidate':
        // Only a receiver can legitimately receive ICE before creating a peer
        // (the sender may trickle candidates before the offer arrives).
        if (this.role === 'receiver' || this.rtc.hasPeer) await this.rtc.addCandidate(message.payload);
        break;
      case 'kicked': this.remoteDeparture(); break;
      case 'resume_rejected':
        // A sender kick/new participant invalidates the old claim even if its
        // departure notification was lost during the network interruption.
        this.remoteDeparture();
        this.store.status('disconnected', 'This sharing session has ended or been replaced. Ask the sender for a new invite.');
        break;
      case 'room_not_found':
      case 'room_full':
        this.joinProblem = message.type;
        client.fail(message.type === 'room_not_found' ? 'Room unavailable' : 'Room full');
        break;
      case 'code_taken':
        if (this.role === 'sender' && this.confirmedRoom === client.room) {
          // Old WebSocket cleanup can race a replacement claim. Once displayed,
          // keep the invite stable and use the bounded signaling retry path.
          client.fail('Room claim still busy');
        } else if (this.role === 'sender' && this.retryCount++ < RETRY_DELAYS_MS.length) void this.connectRoom(generateCode());
        else {
          this.stopAutomaticTransfers();
          client.close();
          this.store.status('error', 'Invite is no longer available. Create a new share room.');
        }
        break;
    }
  }

  private remoteDeparture() {
    this.clearClaim();
    this.stopAutomaticTransfers();
    ++this.generation;
    ++this.peerGeneration;
    this.signaling?.close();
    this.signaling = null;
    this.store.update({ isPeerConnected: false, connectionPath: null });
    this.transfer.clearManifest();
    void this.transfer.detach(false);
    this.rtc.close();
    this.store.status('disconnected', 'Disconnected by sender.');
  }

  disconnect = () => {
    this.clearClaim();
    this.stopAutomaticTransfers();
    this.confirmedRoom = null;
    const generation = ++this.generation;
    ++this.peerGeneration;
    const signaling = this.signaling;
    this.signaling = null;
    this.store.update({ isPeerConnected: false, connectionPath: null, code: null });
    this.store.status('disconnected', 'Sharing session closed.');
    const notified = this.role === 'sender' ? this.transfer.announceEnd('disconnect') : undefined;
    if (this.role === 'sender') signaling?.send('kick_receiver');
    signaling?.clearDeadline();
    signaling?.cancelTurnRequest();
    void Promise.resolve(notified).finally(() => {
      signaling?.close();
      if (this.generation !== generation) return;
      void this.transfer.detach(this.role === 'receiver');
      this.rtc.close();
      if (this.role === 'sender') {
        this.transfer.clearSharedFiles();
        this.transfer.resetPeerProgress();
      }
    });
  };

  disconnectPeer = (refresh = false) => {
    if (this.role !== 'sender') return;
    this.stopAutomaticTransfers();
    this.rotating = refresh;
    const peerGeneration = ++this.peerGeneration;
    const generation = this.generation;
    this.store.update({ isPeerConnected: false, connectionPath: null });
    this.signaling?.clearDeadline();
    this.signaling?.cancelTurnRequest();
    const notified = this.transfer.announceEnd(refresh ? 'kick' : 'disconnect');
    this.signaling?.send('kick_receiver');
    void Promise.resolve(notified).finally(async () => {
      if (generation !== this.generation || peerGeneration !== this.peerGeneration) return;
      const cleanup = this.transfer.detach(false);
      this.rtc.close();
      await cleanup;
      if (generation !== this.generation || peerGeneration !== this.peerGeneration) return;
      this.transfer.resetPeerProgress();
      if (refresh) void this.connect(generateCode());
      else if (this.signaling?.isOpen) this.store.status('waiting', 'Receiver disconnected. Waiting for a new receiver.');
      else this.store.status('error', 'Receiver disconnected. Signaling is offline; retry this invite to accept another receiver.', true);
    });
  };

  /** Cleanup without waiting for a peer ack when the React owner goes away. Reusable after Strict Mode replay. */
  dispose() {
    this.clearClaim();
    ++this.generation;
    ++this.peerGeneration;
    this.stopAutomaticTransfers();
    this.confirmedRoom = null;
    this.signaling?.close();
    this.signaling = null;
    this.store.update({ isPeerConnected: false, connectionPath: null });
    void this.transfer.detach(true);
    this.rtc.close();
  }
}
