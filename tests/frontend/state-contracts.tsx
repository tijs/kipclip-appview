import React from "react";
import Renderer, { act } from "react-test-renderer";
import { assertEquals, assertRejects } from "@std/assert";
import { AppProvider, useApp } from "../../frontend/context/AppContext.tsx";
import { connectLiveEvents } from "../../frontend/lib/live-events.ts";
import type { EnrichedBookmark } from "../../shared/types.ts";

import { useMarkAsRead } from "../../frontend/hooks/useMarkAsRead.ts";
import { SwipeableRow } from "../../frontend/components/SwipeableRow.tsx";
import { ImportBookmarks } from "../../frontend/components/ImportBookmarks.tsx";
import { EditTag } from "../../frontend/components/EditTag.tsx";
import { Settings } from "../../frontend/components/Settings.tsx";
import { BookmarkList } from "../../frontend/components/BookmarkList.tsx";
import { TagSidebar } from "../../frontend/components/TagSidebar.tsx";
import { toast } from "sonner";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const prefs = { dateFormat: "us", readingListTag: "toread" };
const bookmark = (name: string): EnrichedBookmark => ({
  uri: `at://did:plc:test/community.lexicon.bookmarks.bookmark/${name}`,
  cid: name,
  subject: `https://${name}.test`,
  createdAt: "2026-01-01T00:00:00Z",
  tags: [],
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => resolve = r);
  return { promise, resolve };
}
class Socket {
  static sockets: Socket[] = [];
  onopen: any;
  onmessage: any;
  onclose: any;
  onerror: any;
  constructor(_url: string) {
    Socket.sockets.push(this);
  }
  send() {}
  close() {}
  event(collection: string) {
    this.onmessage?.({ data: JSON.stringify({ type: "record", collection }) });
  }
}
class Doc extends EventTarget {
  hidden = false;
  visibilityState = "visible";
}
async function mount(
  fetcher: (url: string, init?: RequestInit) => Promise<Response>,
  children?: React.ReactNode,
) {
  const keys = ["document", "location", "WebSocket", "fetch"] as const;
  const saved = keys.map((k) => Object.getOwnPropertyDescriptor(globalThis, k));
  const doc = new Doc();
  Socket.sockets = [];
  Object.defineProperty(globalThis, "document", {
    value: doc,
    configurable: true,
  });
  Object.defineProperty(globalThis, "location", {
    value: {
      search: "",
      protocol: "http:",
      host: "localhost",
      origin: "http://localhost",
    },
    configurable: true,
  });
  Object.defineProperty(globalThis, "WebSocket", {
    value: Socket,
    configurable: true,
  });
  globalThis.fetch =
    ((url: any, init?: RequestInit) =>
      fetcher(String(url), init)) as typeof fetch;
  let api!: ReturnType<typeof useApp>, root: any;
  function Probe() {
    api = useApp();
    return null;
  }
  await act(() => {
    root = Renderer.create(
      React.createElement(
        AppProvider,
        {},
        React.createElement(Probe),
        children,
      ),
    );
  });
  return {
    get api() {
      return api;
    },
    root,
    doc,
    async close() {
      await act(() => root.unmount());
      keys.forEach((k, i) => {
        if (saved[i]) Object.defineProperty(globalThis, k, saved[i]!);
        else delete (globalThis as any)[k];
      });
    },
  };
}
const initial = (bookmarks: EnrichedBookmark[] = []) =>
  Response.json({
    bookmarks,
    preferences: prefs,
    settings: { instapaperEnabled: false },
    isSupporter: false,
  });
const tick = () => new Promise((r) => setTimeout(r, 120));

Deno.test("tag search opens on demand and closing preserves bookmark filters", async () => {
  const view = await mount(
    () => Promise.resolve(Response.json({ tags: [] })),
    React.createElement(TagSidebar),
  );
  const fields = () => view.root.root.findAllByProps({ type: "search" });
  let focused = false;
  const trigger = { focus: () => focused = true };
  try {
    await act(() => {
      for (const value of ["AI", "images"]) {
        view.api.addTag({
          uri: `at://did:plc:test/com.kipclip.tag/${value}`,
          cid: value,
          value,
          createdAt: "2026-01-01T00:00:00Z",
        });
      }
      view.api.setBookmarkSearchQuery("tag:images Nano");
    });
    assertEquals(fields().length, 0);
    for (const layout of [0, 1]) {
      const button =
        view.root.root.findAllByProps({ title: "Search tags" })[layout];
      await act(() => button.props.onClick({ currentTarget: trigger }));
      const input = fields()[layout];
      assertEquals(input.props.value, "");
      assertEquals(input.props.autoFocus, true);
      await act(() => input.props.onChange({ target: { value: "ai" } }));
      const items = view.root.root.findAllByType("li");
      assertEquals(items.length, 2);
      assertEquals(items[layout].findByType("span").children, ["AI"]);
      focused = false;
      await act(() => {
        if (layout === 0) button.props.onClick({ currentTarget: trigger });
        else input.props.onKeyDown({ key: "Escape", preventDefault() {} });
      });
      assertEquals(focused, true);
      assertEquals(fields().length, 0);
      assertEquals(view.api.bookmarkSearchQuery, "tag:images Nano");
    }
  } finally {
    await view.close();
  }
});

Deno.test("bookmark search combines exclusions with text and included tags", async () => {
  const view = await mount(
    (url) =>
      Promise.resolve(
        url.startsWith("/api/initial-data")
          ? initial([
            { ...bookmark("youtube-short"), tags: ["Video", "Animated Short"] },
            { ...bookmark("youtube-tutorial"), tags: ["Video"] },
            bookmark("youtube-untagged"),
            { ...bookmark("vimeo-tutorial"), tags: ["Video"] },
          ])
          : Response.json({ tags: [] }),
      ),
    React.createElement(BookmarkList),
  );
  const results = () => view.api.filteredBookmarks.map((b) => b.cid);
  try {
    await act(() => view.api.loadInitialData());
    const search = view.root.root.findAllByProps({
      "aria-label": "Search bookmarks",
    })[0];
    await act(async () => {
      search.props.onChange({
        target: { value: "YouTube -tag:“ANIMATED SHORT”" },
      });
      await new Promise((resolve) => setTimeout(resolve, 175));
    });
    assertEquals(results(), ["youtube-tutorial", "youtube-untagged"]);

    await act(() => view.api.toggleTag("Video"));
    assertEquals(
      view.api.bookmarkSearchQuery,
      "tag:video YouTube -tag:“ANIMATED SHORT”",
    );
    assertEquals(results(), ["youtube-tutorial"]);

    const exclusion = view.root.root.findByProps({
      "aria-label": "Remove exclusion for animated short",
      type: "button",
    });
    await act(() => exclusion.props.onClick());
    assertEquals(results(), ["youtube-short", "youtube-tutorial"]);
    assertEquals(view.api.bookmarkSearchQuery, "tag:video YouTube");
  } finally {
    await view.close();
  }
});

Deno.test("provider refresh callers wait for a trailing snapshot and new state", async () => {
  const first = deferred<Response>(), second = deferred<Response>();
  let loads = 0;
  const view = await mount((url) =>
    url.startsWith("/api/initial-data")
      ? (++loads === 1 ? first.promise : second.promise)
      : Promise.resolve(Response.json({ tags: [] }))
  );
  try {
    let a!: Promise<void>, b!: Promise<void>;
    let bDone = false;
    await act(() => {
      a = view.api.loadInitialData();
    });
    await act(() => {
      b = view.api.refreshData().then(() => {
        bDone = true;
      });
    });
    assertEquals(loads, 1);
    assertEquals(bDone, false);
    await act(async () => {
      first.resolve(initial([bookmark("old")]));
      await Promise.resolve();
    });
    assertEquals(loads, 2);
    assertEquals(bDone, false);
    await act(async () => {
      second.resolve(initial([bookmark("new")]));
      await Promise.all([a, b]);
    });
    assertEquals(view.api.bookmarks.map((b) => b.cid), ["new"]);
    assertEquals(bDone, true);
  } finally {
    await view.close();
  }
});

