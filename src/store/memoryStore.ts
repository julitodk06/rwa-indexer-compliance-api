import {
  accreditationLabel,
  type AuditEventRecord,
  type CapTableEntry,
  type CapTableResponse,
  type IndexerCursor,
  type InvestorRecord,
  type OfferingRecord,
} from "../types.js";
import type { ComplianceStore } from "./store.js";

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

function normalizeAddress(addr: string): string {
  return addr.toLowerCase();
}

function eventKey(txHash: string, logIndex: number): string {
  return `${txHash.toLowerCase()}:${logIndex}`;
}

/**
 * Deterministic in-memory compliance store backed by an append-only event log.
 * Reorg rollbacks prune events >= `fromBlock` and deterministically rebuild materialized
 * projections (offerings, investors, balances, freeze flags) from remaining events.
 */
export class InMemoryComplianceStore implements ComplianceStore {
  private cursor: IndexerCursor | null = null;
  private events: AuditEventRecord[] = [];
  private seenKeys = new Set<string>();

  private offeringsByAssetId = new Map<string, OfferingRecord>();
  private offeringsByToken = new Map<string, OfferingRecord>();
  private investors = new Map<string, InvestorRecord>();
  private balances = new Map<string, Map<string, bigint>>();
  private frozen = new Map<string, Set<string>>();

  async getCursor(): Promise<IndexerCursor | null> {
    return this.cursor;
  }

  async setCursor(cursor: IndexerCursor): Promise<void> {
    this.cursor = cursor;
  }

  async recordEvent(event: AuditEventRecord): Promise<boolean> {
    const key = eventKey(event.txHash, event.logIndex);
    if (this.seenKeys.has(key)) {
      return false;
    }

    const normalized: AuditEventRecord = {
      ...event,
      txHash: event.txHash.toLowerCase(),
      blockHash: event.blockHash.toLowerCase(),
      contractAddress: normalizeAddress(event.contractAddress),
    };

    this.seenKeys.add(key);
    this.events.push(normalized);
    this.applyProjection(normalized);
    return true;
  }

  async rollbackFromBlock(fromBlock: number): Promise<void> {
    this.events = this.events.filter((ev) => ev.blockNumber < fromBlock);
    this.seenKeys = new Set(this.events.map((ev) => eventKey(ev.txHash, ev.logIndex)));

    this.offeringsByAssetId.clear();
    this.offeringsByToken.clear();
    this.investors.clear();
    this.balances.clear();
    this.frozen.clear();

    for (const ev of this.events) {
      this.applyProjection(ev);
    }

    const last = this.events.at(-1);
    if (last) {
      this.cursor = {
        lastIndexedBlock: BigInt(last.blockNumber),
        lastIndexedBlockHash: last.blockHash,
      };
    } else {
      this.cursor = null;
    }
  }

  async getOfferings(): Promise<OfferingRecord[]> {
    return [...this.offeringsByAssetId.values()].sort(
      (a, b) => a.deployedBlock - b.deployedBlock,
    );
  }

  async getOfferingByAssetId(assetId: string): Promise<OfferingRecord | null> {
    return this.offeringsByAssetId.get(assetId.toLowerCase()) ?? null;
  }

  async getOfferingByTokenAddress(tokenAddress: string): Promise<OfferingRecord | null> {
    return this.offeringsByToken.get(normalizeAddress(tokenAddress)) ?? null;
  }

  async getInvestor(walletAddress: string): Promise<InvestorRecord | null> {
    return this.investors.get(normalizeAddress(walletAddress)) ?? null;
  }

  async isFrozen(tokenAddress: string, walletAddress: string): Promise<boolean> {
    return this.frozen.get(normalizeAddress(tokenAddress))?.has(normalizeAddress(walletAddress)) ?? false;
  }

  async getCapTable(assetId: string): Promise<CapTableResponse | null> {
    const offering = this.offeringsByAssetId.get(assetId.toLowerCase());
    if (!offering) return null;

    const tokenAddr = normalizeAddress(offering.tokenAddress);
    const tokenBalances = this.balances.get(tokenAddr) ?? new Map<string, bigint>();
    const frozenSet = this.frozen.get(tokenAddr) ?? new Set<string>();

    let totalSupply = 0n;
    const positiveEntries: Array<[string, bigint]> = [];
    for (const [holder, bal] of tokenBalances.entries()) {
      if (bal > 0n) {
        totalSupply += bal;
        positiveEntries.push([holder, bal]);
      }
    }

    positiveEntries.sort((a, b) => (b[1] > a[1] ? 1 : b[1] < a[1] ? -1 : a[0].localeCompare(b[0])));

    const holders: CapTableEntry[] = positiveEntries.map(([holder, bal]) => {
      const investor = this.investors.get(holder);
      const ownershipBps =
        totalSupply > 0n ? Number((bal * 10_000n) / totalSupply) : 0;
      return {
        holderAddress: holder,
        balance: bal.toString(),
        ownershipBps,
        isFrozen: frozenSet.has(holder),
        isVerified: investor?.isVerified ?? false,
        jurisdiction: investor?.jurisdiction ?? 0,
      };
    });

    const maxSupply = BigInt(offering.maxSupply);
    const remaining = maxSupply >= totalSupply ? maxSupply - totalSupply : 0n;

    return {
      offering,
      totalSupply: totalSupply.toString(),
      remainingSupplyCap: remaining.toString(),
      holderCount: holders.length,
      holders,
    };
  }

