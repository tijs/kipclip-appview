import { sources } from "../reader/pilot.ts";
import { type MailReader, messageMeta, readMailbox } from "./messages.ts";

// Suggestions never enable processing. Only expose addresses and counts.
export async function discoverNewsletters(
  reader: MailReader,
  did: string,
  signal: AbortSignal,
) {
  const inbox: MailReader = {
    async *listAll(collection, options) {
      for await (const row of reader.listAll(collection, options)) {
        if (messageMeta(row)?.initialMailbox.toLowerCase() === "inbox") {
          yield row;
        }
      }
    },
    getBlob: (options) => reader.getBlob(options),
  };
  const result = await readMailbox(inbox, did, {
    limit: 50,
    timeoutMs: 30000,
    signal,
  });
  const counts = new Map<string, number>();
  for (const mail of result.messages) {
    if (!mail.newsletter || !mail.from?.address) continue;
    try {
      const [address] = sources([mail.from.address.trim()]);
      counts.set(address, (counts.get(address) ?? 0) + 1);
    } catch {
      continue;
    }
  }
  return {
    senders: [...counts].map(([address, count]) => ({ address, count })).sort((
      a,
      b,
    ) => b.count - a.count || a.address.localeCompare(b.address)),
    partial: Boolean(result.truncated || result.skipped || result.failed),
  };
}
