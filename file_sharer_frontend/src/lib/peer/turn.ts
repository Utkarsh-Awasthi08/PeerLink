/** A defense-in-depth check before passing temporary ICE credentials to browser APIs. */
export function parseTurnServers(payload: unknown): RTCIceServer[] {
  if (!Array.isArray(payload) || payload.length === 0 || payload.length > 4) return [];
  const servers: RTCIceServer[] = [];
  let hasTurn = false;
  for (const entry of payload) {
    if (!entry || !Array.isArray(entry.urls) || !entry.urls.length || entry.urls.length > 12) return [];
    const urls: string[] = entry.urls;
    const stun = urls.every(url => typeof url === 'string' && /^stun:stun\.cloudflare\.com:(3478|443)$/.test(url));
    const turn = urls.every(url => typeof url === 'string' &&
      /^(turn:turn\.cloudflare\.com:(3478|443|80)\?transport=(udp|tcp)|turns:turn\.cloudflare\.com:(5349|443)\?transport=tcp)$/.test(url));
    if (stun) servers.push({ urls });
    else if (turn && typeof entry.username === 'string' && entry.username.trim() && entry.username.length <= 256
      && typeof entry.credential === 'string' && entry.credential.trim() && entry.credential.length <= 512) {
      servers.push({ urls, username: entry.username, credential: entry.credential });
      hasTurn = true;
    } else return [];
  }
  return hasTurn ? servers : [];
}
