const ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
];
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
  private pathTimer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly events: Events) {}

  get maxMessageSize() { return this.peer?.sctp?.maxMessageSize; }

  get hasPeer() { return this.peer !== null; }

  private create(turnServers: RTCIceServer[]) {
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
    pc.onconnectionstatechange = () => {
      if (this.peer === pc && pc.connectionState === 'failed') this.events.failed();
    };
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
    if (pc?.remoteDescription) await pc.addIceCandidate(candidate);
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
      await pc.addIceCandidate(candidate);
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

  close() {
    this.stopPathMonitoring();
    const pc = this.peer;
    this.peer = null;
    this.candidates = [];
    pc?.close();
  }
}
