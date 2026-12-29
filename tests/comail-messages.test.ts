/**
 * Tests for mailbox message reading and parsing.
 */
import { assertEquals, assertRejects } from "@std/assert";
import {
  blobCid,
  fetchRawMessage,
  MailError,
  type MailReader,
  type MessageItem,
  messageMeta,
  parseMail,
  readMailbox,
} from "../lib/comail/messages.ts";

const REPO = "did:plc:abcdefghijklmnopqrstuvwx";
const CID = "bafyreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy";
const SHA = "a".repeat(64);

const encoder = new TextEncoder();

function rawMail(body = "Hello world"): Uint8Array {
  return encoder.encode(
    [
      "From: Alice <alice@example.com>",
      "To: me@example.com",
      "Subject: A newsletter",
      "Date: Mon, 1 Jan 2026 10:00:00 +0000",
      "Message-ID: <1@example.com>",
      "Content-Type: text/plain; charset=utf-8",
      "",
      body,
    ].join("\r\n"),
  );
}

function item(
  rkey = "3kabc",
  overrides: Record<string, unknown> = {},
): MessageItem {
  return {
    rkey,
    valid: true,
    value: {
      raw: {
        $type: "blob",
        ref: { $link: CID },
        size: 10,
        mimeType: "message/rfc822",
      },
      size: 10,
      sha256: SHA,
      initialMailbox: "Inbox",
      deliveredAt: "2026-01-01T00:00:00Z",
      ...overrides,
    },
  };
}

class FakeReader implements MailReader {
  items: MessageItem[];
  blobs = new Map<string, Uint8Array>();
  failBlob = false;

  constructor(items: MessageItem[], blobs: Map<string, Uint8Array>) {
    this.items = items;
    this.blobs = blobs;
  }

  async *listAll(): AsyncGenerator<MessageItem> {
    for (const entry of this.items) yield entry;
  }

  getBlob(
    { cid }: { repo: string; cid: string },
  ): Promise<{ body: Uint8Array }> {
    if (this.failBlob) return Promise.reject(new Error("private detail"));
    const body = this.blobs.get(cid);
    return body
      ? Promise.resolve({ body })
      : Promise.reject(new Error("missing"));
  }
}

Deno.test("blob CIDs are read from both ref shapes", () => {
  assertEquals(blobCid({ ref: { $link: CID } }), CID);
  assertEquals(blobCid({ ref: CID }), CID);
  assertEquals(blobCid({ ref: {} }), null);
  assertEquals(blobCid(null), null);
});

Deno.test("message metadata is validated", () => {
  assertEquals(messageMeta(item())?.cid, CID);
  assertEquals(messageMeta(item("x", { size: 0 })), null);
  assertEquals(messageMeta(item("x", { size: 11 * 1024 * 1024 })), null);
  assertEquals(messageMeta(item("x", { raw: null })), null);
  assertEquals(messageMeta({ ...item(), valid: false }), null);
  assertEquals(messageMeta({ ...item(), rkey: "" }), null);
});

Deno.test("plain mail is parsed into a bounded view", async () => {
  const mail = await parseMail(rawMail(), "3kabc");
  assertEquals(mail.rkey, "3kabc");
  assertEquals(mail.subject, "A newsletter");
  assertEquals(mail.from, { name: "Alice", address: "alice@example.com" });
  assertEquals(mail.messageId, "<1@example.com>");
  assertEquals(mail.text?.trim(), "Hello world");
  assertEquals(mail.attachments, 0);
});

Deno.test("multipart and transfer encodings are parsed", async () => {
  const raw = encoder.encode(
    [
      "From: Bob <bob@example.com>",
      "Subject: Multi",
      'Content-Type: multipart/alternative; boundary="b"',
      "",
      "--b",
      "Content-Type: text/plain; charset=utf-8",
      "Content-Transfer-Encoding: quoted-printable",
      "",
      "Caf=C3=A9",
      "--b",
      "Content-Type: text/html; charset=utf-8",
      "Content-Transfer-Encoding: base64",
      "",
      "PHA+SGk8L3A+",
      "--b--",
      "",
    ].join("\r\n"),
  );
  const mail = await parseMail(raw, "3kdef");
  assertEquals(mail.subject, "Multi");
  assertEquals(mail.text?.trim(), "Café");
  assertEquals(mail.html?.trim(), "<p>Hi</p>");
});

Deno.test("long fields are capped", async () => {
  const raw = encoder.encode(
    `Subject: ${"s".repeat(2000)}\r\n\r\n${"body ".repeat(200_000)}`,
  );
  const mail = await parseMail(raw, "3kghi");
  assertEquals(mail.subject.length, 500);
  assertEquals(mail.text.length, 500_000);
});

