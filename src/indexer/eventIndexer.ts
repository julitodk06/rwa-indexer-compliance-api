import {
  decodeEventLog,
  type Address,
  type Log,
  type PublicClient,
} from "viem";
import {
  IDENTITY_REGISTRY_ABI,
  RWA_SECURITY_TOKEN_ABI,
  RWA_TOKEN_FACTORY_ABI,
} from "../abi.js";
import type { ComplianceStore } from "../store/store.js";
import type { AuditEventRecord } from "../types.js";

export interface EventIndexerConfig {
  client: PublicClient;
  store: ComplianceStore;
  identityRegistryAddress: Address;
  tokenFactoryAddress: Address;
  startBlock?: bigint;
  reorgLookbackBlocks?: bigint;
}

export interface SyncResult {
  fromBlock: bigint;
  toBlock: bigint;
  eventsIngested: number;
  reorgDetected: boolean;
}

function serializePayload(args: Record<string, unknown>): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === "bigint") {
      out[k] = v.toString();
    } else if (typeof v === "boolean" || typeof v === "number" || typeof v === "string") {
      out[k] = v;
    } else if (v !== undefined && v !== null) {
      out[k] = String(v);
    }
  }
  return out;
}

/**
 * Deterministic EVM log indexer for `RWATokenFactory`, `IdentityRegistry`, and dynamically
 * discovered `RWASecurityToken` deployments. Supports idempotent ingestion and reorg rollback.
 */
export class EventIndexer {
  private readonly client: PublicClient;
  private readonly store: ComplianceStore;
  private readonly identityRegistryAddress: Address;
  private readonly tokenFactoryAddress: Address;
  private readonly startBlock: bigint;
  private readonly reorgLookbackBlocks: bigint;

  constructor(config: EventIndexerConfig) {
    this.client = config.client;
    this.store = config.store;
    this.identityRegistryAddress = config.identityRegistryAddress;
    this.tokenFactoryAddress = config.tokenFactoryAddress;
    this.startBlock = config.startBlock ?? 0n;
    this.reorgLookbackBlocks = config.reorgLookbackBlocks ?? 12n;
  }

  /**
   * Synchronizes all blocks from the stored cursor up to the latest chain head.
   */
  async syncOnce(): Promise<SyncResult> {
    const latestBlock = await this.client.getBlock({ blockTag: "latest" });
    const latestNum = latestBlock.number;
    const cursor = await this.store.getCursor();

    let reorgDetected = false;
    let fromBlock = this.startBlock;

    if (cursor) {
      if (latestNum < cursor.lastIndexedBlock) {
        reorgDetected = true;
      } else {
        const storedBlockOnChain = await this.client.getBlock({
          blockNumber: cursor.lastIndexedBlock,
        });
        if (
          storedBlockOnChain.hash.toLowerCase() !==
          cursor.lastIndexedBlockHash.toLowerCase()
        ) {
          reorgDetected = true;
        }
      }

      if (reorgDetected) {
        const safeFloor =
          cursor.lastIndexedBlock > this.reorgLookbackBlocks
            ? cursor.lastIndexedBlock - this.reorgLookbackBlocks
            : this.startBlock;
        await this.store.rollbackFromBlock(Number(safeFloor));
        fromBlock = safeFloor;
      } else {
        fromBlock = cursor.lastIndexedBlock + 1n;
      }
    }

    if (fromBlock > latestNum) {
      return {
        fromBlock,
        toBlock: latestNum,
        eventsIngested: 0,
        reorgDetected,
      };
    }

    let eventsIngested = 0;

    // 1. Index factory deployments first so newly discovered RWASecurityToken addresses are tracked immediately.
    const factoryLogs = await this.client.getLogs({
      address: this.tokenFactoryAddress,
      fromBlock,
      toBlock: latestNum,
    });
    eventsIngested += await this.ingestLogs(factoryLogs, RWA_TOKEN_FACTORY_ABI);

    // 2. Index IdentityRegistry compliance attestations (KYC registration, renewal, revocation).
    const registryLogs = await this.client.getLogs({
      address: this.identityRegistryAddress,
      fromBlock,
      toBlock: latestNum,
    });
    eventsIngested += await this.ingestLogs(registryLogs, IDENTITY_REGISTRY_ABI);

    // 3. Index all discovered RWASecurityToken instances (transfers, mints, burns, freezes, jurisdiction bans).
    const offerings = await this.store.getOfferings();
    const tokenAddresses = offerings.map((o) => o.tokenAddress as Address);
    if (tokenAddresses.length > 0) {
      const tokenLogs = await this.client.getLogs({
        address: tokenAddresses,
        fromBlock,
        toBlock: latestNum,
      });
      eventsIngested += await this.ingestLogs(tokenLogs, RWA_SECURITY_TOKEN_ABI);
    }

    await this.store.setCursor({
      lastIndexedBlock: latestNum,
      lastIndexedBlockHash: latestBlock.hash,
    });

    return {
      fromBlock,
      toBlock: latestNum,
      eventsIngested,
      reorgDetected,
    };
  }

  private async ingestLogs(
    logs: Log[],
    abi:
      | typeof IDENTITY_REGISTRY_ABI
      | typeof RWA_TOKEN_FACTORY_ABI
      | typeof RWA_SECURITY_TOKEN_ABI,
  ): Promise<number> {
    let count = 0;

    for (const log of logs) {
      if (
        log.removed ||
        log.blockNumber === null ||
        log.blockHash === null ||
        log.transactionHash === null ||
        log.logIndex === null
      ) {
        continue;
      }

      try {
        const decoded = decodeEventLog({
          abi,
          data: log.data,
          topics: log.topics,
        });

        const record: AuditEventRecord = {
          blockNumber: Number(log.blockNumber),
          blockHash: log.blockHash,
          txHash: log.transactionHash,
          logIndex: Number(log.logIndex),
          contractAddress: log.address,
          eventType: decoded.eventName,
          payload: serializePayload((decoded.args ?? {}) as Record<string, unknown>),
        };

        const inserted = await this.store.recordEvent(record);
        if (inserted) count += 1;
      } catch {
        // Ignore unrelated events (e.g., AccessControl RoleGranted / ERC-20 Approval) not in compliance ABI.
      }
    }

    return count;
  }
}