Deno.test("live invalidations during a deferred response run again; reconnect catches up", async () => {
  const first = deferred<Response>();
  let slices = 0, full = 0;
  const view = await mount((url) => {
    if (url === "/api/bookmarks") {
      return ++slices === 1
        ? first.promise
        : Promise.resolve(Response.json({ bookmarks: [bookmark("latest")] }));
    }
    if (url.startsWith("/api/initial-data")) {
      full++;
      return Promise.resolve(initial([bookmark("reconnected")]));
    }
    return Promise.resolve(Response.json({ tags: [] }));
  });
  try {
    await act(() =>
      view.api.setSession({ did: "did:plc:test", handle: "test" })
    );
    const socket = Socket.sockets[0];
    await act(() => socket.onopen());
    await act(async () => {
      socket.event("com.kipclip.annotation");
      await tick();
    });
    await act(async () => {
      socket.event("com.kipclip.annotation");
      await tick();
    });
    assertEquals(slices, 1);
    await act(async () => {
      first.resolve(Response.json({ bookmarks: [bookmark("old")] }));
      await tick();
    });
    assertEquals(slices, 2);
    assertEquals(view.api.bookmarks[0].cid, "latest");
    await act(() => {
      view.doc.hidden = true;
      view.doc.dispatchEvent(new Event("visibilitychange"));
    });
    await act(() => {
      view.doc.hidden = false;
      view.doc.dispatchEvent(new Event("visibilitychange"));
    });
    const reopened = Socket.sockets[1];
    await act(async () => {
      reopened.onopen();
      await tick();
    });
    assertEquals(full, 1);
    assertEquals(view.api.bookmarks[0].cid, "reconnected");
  } finally {
    await view.close();
  }
});

Deno.test("logout clears data and fences old account responses", async () => {
  const old = deferred<Response>();
  const view = await mount((url) =>
    url === "/api/bookmarks"
      ? old.promise
      : Promise.resolve(Response.json({ tags: [] }))
  );
  try {
    await act(() => {
      view.api.setSession({ did: "did:plc:test", handle: "old" });
      view.api.addBookmark(bookmark("cached"));
    });
    let pending!: Promise<void>;
    await act(() => {
      pending = view.api.loadBookmarks();
    });
    await act(() => view.api.setSession(null));
    assertEquals(view.api.bookmarks, []);
    await act(async () => {
      old.resolve(Response.json({ bookmarks: [bookmark("private")] }));
      await pending;
    });
    assertEquals(view.api.bookmarks, []);
    assertEquals(view.api.session, null);
  } finally {
    await view.close();
  }
});

Deno.test("preference failures roll back and overlapping saves preserve latest intent", async () => {
  const first = deferred<Response>(), second = deferred<Response>();
  let writes = 0;
  const view = await mount((_url, init) =>
    init?.method === "PUT"
      ? (++writes === 1 ? first.promise : second.promise)
      : Promise.resolve(initial())
  );
  try {
    let a!: Promise<void>, b!: Promise<void>;
    await act(() => {
      a = view.api.updatePreferences({ readingListTag: "first" });
    });
    await act(() => {
      b = view.api.updatePreferences({ readingListTag: "second" });
    });
    assertEquals(writes, 1);
    assertEquals(view.api.preferences.readingListTag, "second");
    await act(async () => {
      first.resolve(
        Response.json({ preferences: { ...prefs, readingListTag: "first" } }),
      );
      await a;
    });
    assertEquals(writes, 2);
    assertEquals(view.api.preferences.readingListTag, "second");
    const rejection = assertRejects(() => b, Error, "not saved");
    await act(async () => {
      second.resolve(Response.json({ error: "offline" }, { status: 503 }));
      await rejection;
    });
    assertEquals(view.api.preferences.readingListTag, "first");
  } finally {
    await view.close();
  }
});

Deno.test("obsolete socket callbacks do not change a replacement connection", async () => {
  const view = await mount(() => Promise.resolve(initial()));
  try {
    const states: string[] = [];
    const connection = connectLiveEvents({
      onEvents: () => {},
      onStateChange: (s) => states.push(s),
    });
    const old = Socket.sockets[0];
    old.onopen();
    view.doc.hidden = true;
    view.doc.dispatchEvent(new Event("visibilitychange"));
    view.doc.hidden = false;
    view.doc.dispatchEvent(new Event("visibilitychange"));
    const current = Socket.sockets[1];
    current.onopen();
    const before = states.slice();
    old.onclose();
    old.onopen();
    assertEquals(states, before);
    connection.close();
    current.onopen();
    current.onclose();
    assertEquals(states.at(-1), "closed");
  } finally {
    await view.close();
  }
});

Deno.test("a local mutation during full refresh survives its old snapshot", async () => {
  const first = deferred<Response>(), second = deferred<Response>();
  let loads = 0;
  const view = await mount((url) =>
    url.startsWith("/api/initial-data")
      ? (++loads === 1 ? first.promise : second.promise)
      : Promise.resolve(Response.json({ tags: [] }))
  );
  try {
    let pending!: Promise<void>;
    await act(() => {
      pending = view.api.loadInitialData();
    });
    const added = bookmark("added");
    await act(() => view.api.addBookmark(added));
    await act(async () => {
      first.resolve(initial([]));
      await Promise.resolve();
    });
    assertEquals(view.api.bookmarks, [added]);
    await act(async () => {
      second.resolve(initial([added]));
      await pending;
    });
    assertEquals(view.api.bookmarks, [added]);
    assertEquals(loads, 2);
  } finally {
    await view.close();
  }
});

Deno.test("an obsolete Undo action cannot undo the next bookmark", async () => {
  let actions!: ReturnType<typeof useMarkAsRead>;
  function Actions() {
    actions = useMarkAsRead();
    return null;
  }
  const view = await mount(
    (_url, init) =>
      Promise.resolve(
        Response.json({
          bookmark: {
            ...bookmark("a"),
            tags: JSON.parse(String(init?.body || "{}")).tags,
          },
        }),
      ),
    React.createElement(Actions),
  );
  try {
    const a = {
      ...bookmark("a"),
      tags: ["toread"],
      image: "https://a.test/image",
    };
    const b = {
      ...bookmark("b"),
      tags: ["toread"],
      image: "https://b.test/image",
    };
    await act(() => view.api.setBookmarks([a, b]));
    await act(() => actions.markAsRead(a));
    const old = actions.pending!.id;
    await act(() => actions.markAsRead(b));
    const current = actions.pending!.id;
    await act(() => actions.undo(old));
    assertEquals(view.api.bookmarks.map((b) => b.tags), [["read"], ["read"]]);
    await act(() =>
      view.api.setBookmarks(
        view.api.bookmarks.map((b) => ({ ...b, note: "new metadata" })),
      )
    );
    await act(() => actions.undo(current));
    assertEquals(view.api.bookmarks.map((b) => b.tags), [["read"], ["toread"]]);
    assertEquals(view.api.bookmarks.map((b) => b.note), [
      "new metadata",
      "new metadata",
    ]);
  } finally {
    await view.close();
  }
});

