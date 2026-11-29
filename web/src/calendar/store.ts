import { useEffect, useRef, useState } from "preact/hooks";
import { getJSON } from "../api.ts";
import { currentTimeZone } from "../time.ts";
import type { AutomationCalendarOverview } from "./types.ts";
export function useCalendar(from: string, days: number) {
  const timezone = (currentTimeZone() || Intl.DateTimeFormat().resolvedOptions().timeZone), key = `${from}/${days}/${timezone}`;
  const [state, setState] = useState<{ key: string; data?: AutomationCalendarOverview; error?: string; loading: boolean }>({ key, loading: true });
  const request = useRef(0), alive = useRef(true);
  const load = async () => {
    const n = ++request.current;
    setState((s) => ({ ...(s.key === key ? s : {}), key, loading: true, error: undefined }));
    try {
      const data = await getJSON<AutomationCalendarOverview>(`/api/role-automations/calendar?${new URLSearchParams({ from, days: String(days), timezone })}`);
      if (!data || !Array.isArray(data.entries) || !Array.isArray(data.issues) || !Array.isArray(data.rules) || !Array.isArray(data.roles) || !Array.isArray(data.summaries)) throw new Error("角色安排响应格式不正确");
      if (alive.current && n === request.current) setState({ key, data, loading: false });
    } catch (e) { if (alive.current && n === request.current) setState((s) => ({ ...s, key, error: String((e as Error).message), loading: false })); }
  };
  useEffect(() => { alive.current = true; void load(); const timer = setInterval(() => void load(), 30_000); return () => { alive.current = false; ++request.current; clearInterval(timer); }; }, [key]);
  return { data: state.key === key ? state.data : undefined, error: state.key === key ? state.error : undefined, loading: state.key !== key || state.loading, reload: load, timezone };
}
export function useNow() { const [now, setNow] = useState(Date.now()); useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 30_000); return () => clearInterval(timer); }, []); return now; }
