/**
 * Fetch and parse the peaks file at `media.peaks_url`.
 *
 * The URL is presigned and refreshed in the background (core/mediaUrls.ts), so its query
 * string changes every so often while the file stays the same. The file is fetched once per
 * object path; a new signature for the same path doesn't refetch. After a failure (an
 * expired signature, a network error), the next URL the store gets is tried, and "Retry"
 * tries the current one again.
 */
import { useEffect, useState } from "react";

import { parsePeaks, PeaksError } from "./peaks";
import { buildPyramid, type Pyramid } from "./pyramid";

export type PeaksLoad =
  | { readonly status: "pending" }
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly pyramid: Pyramid }
  | { readonly status: "error"; readonly message: string };

/** The URL without its query (the signature): the identity of the file. */
export function peaksKey(url: string): string {
  const q = url.indexOf("?");
  return q < 0 ? url : url.slice(0, q);
}

export type FetchPeaks = (url: string, init: { signal: AbortSignal }) => Promise<ArrayBuffer>;

const defaultFetch: FetchPeaks = async (url, init) => {
  const response = await fetch(url, { signal: init.signal });
  if (!response.ok) throw new Error(`the server answered ${response.status}`);
  return response.arrayBuffer();
};

interface Loaded {
  readonly key: string;
  readonly pyramid: Pyramid;
}

interface Failed {
  readonly url: string;
  readonly attempt: number;
  readonly message: string;
}

export function usePeaks(url: string | null, fetchPeaks: FetchPeaks = defaultFetch): PeaksLoad & { retry: () => void } {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [failed, setFailed] = useState<Failed | null>(null);
  const [attempt, setAttempt] = useState(0);

  const key = url === null ? null : peaksKey(url);
  const have = loaded !== null && loaded.key === key;

  useEffect(() => {
    if (url === null || have) return;
    const controller = new AbortController();
    fetchPeaks(url, { signal: controller.signal })
      .then((buf) => {
        const pyramid = buildPyramid(parsePeaks(buf));
        if (!controller.signal.aborted) setLoaded({ key: peaksKey(url), pyramid });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        const message =
          error instanceof PeaksError
            ? error.message
            : `Couldn't load the waveform (${error instanceof Error ? error.message : String(error)}).`;
        setFailed({ url, attempt, message });
      });
    return () => {
      controller.abort();
    };
  }, [url, have, attempt, fetchPeaks]);

  const retry = () => {
    setAttempt((n) => n + 1);
  };

  if (loaded !== null && (have || url === null)) return { status: "ready", pyramid: loaded.pyramid, retry };
  if (url === null) return { status: "pending", retry };
  if (failed !== null && failed.url === url && failed.attempt === attempt) {
    return { status: "error", message: failed.message, retry };
  }
  return { status: "loading", retry };
}
