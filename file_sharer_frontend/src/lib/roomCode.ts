// Crockford Base32: 10 independent symbols = 50 bits of secure randomness.
// Excludes i/l/o/u to make copied or dictated invites easier to distinguish.
export const ROOM_CODE_LENGTH = 10;
const ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';

export function generateCode(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(ROOM_CODE_LENGTH)),
    byte => ALPHABET[byte & 31]).join('');
}

export function isRoomCode(code: string): boolean {
  return /^[0123456789abcdefghjkmnpqrstvwxyz]{10}$/.test(code);
}

// Transfer IDs stay long and independent of the human-facing invite code.
export function generateTransferId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)),
    byte => byte.toString(16).padStart(2, '0')).join('');
}
