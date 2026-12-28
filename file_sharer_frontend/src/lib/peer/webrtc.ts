const ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
];
export const DISCONNECTED_GRACE_MS = 5_000;
export type ConnectionPath = 'direct' | 'relay';

/** Use the actually selected candidate pair, not the mere presence of a relay candidate. */
export function selectedConnectionPath(report: RTCStatsReport): ConnectionPath | null {
  type CandidateStat = RTCStats & {
    selectedCandidatePairId?: string; localCandidateId?: string; remoteCandidateId?: string;
    state?: string; selected?: boolean; nominated?: boolean;
  };
  const entries: CandidateStat[] = [];
  report.forEach(stat => entries.push(stat));
  const selectedIds = entries.filter(s => s.type === 'transport' && s.selectedCandidatePairId)
    .map(s => s.selectedCandidatePairId);
  const pairs = selectedIds.length
    ? entries.filter(s => s.type === 'candidate-pair' && selectedIds.includes(s.id))
    : entries.filter(s => s.type === 'candidate-pair' && s.state === 'succeeded' && (s.selected || s.nominated));
  if (pairs.length !== 1) return null;
  const local = report.get(pairs[0].localCandidateId ?? '');
  const remote = report.get(pairs[0].remoteCandidateId ?? '');
  if (local?.candidateType === 'relay' || remote?.candidateType === 'relay') return 'relay';
  const directTypes = ['host', 'srflx', 'prflx'];
  return directTypes.includes(local?.candidateType) && directTypes.includes(remote?.candidateType) ? 'direct' : null;
}

interface Events {
  candidate(candidate: RTCIceCandidateInit): void;
  channel(channel: RTCDataChannel): void;
  failed(): void;
}

