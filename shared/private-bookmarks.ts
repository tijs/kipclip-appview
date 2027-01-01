export interface PrivateFields {
  subject: string;
  tags: string[];
  title: string;
  description?: string;
  note: string;
}

export interface PrivateBookmark extends PrivateFields {
  uri: string;
  cid: string;
  annotationCid: string | null;
  createdAt: string;
}

export type PrivateBulkChange =
  | { action: "delete" }
  | { action: "add-tags" | "remove-tags"; tags: string[] }
  | { action: "rename"; from: string; to: string };

export type PrivateBulkItem = Pick<
  PrivateBookmark,
  "uri" | "cid" | "annotationCid"
>;
export type PrivateBulkResult = {
  stale?: boolean;
  removed: string[];
  updated: Pick<PrivateBookmark, "uri" | "cid" | "tags">[];
};
