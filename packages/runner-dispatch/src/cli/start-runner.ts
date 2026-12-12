#!/usr/bin/env node
// The start-runner program of a machine. The service runner-dispatch.service starts it as root, with no argument,
// when the dispatcher writes the configuration. It starts the one job of the machine, and then stops the machine.
// The lines go to the error output, which the journal of the machine keeps.
import { MACHINE_LAYOUT, startRunner } from "../machine.ts";
import { nodePorts } from "./node-ports.ts";

const ports = nodePorts((line) => process.stderr.write(`start-runner: ${line}\n`));
process.exitCode = await startRunner(MACHINE_LAYOUT, ports);
