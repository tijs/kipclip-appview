export interface PrivateFields {
  subject: string;
  tags: string[];
  title: string;
  note: string;
}

export interface PrivateBookmark extends PrivateFields {
  uri: string;
  cid: string;
  annotationCid: string | null;
  createdAt: string;
}
