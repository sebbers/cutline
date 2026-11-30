import { useEffect, useState, useSyncExternalStore } from "react";

import { useServices } from "../app/services";
import { ExportFeed, type ExportFeedSnapshot } from "./exportFeed";

/** Live exports of one project (see ExportFeed). The feed is created once per mount. */
export function useExportFeed(projectId: string): { feed: ExportFeed; snapshot: ExportFeedSnapshot } {
  const services = useServices();
  const [feed] = useState(
    () =>
      new ExportFeed({
        projectId,
        createEventSource: services.createEventSource,
        fetchExport: (id, signal) => services.api.getExport(id, { signal }),
        ...services.feed,
      }),
  );
  useEffect(() => {
    feed.start();
    return () => {
      feed.stop();
    };
  }, [feed]);
  const snapshot = useSyncExternalStore(feed.subscribe, feed.getSnapshot);
  return { feed, snapshot };
}
