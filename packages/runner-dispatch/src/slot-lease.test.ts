import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { DISPATCH_CAPACITY_MAX } from "./settings.ts";
import { applyLeaseOrder, LEASE_PAST_STORES_MAX, openSlotLease, settleSlotLease, slotLeaseGrant, slotLeaseReport, type LeaseNumber, type LeaseOrder, type LeaseReport, type SlotLease } from "./slot-lease.ts";

const SLOT = 4096;
const order = (seq: number, slots: number, over: Partial<LeaseOrder> = {}): LeaseOrder => ({ box: "rd", attach: "life-1", number: { epoch: 1, seq }, limitMb: slots * SLOT, ...over });
const slotsOf = (lease: SlotLease): number => slotLeaseGrant(lease, SLOT).slots;

describe("the lease of the slots", () => {
  it("starts with the slots that its machines hold, and takes no new slot before an order", () => {
    const lease = openSlotLease("rd", "life-1", 2 * SLOT);
    expect(slotsOf(lease)).toBe(2);
    expect(slotLeaseReport(lease, 2 * SLOT)).toEqual({ box: "rd", attach: "life-1", kind: "attach", number: null, limitMb: 2 * SLOT, heldMb: 2 * SLOT });
  });

  it("keeps the limit at the held memory after a smaller order, until the machines end", () => {
    const three = applyLeaseOrder(openSlotLease("rd", "life-1", 0), order(1, 3), 0);
    expect(slotLeaseReport(three, 3 * SLOT)).toMatchObject({ kind: "settled", limitMb: 3 * SLOT });
    const less = applyLeaseOrder(three, order(2, 1), 3 * SLOT);
    expect([slotsOf(less), slotLeaseReport(less, 3 * SLOT)]).toMatchObject([1, { kind: "shrinking", limitMb: 3 * SLOT, number: { seq: 2 } }]);
    const later = settleSlotLease(less, 2 * SLOT);
    expect(slotLeaseReport(later, 2 * SLOT)).toMatchObject({ kind: "shrinking", limitMb: 2 * SLOT });
    // The limit does not go up again, also when more memory is in use.
    expect(settleSlotLease(later, 3 * SLOT)).toBe(later);
    expect(slotLeaseReport(settleSlotLease(later, 0), 0)).toMatchObject({ kind: "settled", limitMb: SLOT });
  });

  it("applies only a newer number for its own box and life", () => {
    const lease = applyLeaseOrder(openSlotLease("rd", "life-1", 0), order(5, 2), 0);
    for (const late of [order(5, 9), order(4, 9), order(9, 9, { number: { epoch: 0, seq: 9 } }), order(6, 9, { box: "other" }), order(6, 9, { attach: "life-0" })]) {
      expect(applyLeaseOrder(lease, late, 0)).toBe(lease);
    }
    expect(slotsOf(applyLeaseOrder(lease, order(1, 1, { number: { epoch: 2, seq: 1 } }), 0))).toBe(1);
  });

  it("follows a new store of the host with smaller numbers, and refuses the late orders of the store before it", () => {
    const at = (store: string, epoch: number, seq: number): LeaseNumber => ({ epoch, seq, store });
    const old = applyLeaseOrder(openSlotLease("rd", "life-1", 0), order(0, 4, { number: at("a", 7, 7) }), 0);
    const next = applyLeaseOrder(old, order(0, 2, { number: at("b", 1, 1) }), 0);
    expect([slotsOf(next), next.pastStores, slotLeaseGrant(next, SLOT).seq]).toEqual([2, ["a"], 2]);
    expect(applyLeaseOrder(next, order(0, 4, { number: at("a", 9, 9) }), 0)).toBe(next);
    let lease = next;
    for (let store = 0; store < LEASE_PAST_STORES_MAX + 5; store++) lease = applyLeaseOrder(lease, order(0, 1, { number: at(`s${String(store)}`, 1, 1) }), 0);
    expect(lease.pastStores).toHaveLength(LEASE_PAST_STORES_MAX);
  });

  it("gives only full slots, and no more than the largest capacity", () => {
    const lease = openSlotLease("rd", "life-1", 2.9 * SLOT);
    expect(slotsOf(lease)).toBe(2);
    expect(slotsOf(openSlotLease("rd", "life-1", (DISPATCH_CAPACITY_MAX + 5) * SLOT))).toBe(DISPATCH_CAPACITY_MAX);
  });

  it("refuses an amount or a name that is not one", () => {
    expect(() => openSlotLease("", "life-1", 0)).toThrow(RangeError);
    expect(() => openSlotLease("rd", "life-1", Number.NaN)).toThrow(RangeError);
    expect(() => applyLeaseOrder(openSlotLease("rd", "life-1", 0), order(1, -1), 0)).toThrow(RangeError);
    expect(() => slotLeaseGrant(openSlotLease("rd", "life-1", 0), 0)).toThrow(RangeError);
  });

  it("never holds more than its host counts, with lost, doubled and late messages and with restarts", async () => {
    const step = fc.oneof(
      fc.record({ do: fc.constant("limit" as const), slots: fc.nat(6) }),
      fc.record({ do: fc.constant("report" as const) }),
      fc.record({ do: fc.constant("report-in" as const), at: fc.nat(5) }),
      fc.record({ do: fc.constant("order-in" as const), at: fc.nat(5) }),
      fc.record({ do: fc.constant("start" as const) }),
      fc.record({ do: fc.constant("end" as const) }),
      fc.record({ do: fc.constant("lost-state" as const) }),
    );
    await fc.assert(
      fc.property(fc.array(step, { maxLength: 60 }), (steps) => {
        // The model of the host counts a grow at the order, and a shrink only at a report with the last number.
        let host = { attach: "life-0", past: [] as string[], seq: 1, target: 6 * SLOT, counted: 6 * SLOT };
        let lives = 0;
        let held = 0;
        let lease = openSlotLease("rd", "life-0", 0);
        const reports: LeaseReport[] = [];
        const orders: LeaseOrder[] = [];
        for (const each of steps) {
          if (each.do === "limit") {
            host = { ...host, seq: host.seq + 1, target: each.slots * SLOT, counted: Math.max(host.counted, each.slots * SLOT) };
          } else if (each.do === "report") {
            lease = settleSlotLease(lease, held);
            reports.push(slotLeaseReport(lease, held));
          } else if (each.do === "report-in" && reports.length > 0) {
            // A report stays in the list, thus it can come late and two times.
            const report = reports[each.at % reports.length] as LeaseReport;
            if (report.attach !== host.attach) {
              if (host.past.includes(report.attach)) continue;
              host = { ...host, past: [...host.past, host.attach], attach: report.attach, seq: host.seq + 1, counted: Math.max(host.counted, report.limitMb) };
            } else if (report.number?.seq === host.seq) host = { ...host, counted: Math.max(host.target, Math.min(host.counted, report.limitMb)) };
            orders.push(order(host.seq, host.target / SLOT, { attach: host.attach }));
          } else if (each.do === "order-in" && orders.length > 0) {
            lease = applyLeaseOrder(lease, orders[each.at % orders.length] as LeaseOrder, held);
          } else if (each.do === "start" && held / SLOT < slotsOf(lease)) held += SLOT;
          else if (each.do === "end" && held > 0) held -= SLOT;
          else if (each.do === "lost-state") lease = openSlotLease("rd", `life-${String(++lives)}`, held);
          expect(held).toBeLessThanOrEqual(host.counted);
        }
      }),
      { numRuns: 500 },
    );
  });
});
