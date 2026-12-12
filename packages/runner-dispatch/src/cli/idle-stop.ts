#!/usr/bin/env node
// The idle-stop program of a machine. The timer runner-dispatch-idle.timer starts it, with no argument. It stops a
// machine that got no configuration. The lines go to the error output, which the journal of the machine keeps.
import { idleStop, MACHINE_LAYOUT, nodePorts } from "../machine.ts";

await idleStop(MACHINE_LAYOUT, nodePorts((line) => process.stderr.write(`idle-stop: ${line}\n`)));
