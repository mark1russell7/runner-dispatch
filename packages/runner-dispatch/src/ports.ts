import type { CheckSettings } from "./check.ts";
import type { JobRecord, MachineRecord, RunKey, RunRecord } from "./records.ts";

/**
 * This type is the signal that stops a request. The dispatcher reads only the field `aborted`.
 * An `AbortSignal` of the platform has this shape. The dispatcher gives the signal of its caller to each port, with no change.
 */
export interface StopSignal {
  /** This field is `true` after the caller stopped the pass. */
  readonly aborted: boolean;
}

/**
 * This type is the status of a job, as the source shows it.
 * `queued` tells that the job waits for a runner. A job that waits for an approval is not `queued`.
 */
export type JobStatus = "queued" | "in_progress" | "completed";

/** This record is one job of a run, with its status. */
export interface SourceJob extends JobRecord {
  /** This field is the status of the job. */
  readonly status: JobStatus;
  /** This field is the name of the runner that has the job. It is `null` when no runner has it. */
  readonly runner: string | null;
  /** This optional field is the name of the job in its workflow, for example `test`. */
  readonly name?: string;
}

/**
 * This type is the state of the pull request of a run, as the source shows it.
 * `closed` tells that no open request has the branch of the run: the request is merged or closed.
 */
export type RequestState = "open" | "closed";

/** This record is one run that is not completed, with its jobs. */
export interface SourceRun {
  /** This field is the record that the source keeps of the run. */
  readonly run: RunRecord;
  /** This list has each job of this try of the run. With `partial`, a job can be missing. */
  readonly jobs: readonly SourceJob[];
  /**
   * This optional field is `true` when the list of the jobs did not agree with its count. Then a job can be missing from `jobs`.
   * The dispatcher ends no machine from such a list, and the measures end no record of a job from it.
   */
  readonly partial?: boolean;
  /**
   * This optional field is the state of the pull request of the run. It is absent for a run of a different event, and when the source does not know the state.
   * The dispatcher gives a run with the state `closed` no machine while other work waits. It does not cancel the run.
   */
  readonly request?: RequestState;
}

/** This record is one runner registration of a repository or of an organization. */
export interface SourceRunner {
  /** This field is the id of the registration. */
  readonly runnerId: number;
  /** This field is the name of the runner. */
  readonly name: string;
  /** This field is `true` when the runner is connected to the source. */
  readonly online: boolean;
  /** This field is `true` when the runner has a job. */
  readonly busy: boolean;
  /**
   * This optional list has the labels of the runner. The dispatcher reads the size of a registration of a peer from it.
   * It is absent when the source does not give the labels.
   */
  readonly labels?: readonly string[];
}

/** This record is what the source shows of one repository at one time. */
export interface RepositoryView {
  /** This list has each run of the repository that is not completed. */
  readonly runs: readonly SourceRun[];
  /** This list has each runner registration of the scope of the repository. */
  readonly runners: readonly SourceRunner[];
  /**
   * This field names the scope of the runner registrations, for example an organization. When it is absent, the scope is the repository.
   * Two views with the same scope show the same registrations. The dispatcher compares two scopes as texts.
   */
  readonly scope?: string;
}

/** This record is one repository of a pass, and the runs that the dispatcher names for it. */
export interface ViewRequest {
  readonly repository: string;
  readonly runs: readonly RunKey[];
}

/** This record is the answer for one repository of a pass: its view, or the error of its read. */
export type ViewAnswer = { readonly ok: true; readonly view: RepositoryView } | { readonly ok: false; readonly error: unknown };

/** This record is the request for a runner registration that does one job. */
export interface RunnerRequest {
  /** This field is the repository of the run of the runner, as `owner/name`. The source registers the runner in the scope of this repository. */
  readonly repository: string;
  /** This field is the name of the runner. */
  readonly name: string;
  /** This list has the labels of the runner. The runner has no other label. */
  readonly labels: readonly string[];
}

/** This record is a new runner registration. */
export interface RunnerRegistration {
  /** This field is the id of the registration. */
  readonly runnerId: number;
  /**
   * This field is the one-job configuration of the runner. It is a credential for one use.
   * The dispatcher gives it only to the provider. It does not write it to a report.
   */
  readonly configuration: string;
}

/**
 * This port is the source of the jobs, for example GitHub. Each method takes a signal that stops the request.
 * A method throws when it cannot give a complete answer.
 */
