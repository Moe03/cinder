// onInit(callback): runs once, after the functions module loaded and before the host serves its first request or
// event (firebase-functions runs it before the first invocation).

const callbacks: Array<() => unknown> = [];

export function onInit(callback: () => unknown): void {
  callbacks.push(callback);
}

/** Runs and clears the registered callbacks (the host calls it once). */
export async function runInitCallbacks(): Promise<void> {
  const list = callbacks.splice(0);
  for (const cb of list) await cb();
}
