export const ACCREDITATION_LABELS = [
  "NONE",
  "RETAIL",
  "ACCREDITED",
  "INSTITUTIONAL",
  "QUALIFIED_PURCHASER",
] as const;

export type AccreditationLabel = (typeof ACCREDITATION_LABELS)[number];

export interface IndexerCursor {
  lastIndexedBlock: bigint;
  lastIndexedBlockHash: string;
}

export interface OfferingRecord {
  assetId: string;
  tokenAddress: string;
  adminAddress: string;
  name: string;
  symbol: string;
  maxSupply: string;
  minAccreditation: number;
  minAccreditationLabel: AccreditationLabel;
  offeringDocumentURI: string;
  deployedBlock: number;
  deployedTxHash: string;
}

export interface InvestorRecord {
  walletAddress: string;
  isVerified: boolean;
  jurisdiction: number;
  accreditation: number;
  accreditationLabel: AccreditationLabel;
  expiresAt: number;
  identityHash: string;
  updatedBlock: number;
}

export interface CapTableEntry {
  holderAddress: string;
  balance: string;
  ownershipBps: number;
  isFrozen: boolean;
  isVerified: boolean;
  jurisdiction: number;
}

export interface CapTableResponse {
  offering: OfferingRecord;
  totalSupply: string;
  remainingSupplyCap: string;
  holderCount: number;
  holders: CapTableEntry[];
}

export interface AuditEventRecord {
  blockNumber: number;
  blockHash: string;
  txHash: string;
  logIndex: number;
  contractAddress: string;
  eventType: string;
  payload: Record<string, string | number | boolean>;
}

export interface EligibilityResponse {
  walletAddress: string;
  tokenAddress?: string;
  indexedInvestor: InvestorRecord | null;
  isFrozenOnToken: boolean | null;
  onChainVerified: boolean | null;
  onChainCanHoldToken: boolean | null;
  eligible: boolean;
  reasons: string[];
}

export function accreditationLabel(level: number): AccreditationLabel {
  return ACCREDITATION_LABELS[level] ?? "NONE";
}
