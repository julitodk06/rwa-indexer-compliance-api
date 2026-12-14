import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createPublicClient,
  createWalletClient,
  http,
  keccak256,
  parseEther,
  toHex,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import { EventIndexer } from "../src/indexer/eventIndexer.js";
import { buildServer } from "../src/server.js";
import { InMemoryComplianceStore } from "../src/store/memoryStore.js";

// Anvil deterministic dev account #0 (public Foundry test key, NEVER used in production)
const ANVIL_DEV_KEY =
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80" as const;

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

interface ArtifactBundle {
  IdentityRegistry: { abi: readonly unknown[]; bytecode: Hex };
  RWATokenFactory: { abi: readonly unknown[]; bytecode: Hex };
  RWASecurityToken: { abi: readonly unknown[] };
}

function loadArtifacts(): ArtifactBundle {
  const raw = readFileSync(join(__dirname, "fixtures", "protocolArtifacts.json"), "utf-8");
  return JSON.parse(raw) as ArtifactBundle;
}

async function waitForRpc(url: string, timeoutMs = 15_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] }),
      });
      if (res.ok) return;
    } catch {
      // Wait for Anvil startup
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for Anvil RPC at ${url}`);
}

describe("Live Anvil EVM -> EventIndexer -> Fastify Compliance API", () => {
  const port = 18545;
  const rpcUrl = `http://127.0.0.1:${port}`;
  let anvilProc: ChildProcessWithoutNullStreams | null = null;

  beforeAll(async () => {
    anvilProc = spawn("anvil", ["--port", String(port), "--silent"], {
      stdio: "pipe",
    });
    await waitForRpc(rpcUrl);
  });

  afterAll(() => {
    if (anvilProc && !anvilProc.killed) {
      anvilProc.kill();
    }
  });

  it("deploys live RWA contracts, indexes lifecycle events, and serves reconciled cap table & eligibility", async () => {
    const artifacts = loadArtifacts();
    const admin = privateKeyToAccount(ANVIL_DEV_KEY);
    const alice = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" as Address;
    const bob = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC" as Address;
    const unverified = "0x90F79bf6EB2c4f870365E785982E1f101E93b906" as Address;

    const publicClient = createPublicClient({
      chain: foundry,
      transport: http(rpcUrl),
    });
    const walletClient = createWalletClient({
      account: admin,
      chain: foundry,
      transport: http(rpcUrl),
    });

    // 1. Deploy IdentityRegistry & RWATokenFactory on live Anvil EVM
    const regTx = await walletClient.deployContract({
      abi: artifacts.IdentityRegistry.abi,
      bytecode: artifacts.IdentityRegistry.bytecode,
      args: [admin.address, admin.address],
    });
    const regReceipt = await publicClient.waitForTransactionReceipt({ hash: regTx });
    const registryAddress = regReceipt.contractAddress!;

    const factoryTx = await walletClient.deployContract({
      abi: artifacts.RWATokenFactory.abi,
      bytecode: artifacts.RWATokenFactory.bytecode,
      args: [registryAddress, admin.address, admin.address],
    });
    const factoryReceipt = await publicClient.waitForTransactionReceipt({ hash: factoryTx });
    const factoryAddress = factoryReceipt.contractAddress!;

    // 2. Register Alice & Bob KYC
    const expiry = BigInt(Math.floor(Date.now() / 1000) + 365 * 86_400);
    for (const [investor, jurisdiction, tier, label] of [
      [alice, 32, 2, "alice-kyc"],
      [bob, 840, 3, "bob-kyc"],
    ] as const) {
      const tx = await walletClient.writeContract({
        address: registryAddress,
        abi: artifacts.IdentityRegistry.abi,
        functionName: "registerInvestor",
        args: [investor, jurisdiction, tier, expiry, keccak256(toHex(label))],
      });
      await publicClient.waitForTransactionReceipt({ hash: tx });
    }

    // 3. Deploy isolated RWASecurityToken via RWATokenFactory
    const assetId = keccak256(toHex("RWA-TORRE-NORTE-ANVIL-01"));
    const createTx = await walletClient.writeContract({
      address: factoryAddress,
      abi: artifacts.RWATokenFactory.abi,
      functionName: "createOffering",
      args: [
        {
          name: "Torre Norte Series A",
          symbol: "TNR-A",
          assetId,
          offeringDocumentURI: "ipfs://QmAnvilDeed",
          maxSupply: parseEther("1000000"),
          minAccreditation: 2,
          admin: admin.address,
          issuer: admin.address,
          compliance: admin.address,
          pauser: admin.address,
        },
      ],
    });
    await publicClient.waitForTransactionReceipt({ hash: createTx });

    const tokenAddress = (await publicClient.readContract({
      address: factoryAddress,
      abi: artifacts.RWATokenFactory.abi,
      functionName: "tokenByAssetId",
      args: [assetId],
    })) as Address;

    // 4. Primary issuance (600k to Alice, 400k to Bob) + freeze Bob
    const mintAlice = await walletClient.writeContract({
      address: tokenAddress,
      abi: artifacts.RWASecurityToken.abi,
      functionName: "mint",
      args: [alice, parseEther("600000")],
    });
    await publicClient.waitForTransactionReceipt({ hash: mintAlice });

    const mintBob = await walletClient.writeContract({
      address: tokenAddress,
      abi: artifacts.RWASecurityToken.abi,
      functionName: "mint",
      args: [bob, parseEther("400000")],
    });
    await publicClient.waitForTransactionReceipt({ hash: mintBob });

    const freezeBob = await walletClient.writeContract({
      address: tokenAddress,
      abi: artifacts.RWASecurityToken.abi,
      functionName: "freezeAccount",
      args: [bob],
    });
    await publicClient.waitForTransactionReceipt({ hash: freezeBob });

    // 5. Run EventIndexer and query live Fastify API
    const store = new InMemoryComplianceStore();
    const indexer = new EventIndexer({
      client: publicClient,
      store,
      identityRegistryAddress: registryAddress,
      tokenFactoryAddress: factoryAddress,
      startBlock: 0n,
    });

    const sync = await indexer.syncOnce();
    expect(sync.eventsIngested).toBeGreaterThanOrEqual(7);
    expect(sync.reorgDetected).toBe(false);

    // Second sync with no new blocks is idempotent (0 new events)
    const secondSync = await indexer.syncOnce();
    expect(secondSync.eventsIngested).toBe(0);

    const app = await buildServer({
      store,
      client: publicClient,
      identityRegistryAddress: registryAddress,
    });

    const offeringsRes = await app.inject({ method: "GET", url: "/v1/offerings" });
    expect(offeringsRes.statusCode).toBe(200);
    const offeringsBody = offeringsRes.json();
    expect(offeringsBody.count).toBe(1);
    expect(offeringsBody.offerings[0].symbol).toBe("TNR-A");

    const capRes = await app.inject({ method: "GET", url: `/v1/offerings/${assetId}/cap-table` });
    expect(capRes.statusCode).toBe(200);
    const capBody = capRes.json();
    expect(capBody.holderCount).toBe(2);
    expect(capBody.totalSupply).toBe(parseEther("1000000").toString());
    expect(capBody.remainingSupplyCap).toBe("0");
    expect(capBody.holders[0].holderAddress).toBe(alice.toLowerCase());
    expect(capBody.holders[0].ownershipBps).toBe(6000);
    expect(capBody.holders[1].holderAddress).toBe(bob.toLowerCase());
    expect(capBody.holders[1].ownershipBps).toBe(4000);
    expect(capBody.holders[1].isFrozen).toBe(true);

    // Eligibility check: Alice eligible, Bob frozen (ineligible), unverified ineligible
    const aliceElig = (
      await app.inject({
        method: "GET",
        url: `/v1/investors/${alice}/eligibility?token=${tokenAddress}`,
      })
    ).json();
    expect(aliceElig.eligible).toBe(true);
    expect(aliceElig.onChainCanHoldToken).toBe(true);

    const bobElig = (
      await app.inject({
        method: "GET",
        url: `/v1/investors/${bob}/eligibility?token=${tokenAddress}`,
      })
    ).json();
    expect(bobElig.eligible).toBe(false);
    expect(bobElig.isFrozenOnToken).toBe(true);
    expect(bobElig.onChainCanHoldToken).toBe(false);

    const unverifiedElig = (
      await app.inject({
        method: "GET",
        url: `/v1/investors/${unverified}/eligibility?token=${tokenAddress}`,
      })
    ).json();
    expect(unverifiedElig.eligible).toBe(false);
    expect(unverifiedElig.onChainVerified).toBe(false);

    const auditRes = await app.inject({ method: "GET", url: "/v1/audit-trail?limit=20" });
    expect(auditRes.statusCode).toBe(200);
    expect(auditRes.json().count).toBeGreaterThanOrEqual(7);

    await app.close();
  });
});
