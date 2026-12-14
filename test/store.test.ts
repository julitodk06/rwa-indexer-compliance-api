import { describe, expect, it } from "vitest";
import { InMemoryComplianceStore } from "../src/store/memoryStore.js";

const FACTORY = "0x1111111111111111111111111111111111111111";
const REGISTRY = "0x2222222222222222222222222222222222222222";
const TOKEN = "0x3333333333333333333333333333333333333333";
const ALICE = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const BOB = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const ZERO = "0x0000000000000000000000000000000000000000";
const ASSET_ID = "0x" + "ab".repeat(32);

describe("InMemoryComplianceStore", () => {
  it("reconciles offerings, idempotent events, cap-table ownership bps, freeze, and reorg rollback", async () => {
    const store = new InMemoryComplianceStore();
    const futureExpiry = Math.floor(Date.now() / 1000) + 86_400;

    // Block 1: Deploy offering + register Alice & Bob
    const inserted = await store.recordEvent({
      blockNumber: 1,
      blockHash: "0x" + "01".repeat(32),
      txHash: "0x" + "10".repeat(32),
      logIndex: 0,
      contractAddress: FACTORY,
      eventType: "OfferingDeployed",
      payload: {
        assetId: ASSET_ID,
        tokenAddress: TOKEN,
        admin: ALICE,
        name: "Torre Norte Series A",
        symbol: "TNR-A",
        maxSupply: "1000000",
        minAccreditation: 2,
        offeringDocumentURI: "ipfs://QmDeed",
      },
    });
    expect(inserted).toBe(true);

    // Duplicate retry of exact same (txHash, logIndex) is idempotently ignored
    const duplicate = await store.recordEvent({
      blockNumber: 1,
      blockHash: "0x" + "01".repeat(32),
      txHash: "0x" + "10".repeat(32),
      logIndex: 0,
      contractAddress: FACTORY,
      eventType: "OfferingDeployed",
      payload: {
        assetId: ASSET_ID,
        tokenAddress: TOKEN,
        admin: ALICE,
        name: "Torre Norte Series A",
        symbol: "TNR-A",
        maxSupply: "1000000",
        minAccreditation: 2,
        offeringDocumentURI: "ipfs://QmDeed",
      },
    });
    expect(duplicate).toBe(false);

    await store.recordEvent({
      blockNumber: 2,
      blockHash: "0x" + "02".repeat(32),
      txHash: "0x" + "20".repeat(32),
      logIndex: 0,
      contractAddress: REGISTRY,
      eventType: "InvestorRegistered",
      payload: {
        investor: ALICE,
        jurisdiction: 32,
        accreditation: 2,
        expiresAt: futureExpiry,
        identityHash: "0x" + "cc".repeat(32),
      },
    });

    // Block 3: Mint 750,000 to Alice and 250,000 to Bob
    await store.recordEvent({
      blockNumber: 3,
      blockHash: "0x" + "03".repeat(32),
      txHash: "0x" + "30".repeat(32),
      logIndex: 0,
      contractAddress: TOKEN,
      eventType: "Transfer",
      payload: { from: ZERO, to: ALICE, value: "750000" },
    });
    await store.recordEvent({
      blockNumber: 3,
      blockHash: "0x" + "03".repeat(32),
      txHash: "0x" + "31".repeat(32),
      logIndex: 0,
      contractAddress: TOKEN,
      eventType: "Transfer",
      payload: { from: ZERO, to: BOB, value: "250000" },
    });

    // Block 4: Freeze Bob + transfer 50,000 from Alice to Bob (simulated orphaned block to roll back)
    await store.recordEvent({
      blockNumber: 4,
      blockHash: "0x" + "04".repeat(32),
      txHash: "0x" + "40".repeat(32),
      logIndex: 0,
      contractAddress: TOKEN,
      eventType: "AccountFreezeUpdated",
      payload: { account: BOB, frozen: true, complianceOfficer: ALICE },
    });

    const capBeforeReorg = await store.getCapTable(ASSET_ID);
    expect(capBeforeReorg).not.toBeNull();
    expect(capBeforeReorg?.totalSupply).toBe("1000000");
    expect(capBeforeReorg?.remainingSupplyCap).toBe("0");
    expect(capBeforeReorg?.holders[0]?.ownershipBps).toBe(7500);
    expect(capBeforeReorg?.holders[1]?.isFrozen).toBe(true);

    // Reorg rollback from block 4 cleanly reverts Bob's freeze while preserving blocks 1..3
    await store.rollbackFromBlock(4);
    expect(await store.isFrozen(TOKEN, BOB)).toBe(false);

    const capAfterReorg = await store.getCapTable(ASSET_ID);
    expect(capAfterReorg?.totalSupply).toBe("1000000");
    expect(capAfterReorg?.holders[1]?.isFrozen).toBe(false);

    const audit = await store.getAuditTrail({ limit: 10 });
    expect(audit.every((e) => e.blockNumber < 4)).toBe(true);
  });
});
