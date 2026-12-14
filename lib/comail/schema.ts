// Mailbox read projection from the generated email.atmos.message Lexicon.
// Only this immutable collection is consumed by the ranking worker.
import { l } from "@atproto/lex";
const main = l.record(
  "any",
  "email.atmos.message",
  l.object({
    "raw": l.blob({
      "accept": ["message/rfc822"],
      "maxSize": 10485760,
    }),
    "size": l.integer({ "maximum": 10485760, "minimum": 1 }),
    "sha256": l.string({ "maxLength": 64, "minLength": 64 }),
    "inReplyTo": l.optional(
      l.string({ "maxLength": 998 }),
    ),
    "sourceKey": l.optional(
      l.string({ "maxLength": 512 }),
    ),
    "references": l.optional(
      l.array(l.string({ "maxLength": 998 }), {
        "maxLength": 100,
      }),
    ),
    "deliveredAt": l.optional(
      l.string({ "format": "datetime" }),
    ),
    "messageDate": l.optional(
      l.string({ "format": "datetime" }),
    ),
    "initialMailbox": l.string({
      "maxLength": 255,
      "minLength": 1,
    }),
    "sourceMessageId": l.optional(
      l.string({ "maxLength": 998 }),
    ),
    "logicalMessageId": l.string({
      "maxLength": 71,
      "minLength": 71,
    }),
    "deliveryFingerprint": l.string({
      "maxLength": 71,
      "minLength": 71,
    }),
  }),
);

export const mailbox = l.space("any", "email.atmos.mailbox", [
  l.typedRef(() => main),
]);
