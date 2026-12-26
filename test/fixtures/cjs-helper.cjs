let calls = 0;

function multiply(a, b) {
  calls += 1;
  return a * b;
}

function getCallCount() {
  return calls;
}

module.exports = { multiply, getCallCount };
