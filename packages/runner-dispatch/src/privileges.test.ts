import { describe, expect, it } from "vitest";
import { checkPrivileges, privilegeNeeds, type PrivilegeOptions } from "./proxmox-client.ts";
import { FAKE_POOL_PRIVILEGES, fakeProxmox, type FakeProxmoxOptions } from "./testing.ts";

const SIGNAL = { aborted: false };
const POOL = "/pool/runners";
const TEMPLATE = "/vms/9000";
const OPTIONS: PrivilegeOptions = { pool: "runners", sizes: { small: { node: "pve1", template: 9000, cores: 2, memory: 2048 }, large: { node: "pve1", template: 9000 } } };

const held = (privileges: readonly string[], value: 0 | 1 = 1): Readonly<Record<string, 0 | 1>> => Object.fromEntries(privileges.map((each) => [each, value]));
const without = (...names: string[]): readonly string[] => FAKE_POOL_PRIVILEGES.filter((each) => !names.includes(each));
const fakeOf = (permissions?: FakeProxmoxOptions["permissions"]) =>
  fakeProxmox({ pool: "runners", templates: [{ vmid: 9000, node: "pve1" }], ...(permissions === undefined ? {} : { permissions }) });
const templates = { [TEMPLATE]: held(["VM.Audit", "VM.Clone"]) };

describe("checkPrivileges", () => {
  it("passes a token with each privilege, with one read for each path and no change", async () => {
    const fake = fakeOf();
    expect(await checkPrivileges(fake.api, { ...OPTIONS, macPrefix: "02:72:64" }, SIGNAL)).toEqual({ pass: true, problems: [] });
    expect(fake.requests).toEqual([POOL, TEMPLATE].map((path) => ({ method: "GET", path: "/access/permissions", parameters: { path } })));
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
    const { api } = fakeOf({ [POOL]: held(FAKE_POOL_PRIVILEGES, 0), [TEMPLATE]: held(["VM.Audit", "VM.Clone"], 0) });
    expect((await checkPrivileges(api, OPTIONS, SIGNAL)).pass).toBe(true);
  });

  it("needs the cores and the memory only when a size sets them", async () => {
    const { api } = fakeOf({ [POOL]: held(without("VM.Config.CPU", "VM.Config.Memory")), ...templates });
    expect((await checkPrivileges(api, OPTIONS, SIGNAL)).problems).toHaveLength(2);
    expect((await checkPrivileges(api, { pool: "runners", sizes: { large: { node: "pve1", template: 9000 } } }, SIGNAL)).pass).toBe(true);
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
