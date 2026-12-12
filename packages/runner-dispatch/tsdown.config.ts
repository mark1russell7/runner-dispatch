import { defineConfig } from "tsdown";

// The build for npm: ES modules in build/, with their declarations. cli/job-started.js, cli/start-runner.js and
// cli/idle-stop.js are the programs of a machine, with the shebang of the source. cli/build-template.js builds the
// template on a node of Proxmox VE. The workspace runs the source (main is src/index.ts).
export default defineConfig({
  entry: ["src/index.ts", "src/github.ts", "src/folder.ts", "src/proxmox.ts", "src/proxmox-client.ts", "src/testing.ts", "src/template.ts", "src/cli/job-started.ts", "src/cli/start-runner.ts", "src/cli/idle-stop.ts", "src/cli/build-template.ts"],
  outDir: "build",
  format: "esm",
  platform: "node",
  fixedExtension: false,
  sourcemap: true,
  dts: true,
  publint: true,
});