Deno.test("stray NULs in newsletter HTML and text preserve the rest of the message", async () => {
  const raw = encoder.encode(
    "From: news@example.com\r\nList-Id: news.example.com\r\n" +
      "Content-Type: text/html; charset=utf-8\r\n\r\n<p>Hello\u0000world</p>",
  );
  const mail = await parseMail(raw, "html");
  assertEquals(mail.html.trim(), "<p>Hello\uFFFDworld</p>");
  assertEquals(mail.newsletter, true);
  assertEquals(
    (await parseMail(rawMail("a\u0000b"), "plain")).text.trim(),
    "a\uFFFDb",
  );
});

Deno.test("unparseable mail is a bounded error", async () => {
  const error = await assertRejects(
    () => parseMail(new Uint8Array([0xff, 0xfe, 0x00]), "x"),
    MailError,
  );
  assertEquals(error.code, "invalid");
});

Deno.test("raw fetch enforces the size limit before and after", async () => {
  const reader = new FakeReader([], new Map([[CID, rawMail()]]));
  const meta = messageMeta(item())!;
  await assertRejects(
    () => fetchRawMessage(reader, REPO, { ...meta, size: 11 * 1024 * 1024 }),
    MailError,
  );
  const huge = new FakeReader(
    [],
    new Map([[CID, new Uint8Array(11 * 1024 * 1024)]]),
  );
  await assertRejects(() => fetchRawMessage(huge, REPO, meta), MailError);
});

Deno.test("mailbox read skips invalid records and counts failures", async () => {
  const reader = new FakeReader(
    [item("a"), { rkey: "bad", valid: false }, item("b")],
    new Map([[CID, rawMail()]]),
  );
  const first = await readMailbox(reader, REPO, { limit: 5 });
  assertEquals(first.messages.map((mail) => mail.rkey), ["a", "b"]);
  assertEquals(first.skipped, 1);
  assertEquals(first.failed, 0);

  const failing = new FakeReader([item("c")], new Map());
  const second = await readMailbox(failing, REPO, { limit: 5 });
  assertEquals(second.failed, 1);
  assertEquals(second.messages, []);
});

Deno.test("mailbox read respects the byte budget and the message limit", async () => {
  const blobs = new Map([[CID, rawMail()]]);
  const budget = new FakeReader([item("a"), item("b")], blobs);
  const result = await readMailbox(budget, REPO, {
    limit: 5,
    maxTotalBytes: rawMail().length + 1,
  });
  assertEquals(result.messages.length, 1);
  assertEquals(result.truncated, true);
});

Deno.test("mailbox read maps a timeout to a bounded error", async () => {
  const reader: MailReader = {
    // deno-lint-ignore require-yield
    async *listAll() {
      const error = new Error("private detail");
      error.name = "TimeoutError";
      throw error;
    },
    getBlob: () => Promise.reject(new Error("unused")),
  };
  const error = await assertRejects(() => readMailbox(reader, REPO), MailError);
  assertEquals(error.code, "unavailable");
  assertEquals(error.message.includes("private"), false);
});

Deno.test("stalled blob obeys deadline and understated sizes cannot exceed the batch budget", async () => {
  const reader = new FakeReader([item()], new Map([[CID, rawMail()]]));
  assertEquals(
    (await readMailbox(reader, REPO, { maxTotalBytes: 15 })).messages.length,
    0,
  );
  reader.getBlob = () => new Promise(() => {});
  await assertRejects(
    () => readMailbox(reader, REPO, { timeoutMs: 10 }),
    MailError,
  );
});

Deno.test("newsletter discovery reports exact senders and counts without exposing mail", async () => {
  const { discoverNewsletters } = await import("../lib/comail/discovery.ts");
  const raw = encoder.encode(
    "From: Alice <ALICE@example.com>\r\nList-Unsubscribe: <mailto:leave@example.com>\r\nSubject: Private subject\r\n\r\nPrivate content",
  );
  const reader = new FakeReader([
    item("1"),
    item("2"),
    item("3", { initialMailbox: "Sent" }),
  ], new Map([[CID, raw]]));
  const scan = () =>
    discoverNewsletters(reader, REPO, new AbortController().signal);
  assertEquals(await scan(), {
    partial: false,
    senders: [{ address: "alice@example.com", count: 2 }],
  });
  reader.blobs.set(CID, rawMail());
  assertEquals(await scan(), { partial: false, senders: [] });
  reader.failBlob = true;
  assertEquals(await scan(), { partial: true, senders: [] });
});