Deno.test("a swipe keeps its open-row baseline across moves and touch cancel", async () => {
  let root: any;
  let deletes = 0;
  await act(() => {
    root = Renderer.create(
      React.createElement(SwipeableRow, {
        onDelete: () => {
          deletes++;
          return Promise.resolve();
        },
        children: "row",
      }),
      { createNodeMock: () => ({ offsetWidth: 300 }) },
    );
  });
  const sliding = () =>
    root.root.findAllByType("div").find((node: any) => node.props.onTouchStart);
  const touch = (x: number) => ({ touches: [{ clientX: x, clientY: 0 }] });
  try {
    await act(() => sliding().props.onTouchStart(touch(200)));
    await act(() => sliding().props.onTouchMove(touch(140)));
    await act(() => sliding().props.onTouchEnd());
    assertEquals(sliding().props.style.transform, "translateX(-80px)");
    await act(() => sliding().props.onTouchStart(touch(200)));
    await act(() => sliding().props.onTouchMove(touch(180)));
    assertEquals(sliding().props.style.transform, "translateX(-100px)");
    await act(() => sliding().props.onTouchMove(touch(170)));
    assertEquals(sliding().props.style.transform, "translateX(-110px)");
    await act(() => sliding().props.onTouchCancel());
    assertEquals(sliding().props.style.transform, "translateX(-80px)");
    assertEquals(deletes, 0);
  } finally {
    await act(() => root.unmount());
  }
});

Deno.test("completed import retains its result when library refresh fails and offers refresh retry", async () => {
  let loads = 0, prepares = 0;
  const result = {
    imported: 0,
    skipped: 1,
    failed: 0,
    total: 1,
    format: "pinboard",
  };
  const view = await mount((url) => {
    if (url === "/api/import") {
      prepares++;
      return Promise.resolve(Response.json({ success: true, result }));
    }
    if (url.startsWith("/api/initial-data")) {
      return Promise.resolve(
        ++loads === 1
          ? Response.json({
            bookmarks: [],
            preferences: prefs,
            isSupporter: true,
          })
          : Response.json({ error: "offline" }, { status: 503 }),
      );
    }
    return Promise.resolve(Response.json({ tags: [] }));
  }, React.createElement(ImportBookmarks));
  try {
    await act(() => view.api.loadInitialData());
    await act(() =>
      view.root.root.findByProps({ type: "file" }).props.onChange({
        target: { files: [new File(["[]"], "pinboard.json")] },
      })
    );
    const button = view.root.root.findAllByType("button").find((n: any) =>
      JSON.stringify(n.props.children).includes("Import Bookmarks")
    );
    await act(() => button.props.onClick());
    const rendered = JSON.stringify(view.root.toJSON());
    assertEquals(rendered.includes("Import complete ("), true);
    assertEquals(rendered.includes("Import failed"), false);
    assertEquals(rendered.includes("Retry refresh"), true);
    assertEquals(prepares, 1);
    const retry = view.root.root.findAllByType("button").find((n: any) =>
      n.props.children === "Retry refresh"
    );
    await act(() => retry.props.onClick());
    assertEquals(prepares, 1);
  } finally {
    await view.close();
  }
});

Deno.test("tag rename reports the committed mutation even when bookmark refresh fails", async () => {
  let saved = 0;
  const tag = {
    uri: "at://did:plc:test/com.kipclip.tag/a",
    cid: "tag",
    value: "old",
    createdAt: "2026-01-01T00:00:00Z",
  };
  const view = await mount(
    (url, init) =>
      Promise.resolve(
        url === "/api/bookmarks"
          ? Response.json({ error: "offline" }, { status: 503 })
          : Response.json({
            tag: {
              ...tag,
              value: JSON.parse(String(init?.body || "{}")).value,
            },
          }),
      ),
    React.createElement(EditTag, {
      tag,
      onClose: () => {},
      onTagUpdated: () => {
        saved++;
      },
      onTagDeleted: () => {},
    }),
  );
  try {
    await act(() =>
      view.root.root.findByProps({ id: "tag-value" }).props.onChange({
        target: { value: "new" },
      })
    );
    await act(() =>
      view.root.root.findByType("form").props.onSubmit({ preventDefault() {} })
    );
    assertEquals(saved, 1);
    assertEquals(
      JSON.stringify(view.root.toJSON()).includes("Failed to update tag"),
      false,
    );
    assertEquals(
      toast.getHistory().some((t: any) =>
        t.title === "Tag saved, but bookmarks could not refresh"
      ),
      true,
    );
  } finally {
    toast.dismiss();
    await view.close();
  }
});

Deno.test("settings expose failed preference save and a working retry", async () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "history");
  Object.defineProperty(globalThis, "history", {
    configurable: true,
    value: { replaceState() {} },
  });
  let writes = 0;
  const view = await mount((url, init) => {
    if (url === "/api/preferences" && init?.method === "PUT") {
      return Promise.resolve(
        ++writes === 1
          ? Response.json({ error: "offline" }, { status: 503 })
          : Response.json({
            preferences: { ...prefs, readingListTag: "later" },
          }),
      );
    }
    return Promise.resolve(
      Response.json({ rules: [], cid: "rules", tags: [] }),
    );
  }, React.createElement(Settings));
  try {
    await act(() =>
      view.root.root.findByProps({ id: "readingListTag" }).props.onChange({
        target: { value: "later" },
      })
    );
    await act(() =>
      view.root.root.findByProps({ id: "readingListTag" }).props.onBlur()
    );
    assertEquals(view.api.preferences.readingListTag, "toread");
    assertEquals(
      JSON.stringify(view.root.toJSON()).includes("Retry save"),
      true,
    );
    const retry = view.root.root.findAllByType("button").find((n: any) =>
      n.props.children === "Retry save"
    );
    await act(() => retry.props.onClick());
    assertEquals(view.api.preferences.readingListTag, "later");
    assertEquals(writes, 2);
  } finally {
    await view.close();
    if (descriptor) Object.defineProperty(globalThis, "history", descriptor);
    else delete (globalThis as any).history;
  }
});

Deno.test("a healthy import can keep progressing beyond five minutes", async () => {
  const originalNow = Date.now;
  let clock = originalNow(), processed = 0;
  Date.now = () => clock;
  const result = {
    imported: 4,
    skipped: 0,
    failed: 0,
    total: 4,
    format: "pinboard",
  };
  const view = await mount((url) => {
    if (url === "/api/import") {
      return Promise.resolve(
        Response.json({
          success: true,
          jobId: "long",
          toImport: 4,
          totalChunks: 4,
          format: "pinboard",
          skipped: 0,
        }),
      );
    }
    if (url.includes("/process")) {
      processed++;
      clock += 3 * 60_000;
      return Promise.resolve(
        Response.json({
          success: true,
          done: processed === 4,
          totalImported: processed,
          totalFailed: 0,
          result: processed === 4 ? result : undefined,
        }),
      );
    }
    if (url.startsWith("/api/initial-data")) {
      return Promise.resolve(
        Response.json({ bookmarks: [], preferences: prefs, isSupporter: true }),
      );
    }
    return Promise.resolve(Response.json({ tags: [] }));
  }, React.createElement(ImportBookmarks));
  try {
    await act(() => view.api.loadInitialData());
    await act(() =>
      view.root.root.findByProps({ type: "file" }).props.onChange({
        target: { files: [new File(["[]"], "pinboard.json")] },
      })
    );
    const button = view.root.root.findAllByType("button").find((n: any) =>
      JSON.stringify(n.props.children).includes("Import Bookmarks")
    );
    await act(() => button.props.onClick());
    assertEquals(processed, 4);
    assertEquals(
      JSON.stringify(view.root.toJSON()).includes("Import stalled"),
      false,
    );
  } finally {
    await view.close();
    Date.now = originalNow;
  }
});

Deno.test("stale reading-list enrichment preserves a newer bookmark and stops its cancelled batch", async () => {
  const response = deferred<Response>(), started = deferred<void>();
  let requests = 0;
  const view = await mount((url) => {
    if (url.endsWith("/enrich")) {
      requests++;
      started.resolve();
      return response.promise;
    }
    return Promise.resolve(Response.json({ tags: [] }));
  });
  try {
    const a = { ...bookmark("a"), tags: ["toread"] },
      b = { ...bookmark("b"), tags: ["toread"] };
    await act(() => view.api.setBookmarks([a, b]));
    await act(async () => {
      await started.promise;
    });
    const newer = {
      ...a,
      cid: "new",
      subject: "https://changed.test",
      note: "new note",
    };
    await act(() => view.api.updateBookmark(newer));
    await act(async () => {
      response.resolve(
        Response.json({
          bookmark: { ...a, title: "OLD", image: "https://old.test/image" },
        }),
      );
      await Promise.resolve();
    });
    assertEquals(view.api.bookmarks[0], newer);
    assertEquals(requests, 1);
  } finally {
    await view.close();
  }
});

