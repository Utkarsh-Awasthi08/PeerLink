import type { Metadata } from 'next';
import Link from 'next/link';
import TransferPath from '@/components/TransferPath';
import {
  FiShield, FiEyeOff, FiServer, FiLock, FiTrash2,
  FiArrowRight, FiAlertCircle,
} from 'react-icons/fi';

export const metadata: Metadata = {
  title: 'Privacy Policy — PeerLink',
  description: "How PeerLink handles signaling metadata, encrypted WebRTC transfers, peer identity and local browser storage.",
};

const SECTIONS = [
  {
    icon: FiEyeOff,
    gradient: 'from-blue-500 to-indigo-600',
    title: 'Connection metadata and service operation',
    paragraphs: [
      'The signaling backend receives room codes, session membership, SDP offers and answers, ICE candidates, heartbeats, temporary TURN credential requests and limited connection-failure reports. ICE metadata can contain network addresses. The normal file-transfer protocol sends file names, sizes and bytes through the WebRTC data channel instead of signaling.',
      'Redis holds temporary room ownership, connection leases and rate-limit counters. IP addresses used for application limits are hashed before being stored in Redis; hashes are not a guarantee of anonymity.',
    ],
  },
  {
    icon: FiServer,
    gradient: 'from-indigo-500 to-violet-600',
    title: 'Server storage and operational logs',
    paragraphs: [
      'PeerLink has no cloud file store or account-based transfer history. Application metrics record aggregate events such as connection counts, room lifecycle, Redis errors and negotiation failures. The signaling application does not add file names, file contents, raw IP addresses, invite codes or SDP/ICE payloads to its operations logs or metric labels.',
      'The hosting and networking providers may retain standard connection or request logs according to their policies. Temporary backend state expires or is released. PeerLink does not include a cross-site behavioral analytics SDK in the current application.',
    ],
  },
  {
    icon: FiLock,
    gradient: 'from-sky-500 to-blue-600',
    title: 'Transport encryption and peer identity',
    paragraphs: [
      'WebRTC data channels use DTLS encryption to protect file data in transit. The exact negotiated version and cipher depend on the browsers. Production signaling requires WSS, which protects signaling traffic in transit to the signaling server.',
      'Browsers verify the certificate fingerprints exchanged through signaling. PeerLink does not independently verify who owns the remote browser or authenticate its fingerprint through a separate trusted channel. A compromised signaling service or a shared invite could undermine the identity of the peer. Verify your intended recipient separately and keep the invite private.',
      'Transfer size and checksum verification check that the received bytes match the sender-announced data. They do not establish the identity or trustworthiness of the sender, and are not a malware scan.',
    ],
  },
  {
    icon: FiShield,
    gradient: 'from-violet-500 to-indigo-600',
    title: 'What the signaling server does',
    paragraphs: [
      'The Spring Boot backend on Render uses WebSockets to coordinate a room between one sender and one receiver. Room membership and access controls remain active while signaling is connected, including for heartbeats, eviction and reconnects.',
    ],
    steps: [
      { step: '1', text: 'The sender registers a random invite code.' },
      { step: '2', text: 'The receiver joins; the backend checks membership.' },
      { step: '3', text: 'The browsers exchange connection descriptions and network candidates.' },
      { step: '4', text: 'File data uses the negotiated WebRTC channel. Signaling stays available for connection management.' },
    ],
    afterSteps: 'Redis relays signaling messages through Pub/Sub. File contents are not part of those messages.',
  },
  {
    icon: FiTrash2,
    gradient: 'from-blue-600 to-cyan-500',
    title: 'Local disk storage and memory',
    paragraphs: [
      'When available, browser Origin Private File System (OPFS) stores temporary received bytes on your device. Local storage records the verified offset and checksum for resume. Browser quota, available disk space and permissions apply. Small downloads may instead be buffered in memory, with a default limit of 32 MiB and an explicit option up to 64 MiB if disk storage cannot open.',
      'Failed or interrupted downloads may leave local partials so the same transfer can resume; checkpoints older than 24 hours are not resumed automatically. Explicit cancellation attempts to delete the active partial. After verification, PeerLink requests a native browser download or exports to a selected folder, and attempts to remove staging files. Cleanup can fail or be interrupted, so data may remain until you clear site storage. Clearing site storage removes saved partials; it does not delete files already exported to your device.',
    ],
  },
  {
    icon: FiAlertCircle,
    gradient: 'from-amber-500 to-orange-500',
    title: 'STUN, Cloudflare TURN and network privacy',
    paragraphs: [
      'PeerLink uses public STUN servers to discover possible network paths. The servers, signaling service and connected peer may learn network address and connection information. When configured, Cloudflare Realtime TURN issues temporary connection credentials and can carry encrypted WebRTC packets if a direct connection is unavailable. Cloudflare may observe network and traffic metadata. The signaling backend does not send file names or file contents to the credential API.',
      'PeerLink is not an anonymity service. Network providers and hosting infrastructure may observe traffic metadata, and the receiver can keep or redistribute any file you send.',
    ],
  },
];

