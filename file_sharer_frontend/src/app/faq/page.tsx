'use client';

import { useState } from 'react';
import Link from 'next/link';
import TransferPath from '@/components/TransferPath';
import { FiChevronDown, FiArrowRight } from 'react-icons/fi';

const FAQS = [
  {
    q: 'Why peer-to-peer instead of uploading to a cloud server?',
    a: `PeerLink does not upload file payloads to its signaling backend. WebRTC sends files between devices, directly where the networks allow it. A configured TURN relay can forward encrypted traffic when direct connections are unavailable. Both devices must stay available for the transfer; this is not permanent cloud storage.`,
  },
  {
    q: 'Why is the transfer speed lower than my internet speed?',
    a: `The sender can keep up to 16 chunks (4 MiB with 256 KiB chunks) in flight and sends more as the receiver acknowledges each committed chunk. Connections with smaller WebRTC message limits automatically use smaller chunks. Network latency, encryption, browser buffers, disk speed, source checksum calculation and final verification all affect throughput. A local network may reduce latency, but there is no guaranteed speed. Cloudflare TURN can relay encrypted traffic when direct connections fail. Relay speed depends on both devices and their paths to the relay; no network is guaranteed to connect.`,
  },
  {
    q: 'Is there a maximum file size?',
    a: `There is no separate fixed disk-file size limit imposed by PeerLink, but available browser quota, free disk space, memory and timeouts limit what can be transferred. OPFS stages the file locally and verifies its bytes before export, so the device may need space for both the staged and downloaded copies. Without OPFS, the default in-memory limit is 32 MiB per file. If disk storage cannot open, files up to 64 MiB may offer an explicit memory download option; memory downloads cannot resume after interruption. Large files require working disk storage.`,
  },
  {
    q: 'How do I send an entire folder?',
    a: `Choose **Select Folder** in a browser that supports folder selection. The files appear individually in the manifest using their file names; the original directory hierarchy is not recreated. Duplicate destination names must be renamed. A manifest is limited to 2,000 entries and 30,000 serialized characters, so the effective maximum can be lower. The receiver can choose files individually or use Download All.`,
  },
  {
    q: 'Are files stored on your servers?',
    a: `The signaling backend handles room membership, SDP/ICE connection metadata, heartbeats, rate limits and aggregate operational metrics. It does not receive file payloads or file names in the normal transfer protocol. Redis retains temporary room and rate-limit state. The receiver may keep staged bytes and checkpoint metadata in local browser storage; the saved file remains on their device.`,
  },
  {
    q: 'Do I need an account or install anything?',
    a: `No account, app or browser extension is required to use the website. Open PeerLink, select files and share the private 10-character invite. Either party can use a compatible browser or the macOS, Windows or Android preview app. Working storage is required for large downloads. Anyone with the invite may attempt to join the room, so share it only with your intended receiver.`,
  },
  {
    q: 'Should I use the website or download the app?',
    a: `The website is convenient for quick sharing without installation. For larger files or frequent window switching, try the native app from Downloads. Native transfer work runs outside browser tabs, but device sleep, operating system power policies and network conditions can still affect throughput. Apps and browsers can transfer files to one another. Offline transfer is not available yet.`,
  },
  {
    q: 'What happens if one device loses connection mid-transfer?',
    a: `PeerLink makes up to four automatic reconnect attempts, with 1, 2, 4 and 8-second delays. A verified disk checkpoint may let the same file resume while the sender keeps its original tab and source files open. Memory downloads cannot resume. Explicit cancellation or a sender kick stops automatic recovery and discards the active partial where possible. If storage is unavailable, a checkpoint has expired or the original sender tab was closed, start again.`,
  },
  {
    q: 'How does encryption protect my transfer?',
    a: `WebRTC data channels use encrypted DTLS transport; the exact protocol version depends on the browsers. Production signaling uses WSS. PeerLink does not independently authenticate the person at the other end or verify peer fingerprints outside signaling. A compromised signaling service or an unintended recipient with your invite could undermine peer identity. Share invites only with people you trust and verify their identity separately before sending sensitive material. Encryption does not make a received file safe to open.`,
  },
  {
    q: 'What browsers are supported?',
    a: `Use a recent version of Chrome, Edge, Firefox or Safari with WebRTC. Storage support differs by browser, device, permissions and browsing mode. Some Chromium browsers offer folder selection; OPFS is used for disk staging where available. Private windows may restrict disk storage. If a transfer fails, try a regular window, check storage permissions and free space, or try another supported browser. Specific browser versions and very large files have not been exhaustively tested.`,
  },
  {
    q: 'Can multiple people receive the same file simultaneously?',
    a: `Each room supports one sender and one receiver. Separate tabs and invite codes can create separate sessions, subject to shared backend connection and rate limits, network bandwidth and device resources. A room is not a group file-sharing session.`,
  },
];

