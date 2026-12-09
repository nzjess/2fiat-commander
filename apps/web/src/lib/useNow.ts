import { useEffect, useState } from "react";

/** The current time, ticking every `ms`, so a relative time like "5 minutes ago" keeps up. */
export function useNow(ms: number) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(timer);
  }, [ms]);
  return now;
}
