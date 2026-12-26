/**
 * Brain V1 Slice 5 — cross-session "what's next" planner wiring.
 *
 * Reuses the existing ActionPlanner / verifyPlanCompletion from
 * litt-intelligence/action-loop.ts (previously dead code relative to the
 * main chat loop) instead of building a second planner. New logic here is
 * ONLY the cross-session read of the brain_tasks store.
 */

import {
  ActionPlanner,
  verifyPlanCompletion,
} from "@/lib/litt-intelligence/action-loop";
import type { LiTTActionPlan } from "@/lib/litt-intelligence/types";
import {
  actionableTasks,
  listBrainTasks,
  type BrainTask,
  type BrainTasksClient,
} from "./brain-tasks";

export interface NextTasksResult {
  tasks: BrainTask[];
  plan: LiTTActionPlan;
  completion: ReturnType<typeof verifyPlanCompletion>;
  parked: BrainTask[];
}

/**
 * Read the user's actionable tasks across sessions and express them through
 * the existing ActionPlanner plan shape (priority order preserved).
 */
export async function getNextTasksWithPlan(
  ownerId: string,
  projectId: string,
  options: { client: BrainTasksClient; limit?: number },
): Promise<NextTasksResult> {
  const all = await listBrainTasks(options.client, ownerId, projectId);
  const tasks = actionableTasks(all).slice(0, options.limit ?? 5);
  const parked = all.filter((t) => t.parked || t.status === "parked");

  const planner = new ActionPlanner();
  const plan = planner.createPlan(
    ownerId,
    projectId,
    tasks.length > 0 ? `Next tasks: ${tasks[0].title}` : "No actionable tasks",
    tasks.map((task) => ({
      toolId: "brain.task.read",
      inputs: {
        taskId: task.id,
        title: task.title,
        nextStep: task.nextStep ?? "",
        blockedOn: task.blockedOn ?? "",
      },
      expectedOutput: task.title,
      requiredCapability: "planning",
      risk: "none" as const,
      rollbackAction: "",
      verificationAction: "",
      dependencies: [],
      maxAttempts: 1,
    })),
    [],
  );
  const completion = verifyPlanCompletion(plan);

  return { tasks, plan, completion, parked };
}