Deno.test("Test Lab shows Connected without starting authorization and hides Connect", async () => {
  const { ComailSettings } = await import(
    "../../frontend/components/ComailSettings.tsx"
  );
  const paths: string[] = [];
  let selection = {
    enabled: true,
    senders: ["old@example.com"],
    publicSave: false,
  };
  const view = await mount((path, init) => {
    if (path === "/api/comail/pilot") {
      selection = JSON.parse(String(init?.body));
    }
    paths.push(path);
    return Promise.resolve(
      Response.json(
        path === "/api/comail/status"
          ? { enabled: true, readerOn: true, run: selection }
          : path === "/api/reader/progress"
          ? {
            discovered: 52,
            pending: 51,
            ranked: 143,
            saved: 1,
            up: 2,
            down: 1,
            paired: 2,
            model: 0.75,
            baseline: 0.5,
            running: true,
          }
          : path === "/api/comail/newsletters"
          ? { senders: [{ address: "daily@example.com", count: 2 }] }
          : { connection: "connected", spaces: 1 },
      ),
    );
  }, React.createElement(ComailSettings));
  try {
    assertEquals(paths, [
      "/api/comail/status",
      "/api/comail/connection",
      "/api/reader/progress",
      "/api/comail/newsletters",
    ]);
    const rendered = JSON.stringify(view.root.toJSON());
    assertEquals(rendered.includes("Connected"), true);
    assertEquals(rendered.includes("Keyword baseline"), true);
    assertEquals(rendered.includes("75%"), true);
    assertEquals(rendered.includes("Connect Comail"), false);
    const senderButton = (action: string) =>
      view.root.root.findByProps({
        "aria-label": action + " daily@example.com",
      });
    await act(() => senderButton("Start reading").props.onClick());
    await act(() => senderButton("Stop reading").props.onClick());
    await act(() => senderButton("Start reading").props.onClick());
    await act(() =>
      view.root.root.findByProps({
        "aria-label": "Stop reading old@example.com",
      }).props.onClick()
    );
    assertEquals(paths.includes("/api/comail/pilot"), false);
    assertEquals(
      JSON.stringify(view.root.toJSON()).includes(
        "Start reading old@example.com",
      ),
      true,
    );
    await act(() =>
      view.root.root.findAllByType("button").find((b) =>
        b.children.includes("Save changes")
      )!.props.onClick()
    );
    assertEquals(selection, {
      enabled: true,
      senders: ["daily@example.com"],
      publicSave: false,
    });
  } finally {
    await view.close();
  }
});

Deno.test("reader cards use click and keyboard without swipes and Undo preserves all tags", async () => {
  const originalFrame = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = (cb) => {
    cb(0);
    return 0;
  };
  const { ReadingList } = await import(
    "../../frontend/components/ReadingList.tsx"
  );
  const calls: string[] = [];
  const view = await mount((path, init) => {
    if (path === "/api/reader/actions") {
      calls.push(JSON.parse(String(init?.body)).action);
      return Promise.resolve(Response.json({ success: true }));
    }
    calls.push(path);
    return Promise.resolve(
      Response.json(
        path === "/api/comail/status" ? { enabled: true, readerOn: true } : {
          items: path.startsWith("/api/reader?")
            ? [{ id: "test", cid: "test", description: "Server summary" }]
            : [],
        },
      ),
    );
  }, React.createElement(ReadingList));
  try {
    const a = {
      ...bookmark("test"),
      tags: ["toread", "keep"],
      title: "Test",
      image: "https://test.test/image",
    };
    await act(() => view.api.setBookmarks([a]));
    const card = view.root.root.findByType("article");
    assertEquals(card.props.tabIndex, 0);
    assertEquals(card.findByType("p").children, ["Server summary"]);
    const guidance = view.root.root.findAllByType("p").map((p: any) =>
      p.children.join("")
    ).join(" ");
    assertEquals(guidance.includes("Select a card"), true);
    assertEquals(
      guidance.includes("Bookmarks with no other tags are deleted"),
      true,
    );
    assertEquals(/swipe/i.test(guidance), false);
    assertEquals(card.props.onPointerDown, undefined);
    assertEquals(card.props.onPointerUp, undefined);
    const choose = async (label: string) => {
      const dialog = view.root.root.findByType("dialog");
      const button = dialog.findAllByType("button").find((b: any) =>
        b.findAllByType("span").some((span: any) =>
          span.children.includes(label)
        )
      );
      await act(() => button.props.onClick());
    };
    await act(() => card.props.onClick());
    await choose("Skip");
    assertEquals(view.root.root.findAllByType("article").length, 0);
    const undo = toast.getHistory().findLast((t: any) =>
      t.description === "Test"
    ).action;
    await act(() => undo.onClick());
    assertEquals(view.root.root.findAllByType("article").length, 1);
    const restored = view.root.root.findByType("article");
    await act(() =>
      restored.props.onKeyDown({ key: "Enter", preventDefault() {} })
    );
    await choose("Read");
    const panel = view.root.root.findByType("dialog");
    await act(() =>
      panel.findAllByType("button").find((b: any) =>
        b.children.includes("Undo")
      ).props.onClick()
    );
    assertEquals(view.api.bookmarks, [a]);
    assertEquals(calls.filter((c) => !c.startsWith("/")), ["open", "open"]);
    assertEquals(calls.includes("/api/bookmarks"), false);
  } finally {
    await view.close();
    globalThis.requestAnimationFrame = originalFrame;
  }
});

Deno.test("reader ratings wait for an explicit choice, Undo cancels and Close is neutral", async () => {
  const { ReaderSuggestions } = await import(
    "../../frontend/components/ReaderSuggestions.tsx"
  );
  const sent: any[] = [];
  const items = Array.from(
    { length: 5 },
    (_, id) => ({
      id,
      title: "Article " + id,
      description: "Article summary",
      image: "https://cdn.test/photo.jpg",
      url: "https://example.test/" + id,
      rankedAt: "2026-01-01T00:00:00Z",
    }),
  );
  const view = await mount((_path, init) => {
    if (init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      sent.push(body);
      items.splice(items.findIndex((i) => i.id === body.id), 1);
      return Promise.resolve(Response.json({ success: true }));
    }
    return Promise.resolve(Response.json({ items }));
  }, React.createElement(ReaderSuggestions));
  const click = async (label: string) =>
    await act(async () => {
      const button = view.root.root.findAllByType("button").find((b: any) =>
        b.children.includes(label)
      );
      await button.props.onClick();
    });
  try {
    const card = view.root.root.findAllByType("article")[0];
    assertEquals(card.findByType("a").props.href, items[0].url);
    assertEquals(card.findByType("h3").children, ["Article 0"]);
    assertEquals(card.findByType("p").children, ["Article summary"]);
    const photo = card.findByType("img");
    assertEquals(photo.props.referrerPolicy, "no-referrer");
    await act(() => photo.props.onError());
    assertEquals(card.findAllByType("img").length, 0);
    assertEquals(card.findByType("p").children, ["Article summary"]);
    await click("Read");
    assertEquals(view.root.root.findAllByType("dialog").length, 1);
    assertEquals(sent, []);
    await click("Undo");
    assertEquals(sent, []);
    assertEquals(view.root.root.findAllByType("dialog").length, 0);
    for (const choice of ["More", "Less", "Close", "Escape", "Outside"]) {
      await click("Read");
      const dialog = view.root.root.findByType("dialog");
      if (choice === "Escape") {
        await act(() => dialog.props.onCancel({ preventDefault() {} }));
      } else if (choice === "Outside") {
        await act(() =>
          dialog.props.onClick({ target: dialog, currentTarget: dialog })
        );
      } else await click(choice);
    }
    assertEquals(sent.map((s) => [s.action, s.rating]), [
      ["read", "up"],
      ["read", "down"],
      ["read", undefined],
      ["read", undefined],
      ["read", undefined],
    ]);
  } finally {
    await view.close();
  }
});

