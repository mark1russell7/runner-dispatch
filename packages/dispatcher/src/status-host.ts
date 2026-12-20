/**
 * The read-only HTTP host of the procedures of the dispatcher. A reader outside the process uses `dispatcher.status`
 * and `dispatcher.alarms` through it.
 *
 * - The host is a procedures host of `@procedures/peer`. The service of the dispatcher declares its server and its listener.
 * - The host serves only the procedures of the module that it gets. Each of them changes nothing.
 * - The HTTP face takes only the procedures with no writes, and the policy is read-only.
 * - The default address is the loopback address. Bind a private interface only. Do not bind each interface.
 * - The baggage of a call goes into the context only from a caller on the loopback address.
 * - Each call gets a span and the metrics of the host through the one OpenTelemetry context of the process.
 * - The log lines of the host go to the diagnostics of the dispatcher, not to the console.
 */
import { diagnostics, type DiagnosticAttributes } from "@mark1russell7/otel-ts/log";
import { createRegistry, hostPolicy, ms, type Logger, type ProcedureModule, type ServerRequest } from "@procedures/client";
import { createProcedureHost, LOCAL_LISTENER_KNOBS, type ProcedureHost } from "@procedures/peer";
import { METER_NAME } from "./telemetry.ts";

/** This constant is the name of the host. Its listener is the part `status.listen.http` of the service. */
export const STATUS_HOST = "status";

/** This constant is the base path of the HTTP face. A reader gives `http://<host>:<port>/api` as the base URL. */
export const STATUS_BASE_PATH = "/api";

/** This constant is the default address of the listener: the loopback address. */
export const STATUS_DEFAULT_HOST = "127.0.0.1";

/** This constant is the time limit of each call, in milliseconds. */
export const STATUS_CALL_LIMIT_MS = 5_000;

/** These are the options of `statusHost`. */
export interface StatusHostOptions {
  /** This field is the procedure module of the dispatcher, from `dispatcherModule`. Each procedure of it must change nothing. */
  readonly module: ProcedureModule;
  /** This field is the address of the listener. The default is the loopback address. */
  readonly host?: string | undefined;
  /** This field is the port of the listener. The port 0 takes a free port, and `host.info.endpoints()` gives it. */
  readonly port: number;
  /** This logger gets the log lines of the host. The default writes to the diagnostics of the dispatcher. */
  readonly logger?: Logger | undefined;
}

/** This function tells if an address is a loopback address of IPv4 or IPv6. */
export const isLoopback = (address: string | undefined): boolean => {
  if (address === undefined) return false;
  const plain = address.replace(/^::ffff:/u, "");
  return plain === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/u.test(plain);
};

/** This function tells if the baggage of a request comes from a caller on the loopback address. */
const loopbackCaller = (request: ServerRequest<unknown>): boolean => isLoopback(request.credentials?.connection?.remoteAddress);

/** This function keeps the fields of a log line that an attribute can hold: texts, numbers and true or false. */
const attributesOf = (fields: Readonly<Record<string, unknown>>): DiagnosticAttributes =>
  Object.fromEntries(Object.entries(fields).filter((entry): entry is [string, string | number | boolean] => ["string", "number", "boolean"].includes(typeof entry[1])));

/**
 * This function gives a logger that writes each line to the diagnostics of the dispatcher. Each record has the trace
 * context of the active span. A line of the level `error` gives an error record with its field `error`.
 *
 * @param name - The name of the scope of the logger. The default is the name of the meter of the dispatcher.
 * @returns The logger
 */
export function diagnosticLogger(name: string = METER_NAME): Logger {
  const diagnostic = diagnostics(name);
  return {
    log: (level, message, fields) => {
      if (level === "error") diagnostic.error(message, fields["error"], attributesOf(fields));
      else diagnostic[level](message, attributesOf(fields));
    },
  };
}

/**
 * This function gives the read-only HTTP host of the procedures of a dispatcher. It starts nothing: the service of the
 * dispatcher declares its parts (`host.declare(builder)`), and `run()` starts the listener.
 *
 * @param options - The module, the address and the port
 * @returns The procedures host
 * @throws RangeError when a procedure of the module declares a write
 */
export function statusHost(options: StatusHostOptions): ProcedureHost {
  const writers = options.module.procedures.filter((procedure) => (procedure.metadata?.effects?.writes ?? ["unknown"]).length > 0);
  if (writers.length > 0) throw new RangeError(`The status host serves only procedures with no writes: ${writers.map((procedure) => procedure.path.join(".")).join(", ")}.`);
  const keys = options.module.procedures.map((procedure) => procedure.path.join("."));
  return createProcedureHost({
    name: STATUS_HOST,
    registry: createRegistry(options.module),
    policy: hostPolicy({
      expose: keys,
      readOnly: true,
      strictCalls: true,
      timeout: ms(STATUS_CALL_LIMIT_MS),
      trustBaggage: loopbackCaller,
    }),
    faces: { http: { basePath: STATUS_BASE_PATH, expose: keys, narrowing: { effects: { writes: [] } } } },
    listen: [{ name: "http", host: options.host ?? STATUS_DEFAULT_HOST, port: options.port, faces: ["http"], knobs: LOCAL_LISTENER_KNOBS }],
    // The probes of the service are on the probe server of the program. This listener gives no probe.
    probes: false,
    logger: options.logger ?? diagnosticLogger(),
  });
}
