import { useEffect, useState } from 'react';

/** The time, anew every `ms` while `on`, for a duration or a countdown that moves with it; standing still otherwise. */
export function useNow(ms: number, on = true) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!on) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(timer);
  }, [ms, on]);
  return now;
}
