import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";

const execFileAsync = promisify(execFile);
const databaseUrl = process.env.EBAY_SETUP_TEST_DATABASE_URL;
if (!databaseUrl) {
  console.error("Set EBAY_SETUP_TEST_DATABASE_URL to a disposable local Supabase/PostgreSQL test database with the migration already installed.");
  process.exitCode = 2;
} else {
  const target = new URL(databaseUrl);
  if (!/localhost|127\.0\.0\.1|::1/.test(target.hostname) || !/test/i.test(target.pathname)) {
    throw new Error("Refusing database integration tests unless the host is local and the database name contains 'test'.");
  }

  const psql = process.env.PSQL_PATH || "psql";
  async function sql(query) {
    const { stdout } = await execFileAsync(psql, [databaseUrl, "-X", "-A", "-t", "-v", "ON_ERROR_STOP=1", "-c", query]);
    return stdout.trim();
  }

  async function claim(userId, seller, connection, operationKey, requestHash) {
    const result = await sql(`SELECT claim_status || ':' || COALESCE(lease_generation::text, '') FROM public.claim_ebay_seller_setup_operation('${userId}', 'SANDBOX', '${seller}', '${connection}', '${operationKey}', '${requestHash}', 30)`);
    const [status, generation] = result.split(":");
    return { status, generation: generation ? Number(generation) : null };
  }

  async function finish(userId, seller, connection, operationKey, requestHash, generation, status, result = "{}") {
    return sql(`SELECT public.finish_ebay_seller_setup_operation('${userId}', 'SANDBOX', '${seller}', '${connection}', '${operationKey}', '${requestHash}', ${generation}, '${status}', '${result}'::jsonb)`);
  }

  let testUserId;
  let secondTestUserId;
  try {
    const userId = testUserId = randomUUID();
    const secondUserId = secondTestUserId = randomUUID();
    const seller = "a".repeat(64);
    const otherSeller = "c".repeat(64);
    const connection = "b".repeat(64);
    const reconnected = "d".repeat(64);
    const request1 = "1".repeat(64);
    const request2 = "2".repeat(64);
    const key1 = randomUUID();
    const key2 = randomUUID();
    await sql(`DO $$ BEGIN IF current_database() !~* 'test' THEN RAISE EXCEPTION 'test database name must include test'; END IF; END $$; INSERT INTO auth.users (id, aud, role, email, encrypted_password, raw_app_meta_data, raw_user_meta_data, created_at, updated_at) VALUES ('${userId}', 'authenticated', 'authenticated', '${userId}@example.test', '', '{}'::jsonb, '{}'::jsonb, now(), now()), ('${secondUserId}', 'authenticated', 'authenticated', '${secondUserId}@example.test', '', '{}'::jsonb, '{}'::jsonb, now(), now())`);

    const concurrent = await Promise.all([
      claim(userId, seller, connection, key1, request1),
      claim(userId, seller, connection, key2, request2),
    ]);
    assert.deepEqual(concurrent.map(({ status }) => status).sort(), ["BUSY", "CLAIMED"]);
    const crossUser = await claim(secondUserId, seller, reconnected, randomUUID(), "f".repeat(64));
    assert.equal(crossUser.status, "BUSY", "the same eBay seller must serialize across different ListNexus users");
    const winnerIndex = concurrent.findIndex(({ status }) => status === "CLAIMED");
    const winnerKey = winnerIndex === 0 ? key1 : key2;
    const winnerHash = winnerIndex === 0 ? request1 : request2;
    const winnerGeneration = concurrent.find(({ status }) => status === "CLAIMED").generation;
    assert.equal(await finish(userId, seller, connection, winnerKey, winnerHash, winnerGeneration, "FAILED"), "t");
    assert.equal((await claim(userId, seller, connection, winnerKey, winnerHash)).status, "RECONCILE");

    await sql(`UPDATE public.ebay_seller_setup_locks SET lease_expires_at = clock_timestamp() - interval '1 second' WHERE user_id = '${userId}' AND seller_account_id = '${seller}'; UPDATE public.ebay_seller_setup_operations SET lease_expires_at = clock_timestamp() - interval '1 second' WHERE user_id = '${userId}' AND seller_account_id = '${seller}' AND operation_key = '${winnerKey}'`);
    const expiredRecovery = await claim(userId, seller, connection, winnerKey, winnerHash);
    assert.equal(expiredRecovery.status, "RECONCILE");
    assert.equal(expiredRecovery.generation, winnerGeneration + 2);
    assert.equal(await finish(userId, seller, connection, winnerKey, winnerHash, winnerGeneration, "COMPLETED", '{"selected":{"payment":"stale"}}'), "f");

    await sql(`UPDATE public.ebay_seller_setup_locks SET lease_expires_at = clock_timestamp() - interval '1 second' WHERE user_id = '${userId}' AND seller_account_id = '${seller}'`);
    const reconnectRecovery = await claim(userId, seller, reconnected, winnerKey, winnerHash);
    assert.equal(reconnectRecovery.status, "RECONCILE", "an interrupted operation should be recoverable after reconnecting the same seller");
    assert.equal(await finish(userId, seller, reconnected, winnerKey, winnerHash, reconnectRecovery.generation, "COMPLETED", '{"selected":{"payment":"reconciled-policy"}}'), "t");
    assert.equal((await claim(userId, seller, reconnected, winnerKey, winnerHash)).status, "COMPLETED");
    const interruptedKey = randomUUID();
    const interruptedHash = "5".repeat(64);
    const interrupted = await claim(userId, seller, reconnected, interruptedKey, interruptedHash);
    assert.equal(interrupted.status, "CLAIMED");
    await sql(`UPDATE public.ebay_seller_setup_locks SET lease_expires_at = clock_timestamp() - interval '1 second' WHERE user_id = '${userId}' AND seller_account_id = '${seller}'; UPDATE public.ebay_seller_setup_operations SET lease_expires_at = clock_timestamp() - interval '1 second' WHERE user_id = '${userId}' AND seller_account_id = '${seller}' AND operation_key = '${interruptedKey}'`);
    const rotatedKey = randomUUID();
    const rotatedRecovery = await claim(userId, seller, "e".repeat(64), rotatedKey, interruptedHash);
    assert.equal(rotatedRecovery.status, "RECONCILE", "a changed client operation key after reconnect must reconcile the interrupted request");
    assert.equal(await finish(userId, seller, "e".repeat(64), rotatedKey, interruptedHash, rotatedRecovery.generation, "COMPLETED", '{"selected":{"payment":"rotated-key-reconciled"}}'), "t");
    assert.equal((await claim(userId, seller, "e".repeat(64), rotatedKey, interruptedHash)).status, "COMPLETED");
    await sql(`UPDATE public.ebay_seller_setup_locks SET lease_expires_at = clock_timestamp() - interval '1 second' WHERE environment = 'SANDBOX' AND seller_account_id = '${seller}'`);
    assert.equal((await claim(userId, seller, reconnected, randomUUID(), "3".repeat(64))).status, "CLAIMED");
    const isolatedKey = randomUUID();
    const isolatedHash = "4".repeat(64);
    const isolated = await claim(userId, otherSeller, reconnected, isolatedKey, isolatedHash);
    assert.equal(isolated.status, "CLAIMED");
    assert.equal(await finish(userId, otherSeller, reconnected, isolatedKey, isolatedHash, isolated.generation, "COMPLETED", '{"selected":{"payment":"verified-policy"}}'), "t");
    assert.equal((await claim(userId, otherSeller, reconnected, isolatedKey, isolatedHash)).status, "COMPLETED");

    const permissions = await sql("SELECT has_table_privilege('anon', 'public.ebay_seller_setup_operations', 'SELECT')::text || ',' || has_table_privilege('authenticated', 'public.ebay_seller_setup_locks', 'SELECT')::text || ',' || has_function_privilege('anon', 'public.claim_ebay_seller_setup_operation(uuid,text,text,text,text,text,integer)', 'EXECUTE')::text || ',' || has_function_privilege('authenticated', 'public.finish_ebay_seller_setup_operation(uuid,text,text,text,text,text,bigint,text,jsonb)', 'EXECUTE')::text || ',' || has_function_privilege('service_role', 'public.claim_ebay_seller_setup_operation(uuid,text,text,text,text,text,integer)', 'EXECUTE')::text");
    assert.equal(permissions, "false,false,false,false,true");

    console.log("PostgreSQL integration checks passed: same-user and cross-user concurrent claims, failed recovery, expired lease fencing, reconnect recovery with a rotated key, seller isolation, and grants.");
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  } finally {
    if (testUserId) {
      try {
        await sql(`DELETE FROM public.ebay_seller_setup_operations WHERE user_id IN ('${testUserId}', '${secondTestUserId}'); DELETE FROM public.ebay_seller_setup_locks WHERE user_id IN ('${testUserId}', '${secondTestUserId}'); DELETE FROM auth.users WHERE id IN ('${testUserId}', '${secondTestUserId}')`);
      } catch (cleanupError) {
        console.error("Could not clean up local integration-test rows:", cleanupError instanceof Error ? cleanupError.message : cleanupError);
        process.exitCode = 1;
      }
    }
  }
}

