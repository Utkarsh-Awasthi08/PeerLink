// 16 cryptographically random bytes = 128 bits of entropy.
export const ROOM_CODE_LENGTH = 32;

export function generateCode(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)),
    (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function isRoomCode(code: string): boolean {
  return /^[a-f0-9]{32}$/.test(code);
}
