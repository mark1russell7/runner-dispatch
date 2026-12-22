import { describe, expect, it } from "vitest";
import { checkPrivileges, privilegeNeeds, templateNeeds, type PrivilegeOptions } from "./proxmox-client.ts";
import { FAKE_POOL_PRIVILEGES, fakeProxmox, type FakeProxmoxOptions } from "./testing.ts";

const SIGNAL = { aborted: false };
const POOL = "/pool/runners";
const TEMPLATE = "/vms/9000";
const OPTIONS: PrivilegeOptions = { pool: "runners", sizes: { small: { node: "pve1", template: 9000, cores: 2, memory: 2048 }, large: { node: "pve1", template: 9000 } } };

const held = (privileges: readonly string[], value: 0 | 1 = 1): Readonly<Record<string, 0 | 1>> => Object.fromEntries(privileges.map((each) => [each, value]));
const without = (...names: string[]): readonly string[] => FAKE_POOL_PRIVILEGES.filter((each) => !names.includes(each));
const fakeOf = (permissions?: FakeProxmoxOptions["permissions"]) =>
  fakeProxmox({ pool: "runners", templates: [{ vmid: 9000, node: "pve1" }], ...(permissions === undefined ? {} : { permissions }) });
const STORAGE = "/storage/local-lvm";
const BRIDGE = "/sdn/zones/localnetwork/vmbr0";
const CONFIG = { method: "GET", path: "/nodes/pve1/qemu/9000/config", parameters: {} };
const templates = { [TEMPLATE]: held(["VM.Audit", "VM.Clone"]), [STORAGE]: held(["Datastore.AllocateSpace"]), [BRIDGE]: held(["SDN.Use"]) };