export interface JobSource<Signal extends StopSignal = StopSignal> {
  /**
   * This method gives the runs of a repository that are not completed, and its runner registrations.
   * The answer is exact for each run that the dispatcher names. A named run that is not in the answer is completed, or it is not there.
   * A run that the dispatcher does not name can be missing from one answer. Its jobs then wait for the next pass.
   */
  view(repository: string, runs: readonly RunKey[], signal: Signal): Promise<RepositoryView>;
  /**
   * This optional method gives the views of the repositories of one pass, with one answer for each request, in their order.
   * A source can share a read between the views. Then the views of one scope show one list of the registrations.
   * An answer with an error is the failure of one view. The method throws only when it has no answer for the requests.
   * The dispatcher uses this method when the source has it, and `view` for each repository when it does not.
   */
  views?(requests: readonly ViewRequest[], signal: Signal): Promise<readonly ViewAnswer[]>;
  /** This method makes a runner registration that does one job. */
  register(request: RunnerRequest, signal: Signal): Promise<RunnerRegistration>;
  /** This method removes a runner registration of the scope of a repository. It succeeds when the registration is not there. */
  remove(repository: string, runnerId: number, signal: Signal): Promise<void>;
}

/** This type is the status of a machine, as the provider shows it. */
export type MachineStatus = "making" | "operating" | "stopped";

/** This record is one read of the memory of a machine. */
export interface MachineMemory {
  /** This field is the memory in use in the guest at the read: `MemTotal` minus `MemAvailable` of `/proc/meminfo`, in MiB. */
  readonly guestMb: number;
}

/** This record is the network traffic of a machine since its start, as its host counts it. The counts include the traffic on the local network. */
export interface Traffic {
  /** This field is the count of the bytes that the machine got, for example its downloads. */
  readonly received: number;
  /** This field is the count of the bytes that the machine sent. */
  readonly sent: number;
}

/** This record is one machine of the provider, with its status. */
export interface ProviderMachine {
  /** This field is the record of the machine, as the dispatcher gave it. */
  readonly machine: MachineRecord;
  /** This field is the status of the machine. */
  readonly status: MachineStatus;
  /**
   * This optional field is the time from the start of the machine to its first IPv4 address, in seconds.
   * It is the time of the read that showed the address first, thus the address came at this time or before it.
   * It is `null` when each read showed no address. It is absent when the provider did not read the addresses of the machine.
   */
  readonly address?: number | null;
  /** This optional field is `true` for a machine that the provider made from a spare. The provider forgets it when its process starts again. */
  readonly spare?: true;
  /** This optional field is the memory of the machine at this list. A provider that did not read the memory does not give it. */
  readonly memory?: MachineMemory;
  /**
   * This optional field is the memory that the machine uses on its host at this list, in MiB. It includes the memory of the hypervisor process,
   * and the pages that the guest used one time and did not give back. It is absent when the host does not tell it.
   */
  readonly hostMb?: number;
  /** This optional field is the network traffic of the machine since its start. It is absent when the provider did not read it. */
  readonly traffic?: Traffic;
}

/** This record counts the spares of a provider. A spare is a machine that started before its job, and it has no job and no credential. */
export interface SpareCount {
  /** This field is the count of the spares that a request for a machine can take. */
  readonly ready: number;
  /** This field is the count of all the spares: also those that the provider makes or destroys. Each one uses the memory of its host. */
  readonly total: number;
}

/** This record is the request for a machine. */
export interface MachineRequest {
  /** This field is the record of the machine: its name, its size and its run. */
  readonly machine: MachineRecord;
  /** This field is the one-job configuration of the runner of the machine. */
  readonly configuration: string;
  /** This field has the settings of the check on the machine: the trust rules and the run. */
  readonly check: CheckSettings;
}

/**
 * This port is the provider of the machines, for example a hypervisor. Each method takes a signal that stops the request.
 * A method throws when the provider does not accept the request.
 */
export interface MachineProvider<Signal extends StopSignal = StopSignal> {
  /** This method asks for a machine. It ends when the provider accepts the request, before the machine operates. */
  make(request: MachineRequest, signal: Signal): Promise<void>;
  /** This method gives each machine of this dispatcher, also a machine that the provider makes or that stopped. */
  machines(signal: Signal): Promise<readonly ProviderMachine[]>;
  /** This method asks the provider to destroy a machine. It succeeds when the machine is not there. */
  destroy(name: string, signal: Signal): Promise<void>;
  /**
   * This optional method tells the provider how many spares of each size to keep. A size that the record does not name gets none.
   * The provider starts and destroys spares to get to the counts, and it gives the spares that are there. `make` takes a spare when one fits.
   * The dispatcher calls it at the end of each pass, and the counts are not more than its free slots. `machines` does not show a spare.
   */
  spares?(counts: Readonly<Record<string, number>>, signal: Signal): Promise<SpareCount>;
}