Deno.test("Save for later shows public URL, cancels cleanly and updates the reading list only after confirmation", async () => {
  const { ReaderSuggestions } = await import(
    "../../frontend/components/ReaderSuggestions.tsx"
  );
  const item = {
    id: 1,
    title: "Test",
    url: "https://example.test/a",
    rankedAt: "2026-01-01T00:00:00Z",
  };
  const others = Array.from(
    { length: 5 },
    (_, i) => ({ ...item, id: i + 2, url: item.url + i, title: "Next " + i }),
  );
  const posts: any[] = [];
  const view = await mount((path, init) => {
    if (init?.method === "POST") {
      posts.push([path, JSON.parse(String(init.body))]);
      return Promise.resolve(
        Response.json({
          bookmark: { ...bookmark("new"), subject: item.url, tags: ["toread"] },
        }),
      );
    }
    return Promise.resolve(
      Response.json({ items: posts.length ? others : [item, ...others] }),
    );
  }, React.createElement(ReaderSuggestions));
  const click = async (label: string) =>
    await act(async () =>
      await view.root.root.findAllByType("button").find((b: any) =>
        b.children.includes(label)
      ).props.onClick()
    );
  try {
    await click("Save for later");
    assertEquals(
      view.root.root.findByType("dialog").findAllByType("p").some((p: any) =>
        p.children.includes(item.url)
      ),
      true,
    );
    await click("Cancel");
    assertEquals(posts, []);
    await click("Save for later");
    await click("Save public bookmark");
    assertEquals(posts, [["/api/reader/suggestions/save", {
      id: 1,
      rankedAt: item.rankedAt,
      url: item.url,
      tag: "toread",
      confirmPublic: true,
    }]]);
    assertEquals(view.api.bookmarks.map((b) => b.subject), [item.url]);
    assertEquals(
      view.root.root.findAllByType("article")[0].findByType("h3").children,
      ["Next 4"],
    );
  } finally {
    await view.close();
  }
});

Deno.test("private suggestions replace the acted-on card in place past the first page and ignore stale refreshes", async () => {
  const { ReaderSuggestions } = await import(
    "../../frontend/components/ReaderSuggestions.tsx"
  );
  const items = Array.from({ length: 28 }, (_, id) => ({
    id,
    title: "Story " + id,
    url: "https://example.test/" + id,
    rankedAt: "2026-01-01T00:00:00Z",
  }));
  const late = deferred<Response>();
  let hold = false;
  const view = await mount((_path, init) => {
    if (init?.method === "POST") {
      const { id } = JSON.parse(String(init.body));
      items.splice(items.findIndex((i) => i.id === id), 1);
      return Promise.resolve(Response.json({ success: true }));
    }
    if (hold) {
      hold = false;
      return late.promise;
    }
    return Promise.resolve(Response.json({ items: items.slice(0, 20) }));
  }, React.createElement(ReaderSuggestions));
  const titles = () =>
    view.root.root.findAllByType("article").map((c: any) =>
      c.findByType("h3").children[0]
    );
  const click = async (label: string) =>
    await act(async () => {
      await view.root.root.findAllByType("button").find((b: any) =>
        b.children.includes(label)
      ).props.onClick();
    });
  try {
    hold = true;
    const stale = Response.json({ items: items.slice(0, 20) });
    await act(() => {
      globalThis.dispatchEvent(new Event("focus"));
    });
    await click("Skip");
    await act(() => late.resolve(stale));
    assertEquals(titles(), [
      "Story 5",
      "Story 1",
      "Story 2",
      "Story 3",
      "Story 4",
    ]);
    await click("Read");
    await click("Close");
    assertEquals(titles(), [
      "Story 6",
      "Story 1",
      "Story 2",
      "Story 3",
      "Story 4",
    ]);
    while (items.length) {
      await click("Skip");
      assertEquals(
        titles().sort(),
        items.slice(0, 5).map((i) => i.title).sort(),
      );
    }
  } finally {
    await view.close();
  }
});

Deno.test("pilot merges 32 public and 13 private matches, isolates settings and clears Space data", async () => {
  const { PrivateBookmarks } = await import(
    "../../frontend/components/PrivateBookmarks.tsx"
  );
  const calls: string[] = [];
  const did = "did:plc:test";
  const view = await mount((path, init) => {
    calls.push(path);
    assertEquals(JSON.parse(String(init?.body)), { did, action: "list" });
    return Promise.resolve(
      calls.length === 1
        ? Response.json({
          connected: true,
          readOnly: false,
          bookmarks: Array.from({ length: 13 }, (_, i) => ({
            ...bookmark(String(i)),
            uri: "at:space/" + did + "/com.kipclip.bookmarks/personal/" + did +
              "/community.lexicon.bookmarks.bookmark/" + i,
            title: "Secret title",
            tags: ["Alpha", "Personal", "toread"],
            annotationCid: null,
          })),
        })
        : Response.json({ error: "Reconnect" }, { status: 403 }),
    );
  }, React.createElement(PrivateBookmarks, { empty: true }));
  try {
    await act(() => view.api.setSession({ did, handle: "test" }));
    assertEquals(calls, []);
    await act(() =>
      view.api.setSession({ did, handle: "test", privateBookmarks: true })
    );
    await act(() =>
      view.api.setBookmarks(
        Array.from(
          { length: 32 },
          (_, i) => ({ ...bookmark(String(i)), tags: ["alpha"] }),
        ),
      )
    );
    await act(() => view.api.toggleTag("Alpha"));
    assertEquals(view.api.filteredBookmarks.length, 45);
    assertEquals(view.api.bookmarks.length, 32);
    assertEquals(view.api.tags, []);
    const settings = JSON.stringify(view.root.toJSON());
    assertEquals(settings.includes("Secret title"), false);
    assertEquals(settings.includes("Export private JSON"), false);
    await act(() => view.api.personal.setFilter("private"));
    assertEquals(view.api.filteredBookmarks.length, 13);
    await act(() => view.api.personal.setFilter("public"));
    assertEquals(view.api.filteredBookmarks.length, 32);
    await act(() => view.api.personal.setFilter("all"));
    await act(() => view.api.toggleTag("Personal"));
    assertEquals(view.api.filteredBookmarks.length, 13);
    assertEquals(view.api.readingListBookmarks.length, 13);
    await act(() => view.api.personal.refresh());
    assertEquals(view.api.personal.bookmarks.length, 0);
    await act(() =>
      view.api.setSession({ did: "did:plc:other", handle: "other" })
    );
    assertEquals(view.api.personal.enabled, false);
    assertEquals(view.api.filteredBookmarks, []);
    assertEquals(calls, ["/api/private-bookmarks", "/api/private-bookmarks"]);
  } finally {
    await view.close();
  }
});

