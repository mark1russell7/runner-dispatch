/**
 * The push of the alarms of a dispatcher to a person, through the procedure `notify.send` of `@procedures/notify`.
 *
 * A push goes out when an alarm starts. A push that fails goes out again after `PUSH_RETRY_MS`, while the alarm is on.
 * Each call of the procedure has a span, and each failure has an error record of `@mark1russell7/otel-ts`.
 * No span, record or problem has the topic.
 */
import { diagnostics } from "@mark1russell7/otel-ts/log";
import type { AlarmChange, AlarmKind, AlarmNote } from "@mark1russell7/runner-dispatch";
import { callerOf, tracingInterceptor, type AnyProcedure } from "@procedures/client";
import { notifySendProcedure } from "@procedures/notify";
import { METER_NAME } from "./telemetry.ts";

/** This constant is the shortest time from a try of a push to the next try of the same alarm, in milliseconds. */
export const PUSH_RETRY_MS = 60_000;

/** This constant is the longest time of one push, in milliseconds. */
export const PUSH_TIMEOUT_MS = 10_000;

/** This record has the options of the push of the alarms. */
export interface AlarmPushOptions {
  /** This field is the topic of ntfy. It is a secret: a person who knows it can read each message. */
  readonly topic: string;
  /** This field is the URL of the ntfy server, or `null` for the public server. */
  readonly server: string | null;
  /** This field is the prefix of the dispatcher. It tells two dispatchers apart in the title. */
  readonly prefix: string;
  /** This function gets the text of each push that failed. */
  readonly onFailure: (text: string) => void;
}

/** This type is the sender of the alarms. */
export interface AlarmPush {
  /**
   * This method reads the alarms of one pass, and it starts each push that is due. It does not wait for a push.
   *
   * @param note - The result of `noteAlarms` for the pass
   * @param at - The time of the pass, in milliseconds
   */
  note(note: AlarmNote, at: number): void;
  /** This method waits until each push that started has its end. */
  settled(): Promise<void>;
}

/** This record is a push that no server took yet. */
interface Due {
  readonly change: AlarmChange;
  /** This field is the time of the next try, in milliseconds. */
  from: number;
}

/**
 * This function makes the sender of the alarms of a dispatcher.
 *
 * @param options - The topic, the server, the prefix and the reader of the failures
 * @returns The sender
 */
export function createAlarmPush(options: AlarmPushOptions): AlarmPush {
  // `@procedures/notify` pins its own copy of `@procedures/client`. The procedure is the same at run time, but the two copies are two types.
  const call = callerOf({ name: "notify", procedures: [notifySendProcedure as unknown as AnyProcedure] });
  const interceptors = [tracingInterceptor({ onSpan: () => {} })];
  const diagnostic = diagnostics(METER_NAME);
  const due = new Map<AlarmKind, Due>();
  const running = new Map<AlarmKind, Promise<void>>();

  const send = async (kind: AlarmKind, entry: Due): Promise<void> => {
    const input = {
      topic: options.topic,
      title: `runner-dispatch ${options.prefix}: ${kind}`,
      message: entry.change.text,
      priority: "high",
      tags: ["warning"],
      timeoutMs: PUSH_TIMEOUT_MS,
      ...(options.server === null ? {} : { server: options.server }),
    };
    try {
      await call(["notify", "send"], input, { interceptors });
      if (due.get(kind) === entry) due.delete(kind);
    } catch (error) {
      // The cause of the error can have the URL with the topic. Thus only the message goes on.
      const reason = error instanceof Error ? error.message : String(error);
      const text = `The push of the alarm ${kind} failed: ${reason}`;
      diagnostic.error(text, new Error(reason), { "runner_dispatch.alarm.kind": kind });
      options.onFailure(text);
    }
  };

  return {
    note(note, at) {
      for (const change of note.changes) {
        if (change.on) due.set(change.kind, { change, from: at });
        else due.delete(change.kind);
      }
      for (const [kind, entry] of due) {
        if (running.has(kind) || at < entry.from) continue;
        entry.from = at + PUSH_RETRY_MS;
        running.set(
          kind,
          send(kind, entry).finally(() => running.delete(kind)),
        );
      }
    },
    async settled() {
      await Promise.all(running.values());
    },
  };
}
