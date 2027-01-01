import type { Metadata } from 'next';
import Link from 'next/link';
import {
  FiZap, FiLock, FiShare2, FiCode, FiArrowRight,
} from 'react-icons/fi';

export const metadata: Metadata = {
  title: 'About PeerLink — The Story Behind the Build',
  description: 'Learn how PeerLink uses WebRTC across browsers and native apps to share files without uploading them to a cloud file store.',
};

const TIMELINE = [
  {
    icon: '😤',
    phase: 'The Problem',
    title: 'Every option was broken',
    body:
      'Sending a large video to a colleague can mean dealing with attachment limits, account requirements, cloud storage or compression. PeerLink was built as an alternative for sharing original files between devices.',
  },
  {
    icon: '💡',
    phase: 'The Insight',
    title: 'Browsers already had the technology',
    body:
      'WebRTC gives compatible browsers and apps encrypted data channels, which can connect directly when the network allows it. A signaling service helps the two devices negotiate the connection; restrictive networks may need a relay.',
  },
  {
    icon: '🛠️',
    phase: 'The Build',
    title: 'Engineering a verified transfer pipeline',
    body:
      'A Spring Boot signaling server exchanges connection metadata and maintains temporary rooms. WebRTC carries file data in chunks up to 256 KiB with up to 16 in flight, replenishing the window only when the receiver acknowledges committed writes. The receiver checks the size and checksum before saving. OPFS provides local disk staging where supported; limited memory downloads are available for smaller files.',
  },
  {
    icon: '🚀',
    phase: 'The Result',
    title: 'PeerLink — share without boundaries',
    body:
      'Share multiple original files without creating an account or uploading them to cloud storage. Choose individual downloads, resume supported disk transfers after temporary interruptions, and verify the bytes before completion. Browser quotas, disk space and network latency still matter.',
  },
];

const STATS = [
  { value: '1-to-1', label: 'Peers per room' },
  { value: '256 KiB', label: 'Max chunk size' },
  { value: '32 MiB', label: 'Default memory download limit' },
  { value: 'DTLS', label: 'Encrypted transport' },
];

