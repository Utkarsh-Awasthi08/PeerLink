const PRODUCTION_APP_URL = 'https://p2p-peer-link.vercel.app';

export function signalingUrl(production = process.env.NODE_ENV === 'production'): string {
  const localPort = !production && typeof window !== 'undefined'
    ? new URLSearchParams(window.location.search).get('port')
    : null;
  const value = localPort && /^\d{1,5}$/.test(localPort)
    ? `ws://localhost:${localPort}/signaling`
    : process.env.NEXT_PUBLIC_WS_URL || (production ? '' : 'ws://localhost:8080/signaling');

  const url = new URL(value);
  if ((production ? url.protocol !== 'wss:' : !['ws:', 'wss:'].includes(url.protocol))
      || url.username || url.password || url.pathname !== '/signaling' || url.search || url.hash) {
    throw new Error('Invalid signaling URL');
  }
  if (production && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error('Production signaling cannot use localhost');
  }
  return url.href;
}

export function appUrl(production = process.env.NODE_ENV === 'production'): string {
  const url = new URL(process.env.NEXT_PUBLIC_APP_URL ||
    (production ? PRODUCTION_APP_URL : window.location.origin));
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash
      || (production && (url.protocol !== 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) {
    throw new Error('Invalid public app origin');
  }
  return url.origin;
}
