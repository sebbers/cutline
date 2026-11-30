/**
 * The public share page, `/s/:token`. No sign-in. It plays the rendered export (a plain
 * file, so the native player), shows its captions with a <track>, and a transcript of the
 * kept words that highlights during playback and seeks on click. The data comes from
 * GET /v1/public/share/{token}, which never carries the source or a cut word.
 *
 * The presigned URLs expire, so the page refetches shortly before `expires_at` and swaps
 * the URLs in without losing the playback position. Owned by Track I.
 */
import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { useParams } from "react-router";

import type { PublicShare } from "../api/client";
import { ApiError, describeError } from "../api/errors";
import { focusOnMount } from "../app/focus";
import { Spinner } from "../app/FullPage";
import { useServices } from "../app/services";
import { Wordmark } from "../app/Wordmark";
import styles from "./SharePage.module.css";
import { refetchDelayMs, wordAt } from "./transcriptSync";

type Load =
  | { status: "loading" }
  | { status: "notFound" }
  | { status: "error"; message: string }
  | { status: "ready"; share: PublicShare };

const RETRY_MS = 30_000;

export function SharePage() {
  const { token = "" } = useParams();
  const { api } = useServices();
  const [load, setLoad] = useState<Load>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const ready = load.status === "ready" ? load.share : null;
  const retryTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // Whether something is already playing, read by the fetch's error handler.
  const hasShare = useRef(false);
  useEffect(() => {
    hasShare.current = ready !== null;
  });

  useEffect(() => {
    const controller = new AbortController();
    api.getPublicShare(token, { signal: controller.signal }).then(
      (share) => {
        setLoad({ status: "ready", share });
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        // 422 is a token that can't exist (wrong length): the same dead link as an unknown one.
        if (error instanceof ApiError && (error.status === 404 || error.status === 422)) {
          setLoad({ status: "notFound" });
          return;
        }
        if (!hasShare.current) {
          setLoad({ status: "error", message: describeError(error) });
          return;
        }
        // A failed refresh keeps playing what it has and tries again later.
        clearTimeout(retryTimer.current);
        retryTimer.current = setTimeout(() => {
          setAttempt((n) => n + 1);
        }, RETRY_MS);
      },
    );
    return () => {
      controller.abort();
    };
  }, [api, token, attempt]);

  useEffect(
    () => () => {
      clearTimeout(retryTimer.current);
    },
    [],
  );

  // Don't tell the hosts this page loads from (the bucket) its URL, which holds the token.
  useEffect(() => {
    const meta = document.createElement("meta");
    meta.name = "referrer";
    meta.content = "no-referrer";
    document.head.appendChild(meta);
    return () => {
      meta.remove();
    };
  }, []);

  // Refetch before the presigned URLs expire.
  const expiresAt = ready?.expires_at;
  useEffect(() => {
    if (expiresAt === undefined) return;
    const timer = setTimeout(() => {
      setAttempt((n) => n + 1);
    }, refetchDelayMs(expiresAt, Date.now()));
    return () => {
      clearTimeout(timer);
    };
  }, [expiresAt]);

  useEffect(() => {
    if (ready !== null) document.title = `${ready.title} · Cutline`;
  }, [ready]);

  return (
    <div className={styles.page}>
      <main className={styles.main}>
        {load.status === "loading" && (
          <div className={styles.center}>
            <Spinner label="Loading" />
          </div>
        )}
        {load.status === "notFound" && (
          <div className={styles.center}>
            <h1 ref={focusOnMount} tabIndex={-1} className={styles.title}>
              This link doesn't work
            </h1>
            <p className="muted">It may have been revoked by its owner, or the address is mistyped.</p>
          </div>
        )}
        {load.status === "error" && (
          <div className={styles.center}>
            <h1 ref={focusOnMount} tabIndex={-1} className={styles.title}>
              Couldn't load this edit
            </h1>
            <p className="notice notice-error" role="alert">
              {load.message}
            </p>
            <button
              type="button"
              className="btn"
              onClick={() => {
                clearTimeout(retryTimer.current);
                setLoad({ status: "loading" });
                setAttempt((n) => n + 1);
              }}
            >
              Try again
            </button>
          </div>
        )}
        {ready !== null && <ShareView share={ready} />}
      </main>
      <footer className={styles.footer}>
        <a href="/" className={styles.madeWith}>
          Made with <Wordmark />
        </a>
      </footer>
    </div>
  );
}

