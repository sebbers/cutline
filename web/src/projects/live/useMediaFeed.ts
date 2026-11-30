import { useEffect, useState, useSyncExternalStore } from "react";

import type { Media } from "../../api/types";
import { useServices } from "../../app/services";
import { MediaFeed, type FeedSnapshot } from "./mediaFeed";

/**
 * Live status for one media item. Mount it with `key={media.id}`: the feed is created once
 * per mount and keeps the first `initialMedia` and `jobId` it was given.
 */
export function useMediaFeed(initialMedia: Media, jobId: string | null): FeedSnapshot {
  const services = useServices();
  const [feed] = useState(
    () =>
      new MediaFeed({
        mediaId: initialMedia.id,
        jobId,
        initialMedia,
        createEventSource: services.createEventSource,
        fetchMedia: (id, signal) => services.api.getMedia(id, { signal }),
        fetchJob: (id, signal) => services.api.getJob(id, { signal }),
        ...services.feed,
      }),
  );

  useEffect(() => {
    feed.start();
    return () => {
      feed.stop();
    };
  }, [feed]);

  return useSyncExternalStore(feed.subscribe, feed.getSnapshot);
}