/** Owns the RTCPeerConnection, candidate queue, and stale negotiation guards. */
export class WebRtcPeer {
  private peer: RTCPeerConnection | null = null;
  private candidates: RTCIceCandidateInit[] = [];
  private disconnectedTimer: ReturnType<typeof setTimeout> | null = null;
  private pathTimer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly events: Events) {}

  get maxMessageSize() { return this.peer?.sctp?.maxMessageSize; }

  get hasPeer() { return this.peer !== null; }

  private create(turnServers: RTCIceServer[]) {
    this.clearDisconnectedTimer();
    this.stopPathMonitoring();
    const previous = this.peer;
    this.peer = null;
    if (previous) this.candidates = [];
    previous?.close();
    let pc: RTCPeerConnection;
    try {
      pc = new RTCPeerConnection({ iceServers: [...ICE_SERVERS, ...turnServers], iceTransportPolicy: 'all' });
    } catch (error) {
      if (turnServers.length === 0) throw error;
      // A browser might reject a supported TURN URL/transport combination.
      // Preserve direct ICE rather than losing an otherwise viable connection.
      pc = new RTCPeerConnection({ iceServers: ICE_SERVERS, iceTransportPolicy: 'all' });
    }
    this.peer = pc;
    pc.onicecandidate = e => {
      if (this.peer === pc && e.candidate) this.events.candidate(e.candidate.toJSON());
    };
    pc.ondatachannel = e => {
      if (this.peer === pc) this.events.channel(e.channel);
      else e.channel.close();
    };
    let reported = false;
    const disconnected = () => pc.connectionState === 'disconnected' || pc.iceConnectionState === 'disconnected';
    const fail = () => {
      if (this.peer !== pc || reported) return;
      reported = true;
      this.clearDisconnectedTimer();
      this.events.failed();
    };
    const stateChanged = () => {
      if (this.peer !== pc || reported) return;
      if (pc.connectionState === 'failed' || pc.iceConnectionState === 'failed'
          || pc.connectionState === 'closed' || pc.iceConnectionState === 'closed') { fail(); return; }
      if (!disconnected()) { this.clearDisconnectedTimer(); return; }
      // A short drop may recover without recreating the data channel. A path
      // abandoned by a Wi-Fi/mobile handover must not look connected forever.
      if (this.disconnectedTimer === null) {
        const timer = setTimeout(() => {
          if (this.peer !== pc || this.disconnectedTimer !== timer) return;
          this.disconnectedTimer = null;
          if (disconnected()) fail();
        }, DISCONNECTED_GRACE_MS);
        this.disconnectedTimer = timer;
      }
    };
    pc.onconnectionstatechange = stateChanged;
    pc.oniceconnectionstatechange = stateChanged;
    return pc;
  }

  async offer(turnServers: RTCIceServer[] = []): Promise<RTCSessionDescriptionInit | null> {
    const pc = this.create(turnServers);
    this.events.channel(pc.createDataChannel('fileTransfer'));
    const offer = await pc.createOffer();
    if (this.peer !== pc) return null;
    await pc.setLocalDescription(offer);
    return this.peer === pc ? offer : null;
  }

  async answer(offer: RTCSessionDescriptionInit, turnServers: RTCIceServer[] = []): Promise<RTCSessionDescriptionInit | null> {
    const pc = this.create(turnServers);
    await pc.setRemoteDescription(offer);
    if (this.peer !== pc) return null;
    await this.flush(pc);
    if (this.peer !== pc) return null;
    const answer = await pc.createAnswer();
    if (this.peer !== pc) return null;
    await pc.setLocalDescription(answer);
    return this.peer === pc ? answer : null;
  }

  async acceptAnswer(answer: RTCSessionDescriptionInit) {
    const pc = this.peer;
    if (!pc) return;
    await pc.setRemoteDescription(answer);
    if (this.peer === pc) await this.flush(pc);
  }

  async addCandidate(candidate: RTCIceCandidateInit) {
    const pc = this.peer;
    if (pc?.remoteDescription) await this.acceptCandidate(pc, candidate);
    else {
      if (this.candidates.length >= 100) throw new Error('Too many ICE candidates');
      this.candidates.push(candidate);
    }
  }

  private async flush(pc: RTCPeerConnection) {
    const pending = this.candidates;
    this.candidates = [];
    for (const candidate of pending) {
      if (this.peer !== pc) return;
      await this.acceptCandidate(pc, candidate);
    }
  }

  private async acceptCandidate(pc: RTCPeerConnection, candidate: RTCIceCandidateInit) {
    // A candidate from the previous network/ICE generation can arrive while the
    // replacement offer is being negotiated. Do not let it abort the fresh peer.
    const remote = pc.remoteDescription?.sdp;
    const fragment = candidate.usernameFragment ?? candidate.candidate?.match(/(?:^|\s)ufrag\s+(\S+)/)?.[1];
    const fragments = remote?.match(/(?:^|\n)a=ice-ufrag:[^\r\n]+/g)?.map(line => line.trim().slice('a=ice-ufrag:'.length));
    if (fragment && fragments?.length && !fragments.includes(fragment)) return;
    try { await pc.addIceCandidate(candidate); }
    catch (error) {
      // WebRTC reports mismatched media/ICE generations as OperationError.
      // Other valid candidates can still establish the connection; the existing
      // negotiation deadline handles the case where no route succeeds.
      if ((error as {name?: string})?.name !== 'OperationError') throw error;
    }
  }

  monitorPath(update: (path: ConnectionPath | null) => void) {
    this.stopPathMonitoring();
    const pc = this.peer;
    if (!pc) return;
    let pending = false;
    const check = async () => {
      if (pending || this.peer !== pc) return;
      pending = true;
      try {
        const path = selectedConnectionPath(await pc.getStats());
        if (this.peer === pc && this.pathTimer === timer) update(path);
      } catch { /* Browser may not expose selected-pair statistics. */ }
      finally { pending = false; }
    };
    const timer = setInterval(check, 5_000);
    this.pathTimer = timer;
    void check();
  }

  stopPathMonitoring() {
    if (this.pathTimer !== null) clearInterval(this.pathTimer);
    this.pathTimer = null;
  }

  private clearDisconnectedTimer() {
    if (this.disconnectedTimer !== null) clearTimeout(this.disconnectedTimer);
    this.disconnectedTimer = null;
  }

  close() {
    this.clearDisconnectedTimer();
    this.stopPathMonitoring();
    const pc = this.peer;
    this.peer = null;
    this.candidates = [];
    pc?.close();
  }
}
