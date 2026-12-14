import type {
  AuditEventRecord,
  CapTableResponse,
  IndexerCursor,
  InvestorRecord,
  OfferingRecord,
} from "../types.js";

export interface ComplianceStore {
  getCursor(): Promise<IndexerCursor | null>;
  setCursor(cursor: IndexerCursor): Promise<void>;

  /**
   * Appends an event idempotently keyed by (txHash, logIndex).
   * Returns false if the event was already ingested (duplicate retry).
   */
  recordEvent(event: AuditEventRecord): Promise<boolean>;

  /**
   * Rolls back all indexed state at or above `fromBlock` (used on EVM chain reorg).
   */
  rollbackFromBlock(fromBlock: number): Promise<void>;

  getOfferings(): Promise<OfferingRecord[]>;
  getOfferingByAssetId(assetId: string): Promise<OfferingRecord | null>;
  getOfferingByTokenAddress(tokenAddress: string): Promise<OfferingRecord | null>;
  getInvestor(walletAddress: string): Promise<InvestorRecord | null>;
  isFrozen(tokenAddress: string, walletAddress: string): Promise<boolean>;
  getCapTable(assetId: string): Promise<CapTableResponse | null>;
  getAuditTrail(opts?: {
    limit?: number;
    eventType?: string;
    contractAddress?: string;
  }): Promise<AuditEventRecord[]>;
}
