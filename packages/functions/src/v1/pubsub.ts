// functions.pubsub (v1): schedule(expr).timeZone(tz).onRun(context => ...). Topics are not available on Cinder.

import { onSchedule } from "@cinderdb/triggers";
import { projectId, unsupported } from "../definitions";
import type { EventContext } from "../auth-triggers";
import type { BuilderOptions } from "./options";

export class ScheduleBuilder {
  constructor(
    private readonly o: BuilderOptions,
    private readonly expr: string,
    private readonly tz?: string
  ) {}

  timeZone(tz: string): ScheduleBuilder {
    return new ScheduleBuilder(this.o, this.expr, tz);
  }

  /** Accepted; a failed slot is not retried (as Cloud Scheduler without a retry config). */
  retryConfig(_config: Record<string, unknown>): ScheduleBuilder {
    return this;
  }

  onRun(handler: (context: EventContext) => unknown) {
    return onSchedule({ schedule: this.expr, timeZone: this.tz, timeoutSeconds: this.o.timeoutSeconds }, (ev) =>
      handler({
        eventId: `${ev.jobName}-${ev.scheduleTime}`,
        timestamp: ev.scheduleTime,
        eventType: "google.pubsub.topic.publish",
        resource: { service: "pubsub.googleapis.com", name: `projects/${projectId()}/topics/firebase-schedule-${ev.jobName}` },
        params: {},
      })
    );
  }
}

export function _pubsub(o: BuilderOptions) {
  return {
    schedule: (expr: string) => new ScheduleBuilder(o, expr),
    topic: (_name: string) => ({
      onPublish: (_h: unknown) => unsupported("functions.pubsub.topic().onPublish", "Pub/Sub topic triggers are not available on Cinder"),
    }),
  };
}

const d = _pubsub({});
export const schedule = d.schedule;
export const topic = d.topic;
