const ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
];
if (process.env.NEXT_PUBLIC_TURN_URL) {
  ICE_SERVERS.push({
    urls: process.env.NEXT_PUBLIC_TURN_URL,
    username: process.env.NEXT_PUBLIC_TURN_USERNAME,
    credential: process.env.NEXT_PUBLIC_TURN_CREDENTIAL,
  });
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

  constructor(private readonly events: Events) {}

  get maxMessageSize() { return this.peer?.sctp?.maxMessageSize; }

  get hasPeer() { return this.peer !== null; }

  private create() {
    const previous = this.peer;
    this.peer = null;
    if (previous) this.candidates = [];
    previous?.close();
    const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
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

  async offer(): Promise<RTCSessionDescriptionInit | null> {
    const pc = this.create();
    this.events.channel(pc.createDataChannel('fileTransfer'));
    const offer = await pc.createOffer();
    if (this.peer !== pc) return null;
    await pc.setLocalDescription(offer);
    return this.peer === pc ? offer : null;
  }

  async answer(offer: RTCSessionDescriptionInit): Promise<RTCSessionDescriptionInit | null> {
    const pc = this.create();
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

  close() {
    const pc = this.peer;
    this.peer = null;
    this.candidates = [];
    pc?.close();
  }
}
