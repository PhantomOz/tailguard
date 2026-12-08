import { type Connection, type Keypair, type Transaction } from "@solana/web3.js";

/**
 * Confirm by polling getSignatureStatuses instead of a websocket subscription:
 * some RPC plans don't offer signatureSubscribe, and polling works everywhere.
 */
export async function confirmByPolling(
  conn: Connection,
  signature: string,
  lastValidBlockHeight: number,
  timeoutMs = 60_000,
): Promise<{ err: unknown }> {
  const start = Date.now();
  for (;;) {
    const { value } = await conn.getSignatureStatuses([signature]);
    const s = value[0];
    if (s && (s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized")) return { err: s.err };
    if (s?.err) return { err: s.err };
    if (Date.now() - start > timeoutMs) throw new Error(`Transaction ${signature} not confirmed in ${timeoutMs / 1000}s`);
    if ((await conn.getBlockHeight("confirmed")) > lastValidBlockHeight)
      throw new Error(`Transaction ${signature} expired before confirmation`);
    await new Promise((r) => setTimeout(r, 1_000));
  }
}

/** Sign with `signer`, send, and confirm by polling. Throws on a program error. */
export async function sendAndPoll(conn: Connection, tx: Transaction, signer: Keypair): Promise<string> {
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
  tx.feePayer = signer.publicKey;
  tx.recentBlockhash = blockhash;
  tx.sign(signer);
  const sig = await conn.sendRawTransaction(tx.serialize(), { preflightCommitment: "confirmed" });
  const { err } = await confirmByPolling(conn, sig, lastValidBlockHeight);
  if (err) throw new Error(`Transaction ${sig} failed: ${JSON.stringify(err)}`);
  return sig;
}
