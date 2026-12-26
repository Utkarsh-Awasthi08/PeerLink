export const OPT_IN_RAM_LIMIT:number;
export class StorageUnavailableError extends Error {
  constructor(operation:string,cause:unknown);
  operation:string;originalName:string;detail:string;
}
export function canOfferMemoryDownload(size:number):boolean;