function ShareView({ share }: { share: PublicShare }) {
  const mediaRef = useRef<HTMLVideoElement & HTMLAudioElement>(null);
  const wordRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const active = useRef(-1);
  // Where playback was, so new URLs from a refetch continue from there.
  const position = useRef<{ time: number; playing: boolean }>({ time: 0, playing: false });
  const loadedSrc = useRef<string | null>(null);
  const [focusIndex, setFocusIndex] = useState(0);
  const { words, media } = share;
  const src = media.playback_url;

  const highlight = useCallback(
    (ms: number, scroll: boolean) => {
      const next = wordAt(words, ms);
      if (next === active.current) return;
      const previous = wordRefs.current[active.current];
      if (previous) {
        previous.removeAttribute("data-active");
        previous.removeAttribute("aria-current");
      }
      active.current = next;
      const el = wordRefs.current[next];
      if (el) {
        el.setAttribute("data-active", "true");
        el.setAttribute("aria-current", "true");
        if (scroll && typeof el.scrollIntoView === "function") el.scrollIntoView({ block: "nearest" });
      }
    },
    [words],
  );

  const remember = () => {
    const el = mediaRef.current;
    // Not while a new source is loading (readyState 0): its reset isn't the viewer's position.
    if (el !== null && el.readyState >= 1 && loadedSrc.current === el.currentSrc) {
      position.current = { time: el.currentTime, playing: !el.paused };
    }
  };

  const onTimeUpdate = () => {
    const el = mediaRef.current;
    if (el === null) return;
    remember();
    highlight(el.currentTime * 1000, !el.paused);
  };

  const onLoadedMetadata = () => {
    const el = mediaRef.current;
    if (el === null) return;
    const swapped = loadedSrc.current !== null && loadedSrc.current !== el.currentSrc;
    loadedSrc.current = el.currentSrc;
    if (!swapped) return;
    const { time, playing } = position.current;
    el.currentTime = time;
    if (playing) void el.play().catch(() => undefined);
  };

  const seek = (index: number) => {
    const el = mediaRef.current;
    const word = words[index];
    if (el === null || word === undefined) return;
    el.currentTime = word.start_ms / 1000;
    setFocusIndex(index);
    highlight(word.start_ms, false);
  };

  const onWordsKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 0;
    const target =
      event.key === "Home" ? 0 : event.key === "End" ? words.length - 1 : step !== 0 ? focusIndex + step : null;
    if (target === null) return;
    event.preventDefault();
    const clamped = Math.min(words.length - 1, Math.max(0, target));
    setFocusIndex(clamped);
    wordRefs.current[clamped]?.focus();
  };

  const common = {
    ref: mediaRef,
    src,
    controls: true,
    preload: "metadata" as const,
    crossOrigin: "anonymous" as const,
    onTimeUpdate,
    onSeeked: onTimeUpdate,
    onPlay: remember,
    onPause: remember,
    onLoadedMetadata,
    "aria-label": share.title,
  };
  const track =
    share.captions_url != null ? (
      <track kind="captions" src={share.captions_url} srcLang={share.language ?? "en"} label="Captions" default />
    ) : null;
  const ratio = media.width != null && media.height != null ? `${String(media.width)} / ${String(media.height)}` : undefined;

  return (
    <article className={styles.share}>
      <h1 ref={focusOnMount} tabIndex={-1} className={styles.title}>
        {share.title}
      </h1>
      {media.has_video ? (
        <div className={styles.videoFrame} style={ratio === undefined ? undefined : { aspectRatio: ratio }}>
          <video {...common} playsInline className={styles.video} data-testid="share-media">
            {track}
          </video>
        </div>
      ) : (
        <audio {...common} className={styles.audio} data-testid="share-media">
          {track}
        </audio>
      )}
      {words.length > 0 && (
        <section className={styles.transcript} aria-label="Transcript">
          <h2 className="visually-hidden">Transcript</h2>
          <p className={`muted ${styles.help}`}>Select a word to play from there.</p>
          <div className={styles.words} onKeyDown={onWordsKeyDown} role="group" aria-label="Words">
            {words.map((word, i) => (
              <button
                // Words have no id by design (no index is ever sent); their order is fixed.
                key={i}
                ref={(el) => {
                  wordRefs.current[i] = el;
                }}
                type="button"
                className={styles.word}
                tabIndex={i === focusIndex ? 0 : -1}
                onClick={() => {
                  seek(i);
                }}
              >
                {word.text}
              </button>
            ))}
          </div>
        </section>
      )}
    </article>
  );
}
