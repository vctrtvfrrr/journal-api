import { type SQL, and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { periodEndsAfter } from "../../db/date-precision";
import { problem } from "../../http/problem";
import { lastMinuteOf, parseDateBounds, type StoredDate } from "../../lib/partial-date";
import { projectId } from "../projects/projects";
import { taskStatus, tasks } from "./tasks.table";

type TaskStatus = (typeof taskStatus.enumValues)[number];

export interface TaskFilters {
  projectId?: string;
  from?: StoredDate;
  to?: StoredDate;
  statuses?: TaskStatus[];
}

const SINGLE_VALUE_PARAMS = ["project", "from", "to"] as const;

const statusesSchema = z.array(z.enum(taskStatus.enumValues)).min(1);

export function parseTaskFilters(params: URLSearchParams): TaskFilters | Response {
  for (const name of SINGLE_VALUE_PARAMS) {
    if (params.getAll(name).length > 1) {
      return problem(400, `The ${name} query parameter must not be repeated.`);
    }
  }

  const filters: TaskFilters = {};
  const project = params.get("project");
  if (project !== null) {
    const parsed = projectId.safeParse(project);
    if (!parsed.success)
      return problem(400, "The project query parameter must be a Project UUIDv7.");
    filters.projectId = parsed.data;
  }

  if (params.has("status")) {
    const statuses = statusesSchema.safeParse(params.getAll("status"));
    if (!statuses.success) {
      return problem(400, "The status query parameter must be todo, doing or done.");
    }
    filters.statuses = statuses.data;
  }

  const bounds = parseDateBounds(params, "2026-11-28");
  if (bounds instanceof Response) return bounds;
  return { ...filters, ...bounds };
}

export function taskFilterCondition({
  projectId,
  from,
  to,
  statuses,
}: TaskFilters): SQL | undefined {
  const inProject = projectId === undefined ? undefined : eq(tasks.project_id, projectId);
  const rootMatches = and(
    statuses === undefined ? undefined : inArray(tasks.status, statuses),
    from === undefined ? undefined : periodEndsAfter(tasks.date, tasks.date_precision, from.date),
    to === undefined ? undefined : sql`${tasks.date} <= ${lastMinuteOf(to)}::timestamp`,
  );
  if (rootMatches === undefined) return inProject;

  return sql`${tasks.id} IN (
    WITH RECURSIVE matching_trees(id) AS (
      SELECT ${tasks.id} FROM ${tasks}
      WHERE ${tasks.parent_id} IS NULL AND ${tasks.deleted_at} IS NULL AND ${and(inProject, rootMatches)}
      UNION ALL
      SELECT ${tasks.id} FROM ${tasks} JOIN matching_trees ON ${tasks.parent_id} = matching_trees.id
      WHERE ${tasks.deleted_at} IS NULL
    )
    SELECT id FROM matching_trees
  )`;
}