function FAQItem({ q, a, index }: { q: string; a: string; index: number }) {
  const [open, setOpen] = useState(false);

  // Render basic markdown-like bold (**text**) in answers
  const renderAnswer = (text: string) => {
    return text.split('\n').map((line, i) => {
      const parts = line.split(/\*\*(.*?)\*\*/g);
      return (
        <span key={i} className="block mb-1 last:mb-0">
          {parts.map((part, j) =>
            j % 2 === 1 ? <strong key={j} className="font-semibold text-gray-800">{part}</strong> : part
          )}
        </span>
      );
    });
  };

  const showDiagram = index === 0;

  return (
    <div className="border border-blue-100 rounded-2xl overflow-hidden bg-white shadow-sm hover:shadow-md transition-shadow duration-200">
      <button
        id={`faq-item-${index}`}
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        aria-controls={`faq-panel-${index}`}
        className="w-full flex items-center justify-between gap-4 px-6 py-5 text-left"
      >
        <span className="text-sm sm:text-base font-semibold text-gray-800 leading-snug">{q}</span>
        <FiChevronDown aria-hidden="true"
          className={`w-5 h-5 text-blue-500 flex-shrink-0 transition-transform duration-300 ${open ? 'rotate-180' : ''}`}
        />
      </button>

      <div
        id={`faq-panel-${index}`} hidden={!open}
      >
        <div className="px-6 pb-6 pt-0 text-sm text-gray-600 leading-relaxed border-t border-blue-50 space-y-0">
          <div className="pt-4">{renderAnswer(a)}</div>
          {showDiagram && (
            <div className="mt-5">
              <TransferPath />
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export default function FAQPage() {
  return (
    <div className="min-h-screen bg-[#eef2ff] font-sans">

      {/* ── Hero Strip ─────────────────────────────────────────────────────── */}
      <div className="relative overflow-hidden bg-gradient-to-b from-[#1e3a8a] via-[#1d4ed8] to-[#eef2ff] pt-20 pb-40 px-4 text-center">
        <div className="pointer-events-none absolute -top-20 -left-20 w-96 h-96 rounded-full bg-white/5 blur-3xl" />
        <div className="pointer-events-none absolute bottom-0 right-0 w-80 h-80 rounded-full bg-sky-300/10 blur-3xl" />
        <p className="text-blue-200 text-xs font-semibold tracking-widest uppercase mb-3">
          Got questions?
        </p>
        <h1 className="text-4xl sm:text-5xl font-black tracking-tight text-white max-w-xl mx-auto leading-tight">
          Frequently Asked Questions
        </h1>
        <p className="mt-5 text-blue-100/85 text-lg max-w-lg mx-auto leading-relaxed">
          Everything you need to know about how PeerLink works under the hood.
        </p>
      </div>

      {/* ── FAQ Accordion ──────────────────────────────────────────────────── */}
      <div className="relative z-10 -mt-16 mx-auto max-w-3xl px-4 sm:px-6 pb-24">
        <div className="space-y-3">
          {FAQS.map((item, i) => (
            <FAQItem key={i} q={item.q} a={item.a} index={i} />
          ))}
        </div>

        {/* Footer CTA */}
        <div className="mt-12 text-center">
          <p className="text-gray-500 text-sm mb-4">
            Still have a question? Open an issue on GitHub — we read every one.
          </p>
          <div className="flex flex-wrap gap-3 justify-center">
            <a
              href="https://github.com/Utkarsh-Awasthi08/PeerLink"
              target="_blank"
              rel="noopener noreferrer"
              id="faq-github-link"
              className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl border border-blue-200 bg-white text-blue-700 font-semibold text-sm hover:bg-blue-50 transition-colors shadow-sm"
            >
              Open an Issue on GitHub
            </a>
            <Link
              href="/#transfer"
              id="faq-cta-share"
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
