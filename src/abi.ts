import { parseAbi } from "viem";

export const IDENTITY_REGISTRY_ABI = parseAbi([
  "event InvestorRegistered(address indexed investor, uint16 indexed jurisdiction, address indexed registrar, uint8 accreditation, uint64 expiresAt, bytes32 identityHash)",
  "event InvestorKycRenewed(address indexed investor, address indexed registrar, uint64 previousExpiresAt, uint64 newExpiresAt, bytes32 newIdentityHash)",
  "event InvestorRevoked(address indexed investor, address indexed revokedBy, string reason)",
  "function isVerified(address investor) view returns (bool)",
  "function getIdentity(address investor) view returns ((bool isVerified, uint16 jurisdiction, uint8 accreditation, uint64 expiresAt, bytes32 identityHash))",
]);

export const RWA_TOKEN_FACTORY_ABI = parseAbi([
  "event OfferingDeployed(bytes32 indexed assetId, address indexed tokenAddress, address indexed admin, string name, string symbol, uint256 maxSupply, uint8 minAccreditation, string offeringDocumentURI)",
  "event DefaultRegistryUpdated(address indexed previousRegistry, address indexed newRegistry, address indexed updatedBy)",
  "function getAllOfferings() view returns (address[])",
]);

export const RWA_SECURITY_TOKEN_ABI = parseAbi([
  "event Transfer(address indexed from, address indexed to, uint256 value)",
  "event TokensIssued(address indexed to, uint256 amount, address indexed issuer)",
  "event TokensRedeemed(address indexed from, uint256 amount, address indexed issuer)",
  "event AccountFreezeUpdated(address indexed account, bool frozen, address indexed complianceOfficer)",
  "event JurisdictionRestrictionUpdated(uint16 indexed jurisdiction, bool blocked, address indexed complianceOfficer)",
  "event ForcedTransferExecuted(address indexed from, address indexed to, uint256 amount, address indexed complianceOfficer, string reason)",
  "event SnapshotCreated(uint256 indexed snapshotId, address indexed createdBy)",
  "function canHoldTokens(address account) view returns (bool)",
  "function isFrozen(address account) view returns (bool)",
  "function totalSupply() view returns (uint256)",
  "function MAX_SUPPLY() view returns (uint256)",
]);
