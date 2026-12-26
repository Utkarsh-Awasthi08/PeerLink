import type { NextConfig } from 'next';
import { PHASE_PRODUCTION_BUILD } from 'next/constants';
import { signalingUrl, appUrl } from './src/lib/publicConfig';

export default function config(phase: string): NextConfig {
  if (phase === PHASE_PRODUCTION_BUILD) {
    // Public environment variables are embedded at build time. Fail the build
    // rather than ship a browser bundle that tries to connect to localhost.
    try {
      signalingUrl(true);
      appUrl(true);
    } catch {
      throw new Error('Set NEXT_PUBLIC_WS_URL to the production wss://.../signaling endpoint and NEXT_PUBLIC_APP_URL to an HTTPS origin before building.');
    }
  }
  return {
    reactStrictMode: true,
    // Files travel over WebRTC, not through Next.js upload/download proxy routes.
    async headers() {
      return [{
        source: '/d/:code',
        headers: [
          { key: 'Referrer-Policy', value: 'no-referrer' },
          { key: 'X-Robots-Tag', value: 'noindex, nofollow' },
        ],
      }];
    },
  };
}
