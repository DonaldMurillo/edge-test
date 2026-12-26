export enum Priority {
  Low = 1,
  Medium = 2,
  High = 3,
}

export interface TaskItem<T = string> {
  id: number;
  title: string;
  priority: Priority;
  payload: T;
}

export function scoreTask<T>(task: TaskItem<T>): number {
  if (task.priority === Priority.High) {
    return 100;
  }
  if (task.priority === Priority.Medium) {
    return 50;
  }
  return 10;
}

export function sumRange(start: number, end: number): number {
  let total = 0;
  for (let i = start; i <= end; i += 1) {
    total += i;
  }
  return total;
}
