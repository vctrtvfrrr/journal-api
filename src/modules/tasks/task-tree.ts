import { sql } from "drizzle-orm";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql/postgres";
import { problem } from "../../http/problem";
import { isProjectNotDeleted } from "../projects/projects";

const MAX_LEVELS = 4;

// Any constant works: it only has to be the same for every write that changes the tree.
const TREE_LOCK_KEY = 0x7461736b;

type Executor = Pick<BunSQLDatabase, "execute">;

// Held until the transaction ends, so concurrent moves cannot combine into a cycle or a fifth level.
export async function lockTree(tx: Executor) {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(${TREE_LOCK_KEY})`);
}

export async function parentRejection(tx: Executor, taskId: string, parentId: string | null) {
  if (parentId === null) return undefined;
  if (parentId === taskId) return parentRejected(CYCLE);

  const [parent] = await tx.execute<{ ancestor_ids: string[]; level: number }>(sql`
    WITH RECURSIVE ancestors(id, parent_id, level) AS (
      SELECT id, parent_id, 1 FROM tasks WHERE id = ${parentId} AND deleted_at IS NULL
      UNION ALL
      SELECT tasks.id, tasks.parent_id, ancestors.level + 1
      FROM tasks JOIN ancestors ON tasks.id = ancestors.parent_id
      WHERE ancestors.level <= ${MAX_LEVELS}
    )
    SELECT array_agg(id::text) AS ancestor_ids, max(level)::int AS level FROM ancestors
  `);
  if (!parent?.ancestor_ids) return parentRejected(`Task ${parentId} does not exist.`);
  if (parent.ancestor_ids.includes(taskId)) return parentRejected(CYCLE);

  if (parent.level + (await subtreeHeight(tx, taskId)) > MAX_LEVELS) {
    return parentRejected("Tasks nest up to four levels deep.");
  }
}

export async function deleteSubtree(tx: Executor, taskId: string) {
  const deleted = await tx.execute(sql`
    WITH RECURSIVE subtree(id) AS (
      SELECT id FROM tasks WHERE id = ${taskId} AND deleted_at IS NULL
      UNION ALL
      SELECT tasks.id FROM tasks JOIN subtree ON tasks.parent_id = subtree.id
      WHERE tasks.deleted_at IS NULL
    )
    UPDATE tasks SET deleted_at = statement_timestamp() WHERE id IN (SELECT id FROM subtree) RETURNING id
  `);
  return deleted.length;
}

export async function projectRejection(
  tx: Executor & Pick<BunSQLDatabase, "select">,
  projectId: string | undefined,
  parentId: string | null,
) {
  if (projectId === undefined) return undefined;

  if (!(await isProjectNotDeleted(tx, projectId)))
    return projectRejected(`Project ${projectId} does not exist or was deleted.`);

  if (parentId === null) return undefined;
  const parentProject = await projectOfTask(tx, parentId);
  if (parentProject !== projectId) {
    return projectRejected(`A Subtask must be in the Project of its parent, ${parentProject}.`);
  }
}

export async function projectOfTask(tx: Executor, taskId: string) {
  const [task] = await tx.execute<{ project_id: string }>(
    sql`SELECT project_id FROM tasks WHERE id = ${taskId}`,
  );
  return task?.project_id;
}

export async function moveSubtreeToProject(tx: Executor, taskId: string, projectId: string) {
  await tx.execute(sql`
    WITH RECURSIVE subtree(id) AS (
      SELECT id FROM tasks WHERE parent_id = ${taskId} AND deleted_at IS NULL
      UNION ALL
      SELECT tasks.id FROM tasks JOIN subtree ON tasks.parent_id = subtree.id
      WHERE tasks.deleted_at IS NULL
    )
    UPDATE tasks SET project_id = ${projectId}
    WHERE id IN (SELECT id FROM subtree) AND project_id <> ${projectId}
  `);
}

async function subtreeHeight(tx: Executor, taskId: string) {
  const [subtree] = await tx.execute<{ height: number | null }>(sql`
    WITH RECURSIVE subtree(id, depth) AS (
      SELECT id, 1 FROM tasks WHERE id = ${taskId} AND deleted_at IS NULL
      UNION ALL
      SELECT tasks.id, subtree.depth + 1 FROM tasks JOIN subtree ON tasks.parent_id = subtree.id
      WHERE tasks.deleted_at IS NULL AND subtree.depth <= ${MAX_LEVELS}
    )
    SELECT max(depth)::int AS height FROM subtree
  `);
  return subtree?.height ?? 1;
}

const CYCLE = "A Task cannot be under itself or one of its Subtasks.";

function parentRejected(detail: string) {
  return problem(422, "The parent Task cannot be used.", {
    errors: [{ pointer: "#/parent_id", detail }],
  });
}

function projectRejected(detail: string) {
  return problem(422, "The Project cannot be used.", {
    errors: [{ pointer: "#/project_id", detail }],
  });
}
