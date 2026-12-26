export const OPT_IN_RAM_LIMIT = 64 * 1024 * 1024;

export class StorageUnavailableError extends Error {
  constructor(operation, cause) {
    const name=typeof cause?.name==='string'?cause.name:'Error';
    const detail=typeof cause?.message==='string'?cause.message:'Storage operation failed';
    super('Browser disk storage is unavailable. Try a regular browser window; private browsing can restrict storage.');
    this.name='StorageUnavailableError';
    this.operation=operation;
    this.originalName=name;
    this.detail=detail;
  }
}
export function canOfferMemoryDownload(size) {
  return Number.isSafeInteger(size) && size >= 0 && size <= OPT_IN_RAM_LIMIT;
}
