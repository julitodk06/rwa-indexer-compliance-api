import Fastify, { type FastifyInstance } from "fastify";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import { isAddress, type Address, type PublicClient } from "viem";
import { z } from "zod";
import { IDENTITY_REGISTRY_ABI, RWA_SECURITY_TOKEN_ABI } from "./abi.js";
import type { ComplianceStore } from "./store/store.js";
import type { EligibilityResponse } from "./types.js";

export interface BuildServerOptions {
  store: ComplianceStore;
  client?: PublicClient;
  identityRegistryAddress?: Address;
}

const auditQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(500).default(50),
  eventType: z.string().min(1).optional(),
  contractAddress: z
    .string()
    .refine((v) => isAddress(v), "Invalid EVM address")
    .optional(),
});

const eligibilityQuerySchema = z.object({
  token: z
    .string()
    .refine((v) => isAddress(v), "Invalid token address")
    .optional(),
});

export async function buildServer(opts: BuildServerOptions): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });

  await app.register(swagger, {
    openapi: {
      openapi: "3.1.0",
      info: {
        title: "RWA Indexer & Compliance API",
        description:
          "Institutional cap-table reconciliation, KYC/accreditation eligibility verification, and append-only audit trail API for ERC-3643-inspired RWA security tokens.",
        version: "1.0.0",
      },
    },
  });

  await app.register(swaggerUi, {
    routePrefix: "/docs",
  });

  app.get("/health", async () => {
    const cursor = await opts.store.getCursor();
    const offerings = await opts.store.getOfferings();
    return {
      status: "ok",
      indexedOfferings: offerings.length,
      cursor: cursor
        ? {
            lastIndexedBlock: Number(cursor.lastIndexedBlock),
            lastIndexedBlockHash: cursor.lastIndexedBlockHash,
          }
        : null,
    };
  });

  app.get("/v1/offerings", async () => {
    const offerings = await opts.store.getOfferings();
    return {
      count: offerings.length,
      offerings,
    };
  });

  app.get<{ Params: { assetId: string } }>(
    "/v1/offerings/:assetId/cap-table",
    async (request, reply) => {
      const capTable = await opts.store.getCapTable(request.params.assetId);
      if (!capTable) {
        return reply.code(404).send({ error: "Offering not found" });
      }
      return capTable;
    },
  );

  app.get<{ Params: { address: string }; Querystring: { token?: string } }>(
    "/v1/investors/:address/eligibility",
    async (request, reply) => {
      const wallet = request.params.address;
      if (!isAddress(wallet)) {
        return reply.code(400).send({ error: "Invalid investor wallet address" });
      }

      const parsedQuery = eligibilityQuerySchema.safeParse(request.query);
      if (!parsedQuery.success) {
        return reply.code(400).send({ error: parsedQuery.error.flatten() });
      }

      const tokenAddress = parsedQuery.data.token as Address | undefined;
      const indexedInvestor = await opts.store.getInvestor(wallet);
      const isFrozenOnToken = tokenAddress
        ? await opts.store.isFrozen(tokenAddress, wallet)
        : null;

      let onChainVerified: boolean | null = null;
      let onChainCanHoldToken: boolean | null = null;

      if (opts.client && opts.identityRegistryAddress) {
        onChainVerified = await opts.client.readContract({
          address: opts.identityRegistryAddress,
          abi: IDENTITY_REGISTRY_ABI,
          functionName: "isVerified",
          args: [wallet],
        });
      }

      if (opts.client && tokenAddress) {
        onChainCanHoldToken = await opts.client.readContract({
          address: tokenAddress,
          abi: RWA_SECURITY_TOKEN_ABI,
          functionName: "canHoldTokens",
          args: [wallet],
        });
      }

      const reasons: string[] = [];
      const nowSeconds = Math.floor(Date.now() / 1000);

      if (!indexedInvestor) {
        reasons.push("Investor not found in indexed IdentityRegistry");
      } else {
        if (!indexedInvestor.isVerified) reasons.push("KYC status is not verified or revoked");
        if (indexedInvestor.expiresAt <= nowSeconds) reasons.push("Indexed KYC expiration timestamp elapsed");
      }

      if (isFrozenOnToken === true) {
        reasons.push("Wallet is frozen on target RWASecurityToken");
      }
      if (onChainVerified === false) {
        reasons.push("On-chain IdentityRegistry.isVerified returned false");
      }
      if (onChainCanHoldToken === false) {
        reasons.push("On-chain RWASecurityToken.canHoldTokens returned false");
      }

      const eligible =
        onChainCanHoldToken !== null
          ? onChainCanHoldToken
          : onChainVerified !== null
            ? onChainVerified && isFrozenOnToken !== true
            : reasons.length === 0;

      const response: EligibilityResponse = {
        walletAddress: wallet.toLowerCase(),
        tokenAddress: tokenAddress?.toLowerCase(),
        indexedInvestor,
        isFrozenOnToken,
        onChainVerified,
        onChainCanHoldToken,
        eligible,
        reasons,
      };

      return response;
    },
  );

  app.get("/v1/audit-trail", async (request, reply) => {
    const parsed = auditQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }

    const events = await opts.store.getAuditTrail(parsed.data);
    return {
      count: events.length,
      events,
    };
  });

  return app;
}
