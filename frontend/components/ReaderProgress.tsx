import { useEffect, useState } from "react";
import { apiGet } from "../utils/api.ts";

interface Progress {
  discovered: number;
  saved: number;
  pending: number;
  ranked: number;
  up: number;
  down: number;
  paired: number;
  model: number | null;
  baseline: number | null;
  running: boolean;
  lastSuccess: string | null;
}

export function ReaderProgress() {
  const [data, setData] = useState<Progress | null>(null);
  const [failed, setFailed] = useState(false);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    let active = true;
    const load = () =>
      void apiGet("/api/reader/progress").then(async (response) => {
        if (!response.ok) throw Error();
        const value = await response.json();
        if (active) {
          setData(value);
          setFailed(false);
        }
      }).catch(() => {
        if (active) setFailed(true);
      });
    const reset = () => {
      setData(null);
      setRefresh((r) => r + 1);
    };
    load();
    globalThis.addEventListener("focus", load);
    globalThis.addEventListener("reader-reset", reset);
    return () => {
      active = false;
      globalThis.removeEventListener("focus", load);
      globalThis.removeEventListener("reader-reset", reset);
    };
  }, [refresh]);
  return (
    <section
      className="space-y-4 rounded-xl border border-gray-200 p-4"
      aria-label="Reader activity"
    >
      <div className="flex items-center justify-between gap-2">
        <h4 className="font-semibold">Reader activity</h4>
        <button
          type="button"
          className="text-sm text-gray-700 underline"
          onClick={() => setRefresh((r) => r + 1)}
        >
          Refresh
        </button>
      </div>
      {failed
        ? <p role="alert">Could not load reader activity. Try refreshing.</p>
        : !data
        ? <p role="status">Loading activity…</p>
        : (
          <>
            <dl className="grid grid-cols-2 sm:grid-cols-3 gap-3">
              {Object.entries({
                "Links discovered": data.discovered,
                "Suggestions left": data.pending,
                "Saved for later": data.saved,
                "Articles ranked": data.ranked,
                "Thumbs up": data.up,
                "Thumbs down": data.down,
              }).map(([name, value]) => (
                <div key={name} className="rounded-lg bg-gray-50 px-3 py-2">
                  <dt className="text-xs text-gray-600">{name}</dt>
                  <dd className="font-semibold text-xl text-gray-900">
                    {value}
                  </dd>
                </div>
              ))}
            </dl>
            <p className="text-sm text-gray-600">
              {!data.running
                ? "Ranking is paused."
                : data.lastSuccess
                ? "Last successful ranking · " +
                  new Date(data.lastSuccess).toLocaleString()
                : "Waiting for the first scheduled batch."}
            </p>
            <div className="border-t pt-3 space-y-2">
              <h5 className="font-medium">
                How well do recommendations match your ratings?
              </h5>
              <p className="text-sm text-gray-600">
                The reader and a keyword baseline score the same articles before
                you rate them. Only your first vote per article counts. Your
                first vote starts personalization.
              </p>
              {data.model !== null && data.baseline !== null
                ? (
                  <>
                    <div className="space-y-2">
                      {([["Reader", data.model], [
                        "Keyword baseline",
                        data.baseline,
                      ]] as const).map(([label, score]) => (
                        <div key={label}>
                          <div className="flex justify-between text-sm font-medium">
                            <span>{label}</span>
                            <span>{Math.round(score * 100)}%</span>
                          </div>
                          <div className="h-2 rounded-full bg-gray-100 overflow-hidden mt-1">
                            <div
                              className={label === "Reader"
                                ? "h-full bg-teal-700"
                                : "h-full bg-gray-500"}
                              style={{ width: score * 100 + "%" }}
                            />
                          </div>
                        </div>
                      ))}
                    </div>
                    <p className="text-sm text-gray-600">
                      How often a thumbs-up ranked above a thumbs-down. Ties
                      count half. Based on {data.paired}{" "}
                      rated articles.{data.paired < 20
                        ? " Early results can change quickly."
                        : ""}
                    </p>
                  </>
                )
                : (
                  <p className="text-sm text-gray-700 bg-gray-50 rounded-lg p-3">
                    {data.paired}{" "}
                    rated articles with both scores. A comparison needs at least
                    one thumbs-up and one thumbs-down on articles scored after
                    personalization started.
                  </p>
                )}
            </div>
          </>
        )}
    </section>
  );
}
