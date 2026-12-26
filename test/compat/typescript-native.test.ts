import { describe, test, expect } from 'edge:test';
import { Priority, scoreTask, sumRange, type TaskItem } from '../fixtures/math-helper.ts';

describe('Native Node 22 TypeScript Support (Zero External Transpiler)', () => {
  test('executes TypeScript interfaces, generics, and enums directly in V8 isolates', () => {
    const item: TaskItem<{ region: string }> = {
      id: 7,
      title: 'Deploy edge test isolate',
      priority: Priority.High,
      payload: { region: 'sjc' },
    };

    expect(scoreTask(item)).toBe(100);
    expect(scoreTask({ ...item, priority: Priority.Medium })).toBe(50);
    expect(scoreTask({ ...item, priority: Priority.Low })).toBe(10);
    expect(sumRange(1, 10)).toBe(55);
  });
});
