// Shared mutable singleton used to verify per-context module graph isolation.
export const state = {
  counter: 0,
  tags: [],
};

export function increment(by = 1) {
  state.counter += by;
  return state.counter;
}

export function addTag(tag) {
  state.tags.push(tag);
  return state.tags.slice();
}