Deno.test("Add keeps a private draft private when authorization expires", async () => {
  const { AddBookmark } = await import(
    "../../frontend/components/AddBookmark.tsx"
  );
  const calls: string[] = [];
  const did = "did:plc:test";
  let write;
  const view = await mount(
    (path, init) => {
      if (path === "/api/preferences/domain-tags") {
        return Promise.resolve(Response.json({ rules: [] }));
      }
      calls.push(path);
      const body = JSON.parse(String(init?.body));
      if (body.action === "create") write = body;
      return Promise.resolve(
        calls.length === 1
          ? Response.json({ connected: true, readOnly: false, bookmarks: [] })
          : Response.json({ error: "Reconnect" }, { status: 403 }),
      );
    },
    React.createElement(AddBookmark, {
      availableTags: [],
      onClose: () => {
        throw Error("unexpected close");
      },
      onBookmarkAdded: () => {
        throw Error("public write");
      },
    }),
  );
  try {
    await act(() =>
      view.api.setSession({ did, handle: "test", privateBookmarks: true })
    );
    const root = view.root.root;
    await act(() =>
      root.findAllByProps({ name: "visibility" })[1].props.onChange()
    );
    const subject = "https://secret.test/story";
    await act(() =>
      root.findByProps({ id: "url" }).props.onChange({
        target: { value: subject },
      })
    );
    await act(() =>
      root.findByType("form").props.onSubmit({ preventDefault() {} })
    );
    assertEquals(write, {
      did,
      action: "create",
      item: { subject, title: "", tags: [], note: "" },
    });
    assertEquals(root.findByProps({ id: "url" }).props.value, subject);
    assertEquals(
      root.findAllByProps({ name: "visibility" })[1].props.checked,
      true,
    );
    assertEquals(calls, Array(3).fill("/api/private-bookmarks"));
  } finally {
    await view.close();
  }
});

Deno.test("pilot saves its default separately and a deliberate public override applies only once", async () => {
  const { PrivateBookmarks } = await import(
    "../../frontend/components/PrivateBookmarks.tsx"
  );
  const { AddBookmark } = await import(
    "../../frontend/components/AddBookmark.tsx"
  );
  const did = "did:plc:default";
  const writes: unknown[] = [];
  function Fixture() {
    const { session } = useApp();
    const [open, setOpen] = React.useState(false);
    if (!session) return null;
    return open
      ? (
        <AddBookmark
          availableTags={[]}
          onClose={() => setOpen(false)}
          onBookmarkAdded={() => setOpen(false)}
        />
      )
      : (
        <>
          <PrivateBookmarks empty={false} />
          <button type="button" id="open" onClick={() => setOpen(true)}>
            Add
          </button>
        </>
      );
  }
  const view = await mount((path, init) => {
    if (path === "/api/preferences/domain-tags") {
      return Promise.resolve(Response.json({ rules: [] }));
    }
    const body = JSON.parse(String(init?.body));
    if (path === "/api/private-bookmarks" && body.action === "list") {
      return Promise.resolve(
        Response.json({ connected: true, readOnly: false, bookmarks: [] }),
      );
    }
    writes.push([path, body]);
    return Promise.resolve(
      Response.json({
        bookmarkDefault: body.item,
        saved: true,
        bookmark: bookmark("public"),
      }),
    );
  }, React.createElement(Fixture));
  try {
    await act(() =>
      view.api.setSession({
        did,
        handle: "test",
        privateBookmarks: true,
        bookmarkDefault: "public",
      })
    );
    const root = view.root.root;
    const radio = (name: string, index: number) =>
      root.findAllByProps({ name })[index].props;
    await act(() => radio("bookmark-default", 1).onChange());
    assertEquals(radio("bookmark-default", 1).checked, true);
    const url = "https://example.test/choice";
    for (const override of [true, false]) {
      await act(() => root.findByProps({ id: "open" }).props.onClick());
      assertEquals(radio("visibility", 1).checked, true);
      if (override) await act(() => radio("visibility", 0).onChange());
      await act(() =>
        root.findByProps({ id: "url" }).props.onChange({
          target: { value: url },
        })
      );
      await act(() =>
        root.findByType("form").props.onSubmit({ preventDefault() {} })
      );
    }
    assertEquals(writes, [
      ["/api/private-bookmarks", {
        did,
        action: "setDefault",
        item: "private",
      }],
      ["/api/bookmarks", {
        did,
        visibility: "public",
        url,
        title: "",
        tags: [],
      }],
      ["/api/private-bookmarks", {
        did,
        action: "create",
        item: { subject: url, title: "", tags: [], note: "" },
      }],
    ]);
    await act(() =>
      view.api.setSession({ did: "did:plc:other", handle: "other" })
    );
    assertEquals(root.findAllByProps({ name: "bookmark-default" }).length, 0);
  } finally {
    await view.close();
  }
});

Deno.test("reader defaults to private on each dialog and retries without adding a public bookmark", async () => {
  const { ReaderSuggestions } = await import(
    "../../frontend/components/ReaderSuggestions.tsx"
  );
  const did = "did:plc:test";
  const item = {
    id: 1,
    title: "News",
    url: "https://story.test/post",
    rankedAt: "2026-12-30T12:00:00Z",
  };
  const writes: unknown[] = [];
  let saved = false;
  const view = await mount((path, init) => {
    if (path === "/api/private-bookmarks") {
      assertEquals(JSON.parse(String(init?.body)), { action: "list", did });
      return Promise.resolve(
        Response.json({
          connected: true,
          readOnly: false,
          bookmarks: saved
            ? [{
              ...bookmark("new"),
              uri: "at:space/test",
              subject: item.url,
              tags: ["toread"],
            }]
            : [],
        }),
      );
    }
    if (path === "/api/reader/suggestions/save") {
      writes.push(JSON.parse(String(init?.body)));
      if (writes.length === 1) {
        return Promise.resolve(new Response(null, { status: 503 }));
      }
      saved = true;
      return Promise.resolve(
        Response.json({ saved: true, visibility: "private" }),
      );
    }
    return Promise.resolve(Response.json({ items: saved ? [] : [item] }));
  }, React.createElement(ReaderSuggestions));
  const root = view.root.root;
  const click = (label: string) =>
    act(async () =>
      await root.findAllByType("button").find((b) =>
        b.children.includes(label)
      )!.props.onClick()
    );
  try {
    await act(() =>
      view.api.setSession({
        did,
        handle: "test",
        privateBookmarks: true,
        bookmarkDefault: "private",
      })
    );
    await click("Save for later");
    const visibility = () => root.findAllByProps({ name: "visibility" });
    assertEquals(visibility()[1].props.checked, true);
    await act(() => visibility()[0].props.onChange());
    assertEquals(visibility()[0].props.checked, true);
    await click("Cancel");
    assertEquals(writes, []);
    await click("Save for later");
    assertEquals(visibility()[1].props.checked, true);
    await click("Save privately");
    assertEquals(root.findAllByProps({ role: "alert" }).length, 1);
    assertEquals(view.api.readingListBookmarks.length, 0);
    await click("Save privately");
    assertEquals(
      writes,
      Array(2).fill({
        id: item.id,
        url: item.url,
        rankedAt: item.rankedAt,
        tag: "toread",
        did,
        visibility: "private",
        confirmPublic: false,
      }),
    );
    assertEquals(view.api.bookmarks, []);
    assertEquals(view.api.readingListBookmarks.map((b) => b.visibility), [
      "private",
    ]);
    assertEquals(root.findAllByType("article").length, 0);
  } finally {
    await view.close();
  }
});