describe("checkPrivileges", () => {
  it("passes a token with each privilege, with one read for each path and no change", async () => {
    const fake = fakeOf();
    expect(await checkPrivileges(fake.api, { ...OPTIONS, macPrefix: "02:72:64" }, SIGNAL)).toEqual({ pass: true, problems: [] });
    const read = (path: string) => ({ method: "GET", path: "/access/permissions", parameters: { path } });
    expect(fake.requests).toEqual([read(POOL), read(TEMPLATE), CONFIG, read(STORAGE), read(BRIDGE)]);
  });

  it("refuses a token with no privilege on the storage of the template or on its bridge", async () => {
    const given = { [POOL]: held(FAKE_POOL_PRIVILEGES), ...templates };
    const cases: [string, string][] = [
      [STORAGE, `The token does not have the privilege Datastore.AllocateSpace on ${STORAGE}. The provider makes the disk of each machine with it.`],
      [BRIDGE, `The token does not have the privilege SDN.Use on ${BRIDGE}. The provider connects each machine to the bridge with it.`],
    ];
    for (const [path, problem] of cases) {
      expect(await checkPrivileges(fakeOf({ ...given, [path]: {} }).api, OPTIONS, SIGNAL)).toEqual({ pass: false, problems: [problem] });
    }
  });

  it("gives a problem when Proxmox VE does not give the configuration of a template", async () => {
    const fake = fakeOf();
    fake.answerNext((request) => request.path === CONFIG.path, { status: 500, message: "no such VM", data: null });
    expect(await checkPrivileges(fake.api, OPTIONS, SIGNAL)).toEqual({
      pass: false,
      problems: ['Proxmox VE did not give the configuration of the template 9000: the status 500, "no such VM".'],
    });
  });

  it("reads the storage of each disk and the bridge of each network device, with no need for a CD-ROM drive or a bridge of another zone", () => {
    const config = {
      cores: 2,
      boot: "order=scsi0",
      scsi0: "fast:base-9000-disk-0,size=8G",
      virtio1: "file=slow:base-9000-disk-1,size=8G",
      efidisk0: "fast:base-9000-disk-2,size=4M",
      ide2: "iso:iso/debian.iso,media=cdrom",
      ide3: "none,media=cdrom",
      net0: "virtio=BC:24:11:00:00:01,bridge=vmbr0,tag=20",
      net1: "virtio=BC:24:11:00:00:02,bridge=vmbr1",
      net2: "virtio=BC:24:11:00:00:03,bridge=labnet",
    };
    expect(templateNeeds(config).map((need) => [need.path, ...need.anyOf])).toEqual([
      ["/storage/fast", "Datastore.AllocateSpace"],
      ["/storage/slow", "Datastore.AllocateSpace"],
      ["/sdn/zones/localnetwork/vmbr0/20", "SDN.Use"],
      ["/sdn/zones/localnetwork/vmbr1", "SDN.Use"],
    ]);
    expect(templateNeeds({})).toEqual([]);
  });

  it("refuses the field macPrefix when the token has no VM.Config.Network, and passes the same token without the field", async () => {
    const { api } = fakeOf({ [POOL]: held(without("VM.Config.Network")), ...templates });
    expect(await checkPrivileges(api, { ...OPTIONS, macPrefix: "02:72:64" }, SIGNAL)).toEqual({
      pass: false,
      problems: [`The token does not have the privilege VM.Config.Network on ${POOL}. The provider sets the MAC address of the field macPrefix with it.`],
    });
    expect((await checkPrivileges(api, OPTIONS, SIGNAL)).pass).toBe(true);
    expect((await checkPrivileges(api, { ...OPTIONS, macPrefix: null }, SIGNAL)).pass).toBe(true);
  });

  it("gives a problem for each privilege that is missing, one at a time", async () => {
    const options = { ...OPTIONS, macPrefix: "02:72:64" };
    for (const name of FAKE_POOL_PRIVILEGES) {
      const { problems } = await checkPrivileges(fakeOf({ [POOL]: held(without(name)), ...templates }).api, options, SIGNAL);
      expect(problems, name).toHaveLength(1);
      expect(problems[0]).toContain(name);
    }
    const none = await checkPrivileges(fakeOf({}).api, options, SIGNAL);
    expect(none.problems).toHaveLength(privilegeNeeds(options).length);
  });

  it("takes VM.Monitor of Proxmox VE 8 in place of the two privileges of the guest agent", async () => {
    const pool = [...without("VM.GuestAgent.Audit", "VM.GuestAgent.FileWrite"), "VM.Monitor"];
    expect((await checkPrivileges(fakeOf({ [POOL]: held(pool), ...templates }).api, OPTIONS, SIGNAL)).pass).toBe(true);
  });

  it("takes a privilege with the value 0: the value tells only if a path below gets the privilege", async () => {
    const { api } = fakeOf({ [POOL]: held(FAKE_POOL_PRIVILEGES, 0), ...templates, [TEMPLATE]: held(["VM.Audit", "VM.Clone"], 0) });
    expect((await checkPrivileges(api, OPTIONS, SIGNAL)).pass).toBe(true);
  });

  it("needs the cores and the memory only when a size sets them", async () => {
    const { api } = fakeOf({ [POOL]: held(without("VM.Config.CPU", "VM.Config.Memory")), ...templates });
    expect((await checkPrivileges(api, OPTIONS, SIGNAL)).problems).toHaveLength(2);
    expect((await checkPrivileges(api, { pool: "runners", sizes: { large: { node: "pve1", template: 9000 } } }, SIGNAL)).pass).toBe(true);
  });

  // A refresh deletes the older template of a pair, and Proxmox VE deletes the grants of a VM with the VM.
  describe("with a pair of templates", () => {
    const PAIR: PrivilegeOptions = { pool: "runners", sizes: { small: { node: "pve1", template: 9000, secondTemplate: 9001 } } };
    const ABSENT = ["VM.Audit on /vms/9001. The provider reads", "VM.Clone on /vms/9001. The provider clones"].map((text) => `The token does not have the privilege ${text} the template with it.`);
    const given = { [POOL]: held(FAKE_POOL_PRIVILEGES), ...templates };

    it("passes with a warning when one of the two is not there", async () => {
      expect(await checkPrivileges(fakeOf(given).api, PAIR, SIGNAL)).toEqual({ pass: true, problems: [], warnings: ABSENT });
      const turned: PrivilegeOptions = { pool: "runners", sizes: { small: { node: "pve1", template: 9001, secondTemplate: 9000 } } };
      expect(await checkPrivileges(fakeOf(given).api, turned, SIGNAL)).toEqual({ pass: true, problems: [], warnings: ABSENT });
    });

    it("passes with a warning when a grant stays and the template goes", async () => {
      const fake = fakeOf({ ...given, "/vms/9001": held(["VM.Audit", "VM.Clone"]) });
      const { pass, warnings } = await checkPrivileges(fake.api, PAIR, SIGNAL);
      expect(pass).toBe(true);
      expect(warnings).toEqual([expect.stringMatching(/^Proxmox VE did not give the configuration of the template 9001: the status \d+/)]);
    });

    it("gives the problems of the two when the token can use none of them", async () => {
      const { [TEMPLATE]: _none, ...rest } = given;
      const answer = await checkPrivileges(fakeOf(rest).api, PAIR, SIGNAL);
      expect(answer).toEqual({ pass: false, problems: [...ABSENT.map((text) => text.replace("9001", "9000")), ...ABSENT] });
    });

    it("needs a template of the pair that is the only template of one more size", async () => {
      const sizes = { ...PAIR.sizes, large: { node: "pve1", template: 9001 } };
      expect(await checkPrivileges(fakeOf(given).api, { pool: "runners", sizes }, SIGNAL)).toEqual({ pass: false, problems: ABSENT });
    });

    it("still needs the storage of the template that stays", async () => {
      expect(await checkPrivileges(fakeOf({ ...given, [STORAGE]: {} }).api, PAIR, SIGNAL)).toMatchObject({ pass: false, problems: [expect.stringContaining(STORAGE)] });
    });
  });

  it("gives a problem when Proxmox VE refuses the read", async () => {
    const fake = fakeOf();
    fake.answerNext((request) => request.parameters["path"] === TEMPLATE, { status: 401, message: "authentication failure", data: null });
    expect(await checkPrivileges(fake.api, OPTIONS, SIGNAL)).toEqual({
      pass: false,
      problems: [`Proxmox VE did not give the privileges of the token on ${TEMPLATE}: the status 401, "authentication failure".`],
    });
  });
});
