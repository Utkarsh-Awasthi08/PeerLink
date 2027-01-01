import type { Metadata } from 'next';
import Link from 'next/link';
import { FaAndroid, FaApple, FaWindows } from 'react-icons/fa';
import { FiArrowRight, FiDownload, FiExternalLink, FiInfo } from 'react-icons/fi';
import { APPS, CHECKSUM_ASSET, RELEASE_URL, RELEASES_URL, getReleaseAssets } from '@/lib/appDownloads';

export const metadata: Metadata = {
  title: 'Download PeerLink for macOS, Windows and Android',
  description: 'Get the PeerLink native apps for a smoother file-sharing experience outside a browser tab. Find supported platforms and installation instructions.',
  alternates: { canonical: '/downloads' },
};

export const revalidate = 300;
const icons = { macOS: FaApple, Windows: FaWindows, Android: FaAndroid };

export default async function DownloadsPage() {
  const assets = await getReleaseAssets();

  return (
    <div className="min-h-screen bg-[#eef2ff]">
      <section className="bg-gradient-to-b from-[#1e3a8a] to-[#1d4ed8] px-4 pt-16 pb-28 text-center text-white">
        <h1 className="text-4xl sm:text-5xl font-black tracking-tight">Download PeerLink</h1>
        <p className="mx-auto mt-4 max-w-2xl text-lg leading-relaxed text-blue-100">
          Share files with a native app for a smoother experience, especially when transferring large files or switching between windows.
        </p>
        <Link href="/#transfer" className="mt-6 inline-flex items-center gap-2 font-semibold text-white underline underline-offset-4">
          Continue in your browser <FiArrowRight aria-hidden="true" />
        </Link>
      </section>

      <div className="relative mx-auto -mt-16 max-w-6xl px-4 pb-16 sm:px-6">
        <section aria-label="Available apps" className="grid gap-5 md:grid-cols-3">
          {APPS.map(app => {
            const Icon = icons[app.platform];
            const asset = assets?.[app.asset];
            return (
              <article key={app.platform} className="flex flex-col rounded-3xl border border-blue-100 bg-white p-6 shadow-lg">
                <div className="mb-5 flex h-14 w-14 items-center justify-center rounded-2xl bg-blue-50 text-blue-700">
                  <Icon className="h-8 w-8" aria-hidden="true" />
                </div>
                <h2 className="text-2xl font-bold text-gray-900">{app.platform}</h2>
                <p className="mt-2 text-sm font-medium text-gray-700">{app.requirements}</p>
                <p className="mt-4 text-sm text-gray-500">v{app.version} · Public preview</p>
                <p className="mb-5 text-sm text-gray-500">{app.format}{asset ? ` · ${(asset.size / 1024 / 1024).toFixed(1)} MiB` : ''}</p>
                <div className="mt-auto">
                  {asset ? (
                    <a href={asset.url} className="flex w-full items-center justify-center gap-2 rounded-xl bg-blue-600 px-4 py-3 font-semibold text-white transition-colors hover:bg-blue-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600">
                      <FiDownload aria-hidden="true" /> Download for {app.platform}
                    </a>
                  ) : (
                    <p className="rounded-xl bg-gray-100 px-4 py-3 text-center text-sm font-semibold text-gray-600">Download not available yet</p>
                  )}
                  <p className="mt-4 text-sm leading-relaxed text-gray-600">{app.instructions}</p>
                </div>
              </article>
            );
          })}
        </section>

        <section className="mt-6 rounded-2xl border border-blue-200 bg-white p-5 sm:p-6" aria-label="Release information">
          <div className="flex items-start gap-3">
            <FiInfo className="mt-1 h-5 w-5 shrink-0 text-blue-700" aria-hidden="true" />
            <div className="min-w-0">
              <h2 className="font-bold text-gray-900">Before you install</h2>
              <p className="mt-2 text-sm leading-relaxed text-gray-600">
                These are early public preview builds, not store-distributed or fully production-signed releases. Only download from this official release. Do not disable your device&apos;s security protections to install an app.
              </p>
              <p className="mt-2 text-sm leading-relaxed text-gray-600">
                Native apps are not subject to browser-tab throttling, but operating system power policies, device sleep and network conditions can still slow or interrupt a transfer. An internet connection is currently required to establish a session.
              </p>
              {!assets && <p role="status" className="mt-3 text-sm font-medium text-gray-700">The complete release is not available to the website right now. You can check the official releases page or use the browser version.</p>}
              <div className="mt-4 flex flex-wrap items-center gap-x-6 gap-y-3 text-sm font-semibold">
                <a href={assets ? RELEASE_URL : RELEASES_URL} className="inline-flex items-center gap-1 text-blue-700 hover:underline">
                  Official GitHub releases <FiExternalLink aria-hidden="true" />
                </a>
                {assets && <a href={assets[CHECKSUM_ASSET].url} className="inline-flex items-center gap-1 text-blue-700 hover:underline">
                  <FiDownload aria-hidden="true" /> SHA-256 checksums
                </a>}
              </div>
            </div>
          </div>
        </section>

        <section className="mt-12 text-center">
          <h2 className="text-2xl font-bold text-gray-900">Choose how you share</h2>
          <p className="mx-auto mt-3 max-w-xl text-gray-600">Apps and the website work together. Share an invite code or link with your receiver; they can choose the platform that works for them.</p>
          <Link href="/#transfer" className="mt-5 inline-flex items-center gap-2 rounded-xl border border-blue-200 bg-white px-5 py-3 font-semibold text-blue-700 hover:bg-blue-50">
            Use PeerLink on the web <FiArrowRight aria-hidden="true" />
          </Link>
        </section>
      </div>
    </div>
  );
}