Deno.test("imports use the account default per file and refresh only the chosen library", async () => {
  const did = "did:plc:test";
  const calls: string[] = [];
  const view = await mount((url, init) => {
    calls.push(url);
    if (url === "/api/private-bookmarks") {
      return Promise.resolve(
        Response.json({ connected: true, readOnly: false, bookmarks: [] }),
      );
    }
    if (url === "/api/initial-data") {
      return Promise.resolve(
        Response.json({ bookmarks: [], preferences: prefs, isSupporter: true }),
      );
    }
    if (url === "/api/tags") {
      return Promise.resolve(Response.json({ tags: [] }));
    }
    const headers = new Headers(init?.headers);
    assertEquals(headers.get("X-Kipclip-Did"), did);
    const privateSave = url.includes("private-");
    assertEquals(
      headers.get("X-Kipclip-Visibility"),
      privateSave ? "private" : "public",
    );
    if (url.endsWith("/process")) {
      return Promise.resolve(
        Response.json({
          success: true,
          done: true,
          result: {
            format: "pinboard",
            imported: 1,
            skipped: 0,
            failed: 0,
            total: 1,
          },
        }),
      );
    }
    return Promise.resolve(
      Response.json({
        success: true,
        jobId: privateSave ? "private-123" : "123",
        totalChunks: 1,
        toImport: 1,
        skipped: 0,
        format: "pinboard",
      }),
    );
  }, React.createElement(ImportBookmarks));
  try {
    await act(() =>
      view.api.setSession({
        did,
        handle: "test",
        privateBookmarks: true,
        bookmarkDefault: "private",
      })
    );
    await act(() => view.api.loadInitialData());
    const root = view.root.root;
    const radios = () => root.findAllByProps({ name: "visibility" });
    const run = async (label: string) => {
      await act(() =>
        root.findByProps({ type: "file" }).props.onChange({
          target: { files: [new File(["[]"], "pinboard.json")] },
        })
      );
      await act(() =>
        root.findAllByType("button").find((b) => b.children.includes(label))!
          .props.onClick()
      );
    };
    calls.length = 0;
    assertEquals(radios()[1].props.checked, true);
    await run("Import privately");
    assertEquals(calls, [
      "/api/private-import",
      "/api/import/private-123/process",
      "/api/private-bookmarks",
    ]);
    calls.length = 0;
    await act(() => radios()[0].props.onChange());
    await run("Import publicly");
    assertEquals(calls.slice(0, 2), ["/api/import", "/api/import/123/process"]);
    assertEquals(calls.includes("/api/initial-data"), true);
    assertEquals(radios()[1].props.checked, true);
  } finally {
    await view.close();
  }
});

Deno.test("private mutations update search and tags without reloading the library", async () => {
  const calls: string[] = [];
  const did = "did:plc:test";
  const item = {
    ...bookmark("saved"),
    title: "Test",
    note: "",
    annotationCid: null,
    tags: ["Personal"],
  };
  const view = await mount((_path, init) => {
    const { action, item: input } = JSON.parse(String(init?.body));
    calls.push(action);
    return Promise.resolve(Response.json(
      action === "list"
        ? { connected: true, readOnly: false, bookmarks: [] }
        : action === "delete"
        ? { saved: true, removed: input.uri }
        : {
          saved: true,
          bookmark: { ...input, cid: "new", title: "Fetched title" },
        },
    ));
  });
  try {
    await act(() =>
      view.api.setSession({ did, handle: "test", privateBookmarks: true })
    );
    await act(() => view.api.personal.mutate("create", item));
    await act(() => view.api.toggleTag("Personal"));
    assertEquals(view.api.filteredBookmarks.map((row) => row.title), [
      "Fetched title",
    ]);
    await act(() =>
      view.api.personal.mutate("edit", {
        ...item,
        tags: ["Personal", "toread"],
      })
    );
    assertEquals(view.api.personal.bookmarks.length, 1);
    assertEquals(view.api.readingListBookmarks.length, 1);
    await act(() => view.api.personal.mutate("delete", item));
    assertEquals(view.api.personal.bookmarks, []);
    assertEquals(calls, ["list", "create", "edit", "delete"]);
  } finally {
    await view.close();
  }
});

const pilot = { did: "did:plc:test", handle: "test", privateBookmarks: true };
const privateRow = {
  ...bookmark("same"),
  uri:
    "at:space/did:plc:test/com.kipclip.bookmarks/personal/did:plc:test/community.lexicon.bookmarks.bookmark/same",
  tags: ["Secret"],
  title: "Private title",
  note: "My note",
  annotationCid: "note",
};
Deno.test("bulk selects both copies of a URL and retries only the unconfirmed private delete", async () => {
  const calls: string[] = [];
  let attempts = 0;
  const view = await mount((path, init) => {
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (path === "/api/tags") {
      return Promise.resolve(Response.json({ tags: [] }));
    }
    calls.push(path);
    if (body.action === "list") {
      return Promise.resolve(
        Response.json({
          connected: true,
          readOnly: false,
          bookmarks: [privateRow],
        }),
      );
    }
    if (path === "/api/bookmarks/bulk") {
      assertEquals(body, { action: "delete", uris: [bookmark("same").uri] });
      return Promise.resolve(
        Response.json({ success: true, deletedUris: body.uris }),
      );
    }
    assertEquals(body.item.items, [{
      uri: privateRow.uri,
      cid: "same",
      annotationCid: "note",
    }]);
    assertEquals(body.item.change, { action: "delete" });
    attempts++;
    return Promise.resolve(
      Response.json({
        updated: [],
        removed: attempts === 1 ? [] : [privateRow.uri],
      }),
    );
  }, React.createElement(BookmarkList));
  const click = async (label: string) =>
    await act(() =>
      view.root.root.findAllByType("button").find((b: any) =>
        b.children.includes(label)
      ).props.onClick()
    );
  try {
    await act(() => view.api.setSession(pilot));
    await act(() => view.api.setBookmarks([bookmark("same")]));
    await act(() =>
      view.root.root.findByProps({ "aria-label": "Select bookmarks" }).props
        .onClick()
    );
    await act(() =>
      view.root.root.findByProps({
        "aria-label": "Select private bookmark Private title",
      }).props.onChange()
    );
    await click("Select All");
    await click("Delete");
    await click("Yes");
    assertEquals(view.api.bookmarks, []);
    assertEquals(view.api.personal.bookmarks.length, 1);
    await click("Retry failed");
    assertEquals(view.api.personal.bookmarks, []);
    assertEquals(calls, [
      "/api/private-bookmarks",
      "/api/bookmarks/bulk",
      "/api/private-bookmarks",
      "/api/private-bookmarks",
    ]);
  } finally {
    await view.close();
  }
});

Deno.test("private-only tag rename in both sidebar layouts follows the filter without public writes", async () => {
  const calls: string[] = [];
  const view = await mount((path, init) => {
    calls.push(path);
    const body = JSON.parse(String(init?.body));
    if (body.action === "list") {
      return Promise.resolve(
        Response.json({
          connected: true,
          readOnly: false,
          bookmarks: [privateRow],
        }),
      );
    }
    assertEquals(body.item.change, {
      action: "rename",
      from: "Secret",
      to: "Quiet reading",
    });
    return Promise.resolve(
      Response.json({
        updated: [{
          uri: privateRow.uri,
          cid: "next",
          tags: ["Quiet reading"],
        }],
        removed: [],
      }),
    );
  }, React.createElement(TagSidebar));
  try {
    await act(() => view.api.setSession(pilot));
    await act(() => view.api.toggleTag("Secret"));
    const edit = view.root.root.findAllByProps({
      "aria-label": "Edit tag Secret",
    });
    assertEquals(edit.length, 2);
    await act(() => edit[0].props.onClick({ stopPropagation() {} }));
    await act(() =>
      view.root.root.findByProps({ id: "tag-value" }).props.onChange({
        target: { value: "Quiet reading" },
      })
    );
    await act(() =>
      view.root.root.findByType("form").props.onSubmit({ preventDefault() {} })
    );
    assertEquals(view.api.tags, []);
    assertEquals(view.api.personal.bookmarks[0].note, "My note");
    assertEquals(view.api.personal.bookmarks[0].tags, ["Quiet reading"]);
    assertEquals(view.api.filteredBookmarks.length, 1);
    assertEquals([...view.api.selectedTags], ["quiet reading"]);
    assertEquals(calls, ["/api/private-bookmarks", "/api/private-bookmarks"]);
  } finally {
    toast.dismiss();
    await view.close();
  }
});

