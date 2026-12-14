import { Pool } from "pg";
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

/**
 * Production PostgreSQL 16 implementation of `ComplianceStore`.
 * Uses parameterized queries and UNIQUE(tx_hash, log_index) for idempotent ingestion.
 */
export class PostgresComplianceStore implements ComplianceStore {
  private readonly pool: Pool;

  constructor(databaseUrl: string) {
    this.pool = new Pool({ connectionString: databaseUrl });
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  async getCursor(): Promise<IndexerCursor | null> {
    const res = await this.pool.query<{
      last_indexed_block: string;
      last_indexed_block_hash: string;
    }>("SELECT last_indexed_block, last_indexed_block_hash FROM indexer_cursor WHERE id = 1");

    const row = res.rows[0];
    if (!row) return null;
    return {
      lastIndexedBlock: BigInt(row.last_indexed_block),
      lastIndexedBlockHash: row.last_indexed_block_hash,
    };
  }

  async setCursor(cursor: IndexerCursor): Promise<void> {
    await this.pool.query(
      `INSERT INTO indexer_cursor (id, last_indexed_block, last_indexed_block_hash, updated_at)
       VALUES (1, $1, $2, NOW())
       ON CONFLICT (id) DO UPDATE
       SET last_indexed_block = EXCLUDED.last_indexed_block,
           last_indexed_block_hash = EXCLUDED.last_indexed_block_hash,
           updated_at = NOW()`,
      [cursor.lastIndexedBlock.toString(), cursor.lastIndexedBlockHash.toLowerCase()],
    );
  }

  async recordEvent(event: AuditEventRecord): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");

      const insertRes = await client.query(
        `INSERT INTO audit_events (block_number, block_hash, tx_hash, log_index, contract_address, event_type, payload)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
         ON CONFLICT (tx_hash, log_index) DO NOTHING`,
        [
          event.blockNumber,
          event.blockHash.toLowerCase(),
          event.txHash.toLowerCase(),
          event.logIndex,
          normalizeAddress(event.contractAddress),
          event.eventType,
          JSON.stringify(event.payload),
        ],
      );

      if ((insertRes.rowCount ?? 0) === 0) {
        await client.query("ROLLBACK");
        return false;
      }

      const p = event.payload;
      if (event.eventType === "OfferingDeployed") {
        await client.query(
          `INSERT INTO offerings (asset_id, token_address, admin_address, name, symbol, max_supply, min_accreditation, offering_document_uri, deployed_block, deployed_tx_hash)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
           ON CONFLICT (asset_id) DO NOTHING`,
          [
            String(p["assetId"]).toLowerCase(),
            normalizeAddress(String(p["tokenAddress"])),
            normalizeAddress(String(p["admin"])),
            String(p["name"]),
            String(p["symbol"]),
            String(p["maxSupply"]),
            Number(p["minAccreditation"]),
            String(p["offeringDocumentURI"]),
            event.blockNumber,
            event.txHash.toLowerCase(),
          ],
        );
      } else if (event.eventType === "InvestorRegistered") {
        await client.query(
          `INSERT INTO investors (wallet_address, is_verified, jurisdiction, accreditation, expires_at, identity_hash, updated_block, updated_at)
           VALUES ($1, TRUE, $2, $3, $4, $5, $6, NOW())
           ON CONFLICT (wallet_address) DO UPDATE
           SET is_verified = TRUE,
               jurisdiction = EXCLUDED.jurisdiction,
               accreditation = EXCLUDED.accreditation,
               expires_at = EXCLUDED.expires_at,
               identity_hash = EXCLUDED.identity_hash,
               updated_block = EXCLUDED.updated_block,
               updated_at = NOW()`,
          [
            normalizeAddress(String(p["investor"])),
            Number(p["jurisdiction"]),
            Number(p["accreditation"]),
            Number(p["expiresAt"]),
            String(p["identityHash"]),
            event.blockNumber,
          ],
        );
      } else if (event.eventType === "InvestorKycRenewed") {
        await client.query(
          `UPDATE investors
           SET expires_at = $2, identity_hash = $3, updated_block = $4, updated_at = NOW()
           WHERE wallet_address = $1`,
          [
            normalizeAddress(String(p["investor"])),
            Number(p["newExpiresAt"]),
            String(p["newIdentityHash"]),
            event.blockNumber,
          ],
        );
      } else if (event.eventType === "InvestorRevoked") {
        await client.query(
          `UPDATE investors
           SET is_verified = FALSE, expires_at = 0, updated_block = $2, updated_at = NOW()
           WHERE wallet_address = $1`,
          [normalizeAddress(String(p["investor"])), event.blockNumber],
        );
      } else if (event.eventType === "Transfer") {
        const token = normalizeAddress(event.contractAddress);
        const from = normalizeAddress(String(p["from"]));
        const to = normalizeAddress(String(p["to"]));
        const value = String(p["value"]);

        if (from !== ZERO_ADDRESS) {
          await client.query(
            `INSERT INTO token_balances (token_address, holder_address, balance, updated_block)
             VALUES ($1, $2, 0, $3)
             ON CONFLICT (token_address, holder_address) DO UPDATE
             SET balance = GREATEST(token_balances.balance - $4::numeric, 0),
                 updated_block = $3`,
            [token, from, event.blockNumber, value],
          );
        }
        if (to !== ZERO_ADDRESS) {
          await client.query(
            `INSERT INTO token_balances (token_address, holder_address, balance, updated_block)
             VALUES ($1, $2, $4::numeric, $3)
             ON CONFLICT (token_address, holder_address) DO UPDATE
             SET balance = token_balances.balance + $4::numeric,
                 updated_block = $3`,
            [token, to, event.blockNumber, value],
          );
        }
      } else if (event.eventType === "AccountFreezeUpdated") {
        await client.query(
          `INSERT INTO token_balances (token_address, holder_address, balance, is_frozen, updated_block)
           VALUES ($1, $2, 0, $3, $4)
           ON CONFLICT (token_address, holder_address) DO UPDATE
           SET is_frozen = $3, updated_block = $4`,
          [
            normalizeAddress(event.contractAddress),
            normalizeAddress(String(p["account"])),
            Boolean(p["frozen"]),
            event.blockNumber,
          ],
        );
      }

      await client.query("COMMIT");
      return true;
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  async rollbackFromBlock(fromBlock: number): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("DELETE FROM audit_events WHERE block_number >= $1", [fromBlock]);
      await client.query("DELETE FROM offerings WHERE deployed_block >= $1", [fromBlock]);
      await client.query("TRUNCATE TABLE token_balances");
      await client.query("TRUNCATE TABLE investors");

      const remaining = await client.query<{
        block_number: string;
        block_hash: string;
        tx_hash: string;
        log_index: number;
        contract_address: string;
        event_type: string;
        payload: Record<string, string | number | boolean>;
      }>("SELECT * FROM audit_events ORDER BY block_number ASC, log_index ASC");

      await client.query("DELETE FROM audit_events");
      await client.query("DELETE FROM indexer_cursor");
      await client.query("COMMIT");

      for (const row of remaining.rows) {
        await this.recordEvent({
          blockNumber: Number(row.block_number),
          blockHash: row.block_hash,
          txHash: row.tx_hash,
          logIndex: row.log_index,
          contractAddress: row.contract_address,
          eventType: row.event_type,
          payload: row.payload,
        });
      }
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  async getOfferings(): Promise<OfferingRecord[]> {
    const res = await this.pool.query<{
      asset_id: string;
      token_address: string;
      admin_address: string;
      name: string;
      symbol: string;
      max_supply: string;
      min_accreditation: number;
      offering_document_uri: string;
      deployed_block: string;
      deployed_tx_hash: string;
    }>("SELECT * FROM offerings ORDER BY deployed_block ASC");

    return res.rows.map((r) => ({
      assetId: r.asset_id,
      tokenAddress: r.token_address,
      adminAddress: r.admin_address,
      name: r.name,
      symbol: r.symbol,
      maxSupply: r.max_supply,
      minAccreditation: r.min_accreditation,
      minAccreditationLabel: accreditationLabel(r.min_accreditation),
      offeringDocumentURI: r.offering_document_uri,
      deployedBlock: Number(r.deployed_block),
      deployedTxHash: r.deployed_tx_hash,
    }));
  }

  async getOfferingByAssetId(assetId: string): Promise<OfferingRecord | null> {
    const all = await this.getOfferings();
    return all.find((o) => o.assetId === assetId.toLowerCase()) ?? null;
  }

  async getOfferingByTokenAddress(tokenAddress: string): Promise<OfferingRecord | null> {
    const all = await this.getOfferings();
    return all.find((o) => o.tokenAddress === normalizeAddress(tokenAddress)) ?? null;
  }

  async getInvestor(walletAddress: string): Promise<InvestorRecord | null> {
    const res = await this.pool.query<{
      wallet_address: string;
      is_verified: boolean;
      jurisdiction: number;
      accreditation: number;
      expires_at: string;
      identity_hash: string;
      updated_block: string;
    }>("SELECT * FROM investors WHERE wallet_address = $1", [normalizeAddress(walletAddress)]);

    const r = res.rows[0];
    if (!r) return null;
    return {
      walletAddress: r.wallet_address,
      isVerified: r.is_verified,
      jurisdiction: r.jurisdiction,
      accreditation: r.accreditation,
      accreditationLabel: accreditationLabel(r.accreditation),
      expiresAt: Number(r.expires_at),
      identityHash: r.identity_hash,
      updatedBlock: Number(r.updated_block),
    };
  }

  async isFrozen(tokenAddress: string, walletAddress: string): Promise<boolean> {
    const res = await this.pool.query<{ is_frozen: boolean }>(
      "SELECT is_frozen FROM token_balances WHERE token_address = $1 AND holder_address = $2",
      [normalizeAddress(tokenAddress), normalizeAddress(walletAddress)],
    );
    return res.rows[0]?.is_frozen ?? false;
  }

  async getCapTable(assetId: string): Promise<CapTableResponse | null> {
    const offering = await this.getOfferingByAssetId(assetId);
    if (!offering) return null;

    const res = await this.pool.query<{
      holder_address: string;
      balance: string;
      is_frozen: boolean;
      is_verified: boolean | null;
      jurisdiction: number | null;
    }>(
      `SELECT tb.holder_address, tb.balance::text, tb.is_frozen, i.is_verified, i.jurisdiction
       FROM token_balances tb
       LEFT JOIN investors i ON i.wallet_address = tb.holder_address
       WHERE tb.token_address = $1 AND tb.balance > 0
       ORDER BY tb.balance DESC, tb.holder_address ASC`,
      [normalizeAddress(offering.tokenAddress)],
    );

    const totalSupply = res.rows.reduce((acc, r) => acc + BigInt(r.balance), 0n);
    const holders: CapTableEntry[] = res.rows.map((r) => ({
      holderAddress: r.holder_address,
      balance: r.balance,
      ownershipBps: totalSupply > 0n ? Number((BigInt(r.balance) * 10_000n) / totalSupply) : 0,
      isFrozen: r.is_frozen,
      isVerified: r.is_verified ?? false,
      jurisdiction: r.jurisdiction ?? 0,
    }));

    const maxSupply = BigInt(offering.maxSupply);
    return {
      offering,
      totalSupply: totalSupply.toString(),
      remainingSupplyCap: (maxSupply >= totalSupply ? maxSupply - totalSupply : 0n).toString(),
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
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (opts?.eventType) {
      params.push(opts.eventType);
      conditions.push(`event_type = $${params.length}`);
    }
    if (opts?.contractAddress) {
      params.push(normalizeAddress(opts.contractAddress));
      conditions.push(`contract_address = $${params.length}`);
    }

    params.push(limit);
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const res = await this.pool.query<{
      block_number: string;
      block_hash: string;
      tx_hash: string;
      log_index: number;
      contract_address: string;
      event_type: string;
      payload: Record<string, string | number | boolean>;
    }>(
      `SELECT block_number, block_hash, tx_hash, log_index, contract_address, event_type, payload
       FROM audit_events
       ${whereClause}
       ORDER BY block_number DESC, log_index DESC
       LIMIT $${params.length}`,
      params,
    );

    return res.rows.map((r) => ({
      blockNumber: Number(r.block_number),
      blockHash: r.block_hash,
      txHash: r.tx_hash,
      logIndex: r.log_index,
      contractAddress: r.contract_address,
      eventType: r.event_type,
      payload: r.payload,
    }));
  }
}