export default function PrivacyPage() {
  return (
    <div className="min-h-screen bg-[#eef2ff] font-sans">

      {/* ── Hero Strip ─────────────────────────────────────────────────────── */}
      <div className="relative overflow-hidden bg-gradient-to-b from-[#1e3a8a] via-[#1d4ed8] to-[#eef2ff] pt-20 pb-40 px-4 text-center">
        <div className="pointer-events-none absolute -top-20 -left-20 w-96 h-96 rounded-full bg-white/5 blur-3xl" />
        <div className="pointer-events-none absolute bottom-0 right-0 w-80 h-80 rounded-full bg-sky-300/10 blur-3xl" />
        <p className="text-blue-200 text-xs font-semibold tracking-widest uppercase mb-3">
          Your data, your rules
        </p>
        <h1 className="text-4xl sm:text-5xl font-black tracking-tight text-white max-w-xl mx-auto leading-tight">
          We built PeerLink so we&apos;d never need to see your files.
        </h1>
        <p className="mt-5 text-blue-100/85 text-lg max-w-lg mx-auto leading-relaxed">
          Privacy isn&apos;t a policy checkbox for us — it&apos;s a design constraint.
        </p>
        <p className="mt-2 text-blue-200/60 text-xs">
          Last updated: December 2026
        </p>
      </div>

      {/* ── TL;DR Card ─────────────────────────────────────────────────────── */}
      <div className="relative z-10 -mt-16 mx-auto max-w-3xl px-4 sm:px-6">
        <div className="bg-white rounded-2xl shadow-xl border border-emerald-100 p-6 sm:p-8">
          <div className="flex items-start gap-4">
            <div className="flex-shrink-0 p-3 rounded-xl bg-emerald-100">
              <FiShield className="w-6 h-6 text-emerald-600" />
            </div>
            <div>
              <h2 className="text-lg font-black text-gray-900 mb-2">Privacy at a glance</h2>
              <ul className="space-y-1.5 text-sm text-gray-700 leading-relaxed">
                <li className="flex items-start gap-2">
                  <span className="text-emerald-500 font-bold mt-0.5">✓</span>
                  <span>File payloads travel through encrypted WebRTC, not the normal signaling backend. A configured relay may carry encrypted traffic.</span>
                </li>
                <li className="flex items-start gap-2">
                  <span className="text-emerald-500 font-bold mt-0.5">✓</span>
                  <span>The service keeps temporary room and connection metadata, abuse counters and aggregate operational metrics; local partials may remain on your device.</span>
                </li>
                <li className="flex items-start gap-2">
                  <span className="text-emerald-500 font-bold mt-0.5">✓</span>
                  <span>Transport is encrypted, but peer identity is not independently verified. Keep invites private and verify your intended recipient.</span>
                </li>
              </ul>
            </div>
          </div>
        </div>
      </div>

      {/* ── P2P Diagram ────────────────────────────────────────────────────── */}
      <div className="mx-auto max-w-3xl px-4 sm:px-6 pt-8">
        <div className="bg-white rounded-2xl border border-blue-100 shadow-sm overflow-hidden">
          <div className="px-6 pt-6 pb-2 text-center">
            <p className="text-blue-500 font-semibold text-xs tracking-widest uppercase mb-1">Architecture</p>
            <h2 className="text-lg font-black text-gray-900">See the difference at a glance</h2>
            <p className="text-gray-500 text-sm mt-1">
              The normal signaling path exchanges connection metadata, not file bytes.
            </p>
          </div>
          <div className="px-4 pb-5 pt-3">
            <TransferPath />
          </div>
        </div>
      </div>

      {/* ── Sections ───────────────────────────────────────────────────────── */}
      <div className="mx-auto max-w-3xl px-4 sm:px-6 pt-8 pb-24 space-y-6">
        {SECTIONS.map((section, i) => {
          const Icon = section.icon;
          return (
            <div key={i} className="bg-white rounded-2xl border border-blue-100 shadow-sm p-6 sm:p-8">
              <div className="flex items-center gap-4 mb-5">
                <div className={`flex-shrink-0 p-3 rounded-xl bg-gradient-to-br ${section.gradient} text-white shadow-sm`}>
                  <Icon className="w-5 h-5" />
                </div>
                <h2 className="text-lg sm:text-xl font-black text-gray-900 leading-snug">{section.title}</h2>
              </div>

              <div className="space-y-4 text-sm text-gray-600 leading-relaxed">
                {section.paragraphs.map((p, j) => (
                  <p key={j}>{p}</p>
                ))}

                {section.steps && (
                  <ol className="space-y-3 mt-2">
                    {section.steps.map((s, j) => (
                      <li key={j} className="flex items-start gap-3">
                        <span className="flex-shrink-0 w-6 h-6 rounded-full bg-blue-100 text-blue-700 text-xs font-bold flex items-center justify-center mt-0.5">
                          {s.step}
                        </span>
                        <span>{s.text}</span>
                      </li>
                    ))}
                  </ol>
                )}

                {section.afterSteps && (
                  <p>{section.afterSteps}</p>
                )}
              </div>
            </div>
          );
        })}

        {/* Contact */}
        <div className="bg-gradient-to-br from-blue-50 to-indigo-50 rounded-2xl border border-blue-100 p-6 sm:p-8 text-center">
          <h2 className="text-lg font-black text-gray-900 mb-2">Questions or concerns?</h2>
          <p className="text-sm text-gray-600 leading-relaxed mb-5">
            If you believe PeerLink has handled your data incorrectly, or if you have questions about this policy, please open an issue on GitHub. Do not include private invite codes or sensitive file information in a public issue.
          </p>
          <div className="flex flex-wrap gap-3 justify-center">
            <a
              href="https://github.com/Utkarsh-Awasthi08/PeerLink/issues"
              target="_blank"
              rel="noopener noreferrer"
              id="privacy-github-issues"
              className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl border border-blue-200 bg-white text-blue-700 font-semibold text-sm hover:bg-blue-50 transition-colors shadow-sm"
            >
              Open a GitHub Issue
            </a>
            <Link
              href="/#transfer"
              id="privacy-cta-share"
              className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-gradient-to-r from-blue-600 to-indigo-600 text-white font-semibold text-sm hover:from-blue-700 hover:to-indigo-700 transition-all shadow-sm active:scale-[.98]"
            >
              Start Sharing <FiArrowRight className="w-4 h-4" />
            </Link>
          </div>
        </div>
      </div>
    </div>
  );
}