Deno.test("mixed tag rename keeps the public tag until all private matches succeed", async () => {
  const tag = {
    uri: "at://did:plc:test/com.kipclip.tag/x",
    cid: "old",
    value: "SECRET",
    createdAt: privateRow.createdAt,
  };
  const attempts: string[][] = [];
  const calls: string[] = [];
  let saved = 0;
  const view = await mount(
    (path, init) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      calls.push(path);
      if (body.action === "list") {
        return Promise.resolve(
          Response.json({
            connected: true,
            readOnly: false,
            bookmarks: [privateRow, {
              ...privateRow,
              uri: privateRow.uri + "2",
            }],
          }),
        );
      }
      if (body.action === "bulk") {
        attempts.push(body.item.items.map((row: any) => row.uri));
        const uri = body.item.items[0].uri;
        return Promise.resolve(
          Response.json({
            updated: [{ uri, cid: "changed", tags: ["updated"] }],
            removed: [],
          }),
        );
      }
      if (path === "/api/bookmarks") {
        return Promise.resolve(
          Response.json({ bookmarks: [] }),
        );
      }
      assertEquals(new Headers(init?.headers).get("X-Kipclip-Tag"), tag.uri);
      assertEquals(body, { value: "updated" });
      return Promise.resolve(
        Response.json({ tag: { ...tag, value: "updated" } }),
      );
    },
    React.createElement(EditTag, {
      tag,
      onClose: () => {},
      onTagUpdated: () => {
        saved++;
      },
      onTagDeleted: () => {},
    }),
  );
  const submit = async () =>
    await act(() =>
      view.root.root.findByType("form").props.onSubmit({ preventDefault() {} })
    );
  try {
    await act(() => view.api.setSession(pilot));
    await act(() => view.api.setTags([tag]));
    await act(() => view.api.personal.setFilter("public"));
    await act(() =>
      view.root.root.findByProps({ id: "tag-value" }).props.onChange({
        target: { value: "updated" },
      })
    );
    await submit();
    assertEquals(saved, 0);
    assertEquals(calls, ["/api/private-bookmarks", "/api/private-bookmarks"]);
    await submit();
    assertEquals(attempts, [[privateRow.uri, privateRow.uri + "2"], [
      privateRow.uri + "2",
    ]]);
    assertEquals(saved, 1);
    assertEquals(view.api.personal.bookmarks.map((row) => row.tags), [[
      "updated",
    ], ["updated"]]);
  } finally {
    await view.close();
  }
});

Deno.test("mixed tag addition never suggests or posts private data to public endpoints", async () => {
  const { TagInput } = await import("../../frontend/components/TagInput.tsx");
  const publicRow = bookmark("same");
  const publicRequests: unknown[] = [];
  const view = await mount((path, init) => {
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (path === "/api/tags") {
      return Promise.resolve(Response.json({ tags: [] }));
    }
    if (body.action === "list") {
      return Promise.resolve(
        Response.json({
          connected: true,
          readOnly: false,
          bookmarks: [privateRow],
        }),
      );
    }
    if (path === "/api/bookmarks/bulk") {
      publicRequests.push(body);
      return Promise.resolve(
        Response.json({ bookmarks: [{ ...publicRow, tags: ["Shared"] }] }),
      );
    }
    assertEquals(body.item.change, { action: "add-tags", tags: ["Shared"] });
    return Promise.resolve(
      Response.json({
        removed: [],
        updated: [{
          uri: privateRow.uri,
          cid: "new",
          tags: ["Secret", "Shared"],
        }],
      }),
    );
  }, React.createElement(BookmarkList));
  const click = async (label: string) =>
    await act(() =>
      view.root.root.findAllByType("button").find((b: any) =>
        b.children.includes(label)
      ).props.onClick()
    );
  try {
    await act(() => view.api.setSession(pilot));
    await act(() => view.api.setBookmarks([publicRow]));
    await act(() =>
      view.root.root.findByProps({ "aria-label": "Select bookmarks" }).props
        .onClick()
    );
    await act(() =>
      view.root.root.findByProps({
        "aria-label": "Select private bookmark Private title",
      }).props.onChange()
    );
    await click("Select All");
    await click("Add Tag");
    const tags = view.root.root.findByType(TagInput).props;
    assertEquals(tags.availableTags, []);
    assertEquals(tags.remember, false);
    await act(() => tags.onTagsChange(["Shared"]));
    await click("Add Tags");
    assertEquals(publicRequests, [{
      action: "add-tags",
      uris: [publicRow.uri],
      tags: ["Shared"],
    }]);
    assertEquals(view.api.bookmarks[0].tags, ["Shared"]);
    assertEquals(view.api.personal.bookmarks[0].tags, ["Secret", "Shared"]);
  } finally {
    await view.close();
  }
});

Deno.test("export starts public, includes private only by choice and discards late account downloads", async () => {
  const { ExportBookmarks } = await import(
    "../../frontend/components/ExportBookmarks.tsx"
  );
  const pending = deferred<Response>();
  const requests: unknown[] = [];
  const view = await mount((path, init) => {
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (path === "/api/private-bookmarks") {
      return Promise.resolve(
        Response.json({
          connected: true,
          readOnly: true,
          bookmarks: [privateRow],
        }),
      );
    }
    requests.push(body);
    if (requests.length === 1) {
      return Promise.resolve(
        Response.json({ error: "Incomplete library" }, { status: 502 }),
      );
    }
    return pending.promise;
  }, React.createElement(ExportBookmarks, { onManage: () => {} }));
  const root = view.root.root;
  const choices = () => root.findAllByProps({ name: "export-scope" });
  const download = () => root.findByType("button").props.onClick();
  let creations = 0;
  Object.assign(view.doc, {
    createElement() {
      creations++;
      throw Error("Unexpected download");
    },
  });
  try {
    await act(() =>
      view.api.setSession({ did: pilot.did, handle: pilot.handle })
    );
    assertEquals(choices().length, 0);
    await act(() => view.api.setSession(pilot));
    assertEquals(choices().map((n: any) => n.props.checked), [
      true,
      false,
      false,
    ]);
    assertEquals(root.findByType("select").props.value, "html");
    await act(() => choices()[2].props.onChange());
    assertEquals(root.findByType("select").props.value, "json");
    await act(() => download());
    assertEquals(root.findByProps({ role: "alert" }).children, [
      "Incomplete library",
    ]);
    await act(() => choices()[1].props.onChange());
    await act(() =>
      root.findByType("select").props.onChange({ target: { value: "html" } })
    );
    assertEquals(
      JSON.stringify(view.root.toJSON()).includes(
        "can make private links public",
      ),
      true,
    );
    let outstanding!: Promise<void>;
    await act(() => {
      outstanding = download();
    });
    await act(() =>
      view.api.setSession({ did: "did:plc:other", handle: "other" })
    );
    pending.resolve(
      new Response("secret", {
        headers: {
          "content-disposition":
            'attachment; filename="kipclip-private-bookmarks.html"',
        },
      }),
    );
    await act(() => outstanding);
    assertEquals(creations, 0);
    assertEquals(requests, [{ did: pilot.did, scope: "all", format: "json" }, {
      did: pilot.did,
      scope: "private",
      format: "html",
    }]);
  } finally {
    await view.close();
  }
});

Deno.test("disconnected private export cannot silently download public bookmarks", async () => {
  const { ExportBookmarks } = await import(
    "../../frontend/components/ExportBookmarks.tsx"
  );
  const calls: string[] = [];
  let managed = false;
  const view = await mount(
    (path) => {
      calls.push(path);
      return Promise.resolve(
        Response.json({ connected: false, readOnly: false }),
      );
    },
    React.createElement(ExportBookmarks, {
      onManage: () => {
        managed = true;
      },
    }),
  );
  try {
    await act(() => view.api.setSession(pilot));
    const root = view.root.root;
    await act(() => root.findByProps({ value: "private" }).props.onChange());
    const buttons = root.findAllByType("button");
    assertEquals(buttons[1].props.disabled, true);
    await act(() => buttons[0].props.onClick());
    assertEquals(managed, true);
    assertEquals(calls, ["/api/private-bookmarks"]);
  } finally {
    await view.close();
  }
});