export default function AboutPage() {
  return (
    <div className="min-h-screen bg-[#eef2ff] font-sans">

      {/* ── Hero Strip ─────────────────────────────────────────────────────── */}
      <div className="relative overflow-hidden bg-gradient-to-b from-[#1e3a8a] via-[#1d4ed8] to-[#eef2ff] pt-20 pb-40 px-4 text-center">
        <div className="pointer-events-none absolute -top-20 -left-20 w-96 h-96 rounded-full bg-white/5 blur-3xl" />
        <div className="pointer-events-none absolute bottom-0 right-0 w-80 h-80 rounded-full bg-sky-300/10 blur-3xl" />
        <p className="text-blue-200 text-xs font-semibold tracking-widest uppercase mb-3">
          Our Story
        </p>
        <h1 className="text-4xl sm:text-5xl font-black tracking-tight text-white max-w-2xl mx-auto leading-tight">
          Born from frustration.<br />Built with purpose.
        </h1>
        <p className="mt-5 text-blue-100/85 text-lg max-w-xl mx-auto leading-relaxed">
          PeerLink started as a question: why is sending a file still this hard in {new Date().getFullYear()}?
        </p>
      </div>

      {/* ── Stats Strip ────────────────────────────────────────────────────── */}
      <div className="relative z-10 -mt-16 mx-auto max-w-4xl px-4">
        <div className="bg-white rounded-2xl shadow-xl border border-blue-100 grid grid-cols-2 sm:grid-cols-4 divide-x divide-y sm:divide-y-0 divide-gray-100">
          {STATS.map(({ value, label }) => (
            <div key={label} className="flex flex-col items-center justify-center p-6 text-center">
              <span className="text-2xl sm:text-3xl font-black text-blue-700 tabular-nums">{value}</span>
              <span className="mt-1 text-xs text-gray-500 font-medium leading-snug">{label}</span>
            </div>
          ))}
        </div>
      </div>

      {/* ── Timeline ───────────────────────────────────────────────────────── */}
      <div className="mx-auto max-w-3xl px-4 sm:px-6 pt-20 pb-8">
        <div className="relative">
          {/* Vertical line */}
          <div className="absolute left-7 top-0 bottom-0 w-0.5 bg-gradient-to-b from-blue-300 via-indigo-300 to-transparent hidden sm:block" />

          <div className="space-y-12">
            {TIMELINE.map((item, i) => (
              <div key={i} className="relative flex gap-6 sm:gap-8">
                {/* Circle on timeline */}
                <div className="flex-shrink-0 hidden sm:flex">
                  <div className="w-14 h-14 rounded-2xl bg-gradient-to-br from-blue-600 to-indigo-600 flex items-center justify-center text-2xl shadow-md shadow-blue-200 z-10">
                    {item.icon}
                  </div>
                </div>

                <div className="flex-1 pt-1">
                  <span className="inline-block mb-2 px-3 py-0.5 rounded-full bg-blue-100 text-blue-600 text-xs font-bold tracking-widest uppercase">
                    {item.phase}
                  </span>
                  <h2 className="text-xl sm:text-2xl font-black text-gray-900 mb-3 leading-snug">
                    {item.title}
                  </h2>
                  <p className="text-gray-600 text-base leading-relaxed">
                    {item.body}
                  </p>
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* ── Values Section ─────────────────────────────────────────────────── */}
      <div className="mx-auto max-w-4xl px-4 sm:px-6 py-20">
        <div className="text-center mb-12">
          <p className="text-blue-500 font-semibold text-xs tracking-widest uppercase mb-3">What We Stand For</p>
          <h2 className="text-3xl sm:text-4xl font-black text-gray-900">Built on three principles</h2>
        </div>

        <div className="grid sm:grid-cols-3 gap-6">
          {[
            {
              icon: FiLock,
              gradient: 'from-blue-500 to-indigo-600',
              title: 'Privacy First',
              body: 'The signaling backend does not handle file payloads in the normal transfer path. WebRTC transport is encrypted, but we do not independently verify peer identity. Keep your invite private.',
            },
            {
              icon: FiZap,
              gradient: 'from-indigo-500 to-violet-600',
              title: 'Zero Friction',
              body: 'No sign-up or mandatory installation. Open a browser tab or download a native app, select a file and share a code. The receiver can choose either an app or the website.',
            },
            {
              icon: FiCode,
              gradient: 'from-sky-500 to-blue-600',
              title: 'Open & Honest',
              body: 'The source code is available on GitHub, including signaling and transfer logic. We explain the limits of the current design so you can make an informed choice.',
            },
          ].map(({ icon: Icon, gradient, title, body }) => (
            <div key={title} className="bg-white rounded-2xl p-6 border border-blue-100 shadow-sm hover:shadow-md transition-all duration-200 hover:-translate-y-0.5">
              <div className={`inline-flex p-3 rounded-xl bg-gradient-to-br ${gradient} text-white shadow-sm mb-4`}>
                <Icon className="w-5 h-5" />
              </div>
              <h3 className="text-base font-bold text-gray-900 mb-2">{title}</h3>
              <p className="text-gray-600 text-sm leading-relaxed">{body}</p>
            </div>
          ))}
        </div>
      </div>

      {/* ── CTA ────────────────────────────────────────────────────────────── */}
      <div className="mx-auto max-w-xl px-4 pb-24 text-center">
        <div className="bg-gradient-to-br from-blue-600 to-indigo-700 rounded-3xl p-10 shadow-xl shadow-blue-200">
          <FiShare2 className="w-10 h-10 text-white/80 mx-auto mb-4" />
          <h2 className="text-2xl font-black text-white mb-3">Ready to try it?</h2>
          <p className="text-blue-100 text-sm mb-6 leading-relaxed">
            No account needed. Just drag, drop, and share.
          </p>
          <Link
            href="/#transfer"
            id="about-cta-share"
            className="inline-flex items-center gap-2 px-7 py-3.5 rounded-xl bg-white text-blue-700 font-bold text-sm hover:bg-blue-50 transition-all shadow-sm active:scale-[.98]"
          >
            Start Sharing <FiArrowRight className="w-4 h-4" />
          </Link>
        </div>
      </div>
    </div>
  );
}
