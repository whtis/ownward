import { loadTasks, startWork, updateTask } from "./dispatch.ts";
import { writeFlightRecord } from "./flight-record.ts";

/** CLI composition adapter. */
export const devCliService = Object.freeze({
  loadTasks,
  startWork,
  updateTask,
  writeFlightRecord,
});