  async getAuditTrail(opts?: {
    limit?: number;
    eventType?: string;
    contractAddress?: string;
  }): Promise<AuditEventRecord[]> {
    const limit = Math.min(Math.max(opts?.limit ?? 50, 1), 500);
    let filtered = this.events;

    if (opts?.eventType) {
      filtered = filtered.filter((ev) => ev.eventType === opts.eventType);
    }
    if (opts?.contractAddress) {
      const target = normalizeAddress(opts.contractAddress);
      filtered = filtered.filter((ev) => ev.contractAddress === target);
    }

    return [...filtered].reverse().slice(0, limit);
  }

  private applyProjection(ev: AuditEventRecord): void {
    const p = ev.payload;

    switch (ev.eventType) {
      case "OfferingDeployed": {
        const assetId = String(p["assetId"] ?? "").toLowerCase();
        const tokenAddress = normalizeAddress(String(p["tokenAddress"] ?? ""));
        const minAcc = Number(p["minAccreditation"] ?? 0);
        const record: OfferingRecord = {
          assetId,
          tokenAddress,
          adminAddress: normalizeAddress(String(p["admin"] ?? "")),
          name: String(p["name"] ?? ""),
          symbol: String(p["symbol"] ?? ""),
          maxSupply: String(p["maxSupply"] ?? "0"),
          minAccreditation: minAcc,
          minAccreditationLabel: accreditationLabel(minAcc),
          offeringDocumentURI: String(p["offeringDocumentURI"] ?? ""),
          deployedBlock: ev.blockNumber,
          deployedTxHash: ev.txHash,
        };
        this.offeringsByAssetId.set(assetId, record);
        this.offeringsByToken.set(tokenAddress, record);
        break;
      }

      case "InvestorRegistered": {
        const wallet = normalizeAddress(String(p["investor"] ?? ""));
        const acc = Number(p["accreditation"] ?? 0);
        this.investors.set(wallet, {
          walletAddress: wallet,
          isVerified: true,
          jurisdiction: Number(p["jurisdiction"] ?? 0),
          accreditation: acc,
          accreditationLabel: accreditationLabel(acc),
          expiresAt: Number(p["expiresAt"] ?? 0),
          identityHash: String(p["identityHash"] ?? ""),
          updatedBlock: ev.blockNumber,
        });
        break;
      }

      case "InvestorKycRenewed": {
        const wallet = normalizeAddress(String(p["investor"] ?? ""));
        const existing = this.investors.get(wallet);
        if (existing) {
          existing.expiresAt = Number(p["newExpiresAt"] ?? existing.expiresAt);
          existing.identityHash = String(p["newIdentityHash"] ?? existing.identityHash);
          existing.updatedBlock = ev.blockNumber;
        }
        break;
      }

      case "InvestorRevoked": {
        const wallet = normalizeAddress(String(p["investor"] ?? ""));
        const existing = this.investors.get(wallet);
        if (existing) {
          existing.isVerified = false;
          existing.expiresAt = 0;
          existing.updatedBlock = ev.blockNumber;
        }
        break;
      }

      case "Transfer": {
        const token = ev.contractAddress;
        const from = normalizeAddress(String(p["from"] ?? ZERO_ADDRESS));
        const to = normalizeAddress(String(p["to"] ?? ZERO_ADDRESS));
        const value = BigInt(String(p["value"] ?? "0"));

        let tokenBalances = this.balances.get(token);
        if (!tokenBalances) {
          tokenBalances = new Map<string, bigint>();
          this.balances.set(token, tokenBalances);
        }

        if (from !== ZERO_ADDRESS) {
          const prevFrom = tokenBalances.get(from) ?? 0n;
          tokenBalances.set(from, prevFrom >= value ? prevFrom - value : 0n);
        }
        if (to !== ZERO_ADDRESS) {
          const prevTo = tokenBalances.get(to) ?? 0n;
          tokenBalances.set(to, prevTo + value);
        }
        break;
      }

      case "AccountFreezeUpdated": {
        const token = ev.contractAddress;
        const account = normalizeAddress(String(p["account"] ?? ""));
        const isFrozen = Boolean(p["frozen"]);
        let frozenSet = this.frozen.get(token);
        if (!frozenSet) {
          frozenSet = new Set<string>();
          this.frozen.set(token, frozenSet);
        }
        if (isFrozen) {
          frozenSet.add(account);
        } else {
          frozenSet.delete(account);
        }
        break;
      }

      default:
        break;
    }
  }
}
