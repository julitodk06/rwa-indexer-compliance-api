import { createPublicClient, http, isAddress, type Address } from "viem";
import { EventIndexer } from "./indexer/eventIndexer.js";
import { buildServer } from "./server.js";
import { InMemoryComplianceStore } from "./store/memoryStore.js";
import { PostgresComplianceStore } from "./store/postgresStore.js";
import type { ComplianceStore } from "./store/store.js";

function requireAddress(envName: string): Address {
  const val = process.env[envName];
  if (!val || !isAddress(val)) {
    throw new Error(`Missing or invalid EVM address in environment variable ${envName}`);
  }
  return val;
}

async function main(): Promise<void> {
  const port = Number(process.env["PORT"] ?? "3000");
  const host = process.env["HOST"] ?? "0.0.0.0";
  const rpcUrl = process.env["RPC_URL"] ?? "http://127.0.0.1:8545";
  const startBlock = BigInt(process.env["START_BLOCK"] ?? "0");
  const pollIntervalMs = Number(process.env["POLL_INTERVAL_MS"] ?? "4000");

  const identityRegistryAddress = requireAddress("IDENTITY_REGISTRY_ADDRESS");
  const tokenFactoryAddress = requireAddress("TOKEN_FACTORY_ADDRESS");

  const databaseUrl = process.env["DATABASE_URL"];
  const store: ComplianceStore = databaseUrl
    ? new PostgresComplianceStore(databaseUrl)
    : new InMemoryComplianceStore();

  const client = createPublicClient({
    transport: http(rpcUrl),
  });

  const indexer = new EventIndexer({
    client,
    store,
    identityRegistryAddress,
    tokenFactoryAddress,
    startBlock,
  });

  const app = await buildServer({
    store,
    client,
    identityRegistryAddress,
  });

  const runSync = async () => {
    try {
      const res = await indexer.syncOnce();
      if (res.eventsIngested > 0 || res.reorgDetected) {
        console.log(
          JSON.stringify({
            msg: "indexer_sync",
            fromBlock: res.fromBlock.toString(),
            toBlock: res.toBlock.toString(),
            eventsIngested: res.eventsIngested,
            reorgDetected: res.reorgDetected,
          }),
        );
      }
    } catch (err) {
      console.error("Indexer sync error:", err);
    }
  };

  await runSync();
  const timer = setInterval(runSync, pollIntervalMs);

  const shutdown = async () => {
    clearInterval(timer);
    await app.close();
    if (store instanceof PostgresComplianceStore) {
      await store.close();
    }
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  await app.listen({ port, host });
  console.log(`RWA Indexer & Compliance API listening on http://${host}:${port} (docs: /docs)`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
