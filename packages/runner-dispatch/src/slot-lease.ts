/**
 * The lease of the slots of a dispatcher: its part of the memory of a host. The daemon of that host gives it as a live grant.
 *
 * The dispatcher reports the memory that its machines hold. The answer of the host can have an order: a new limit with a number.
 * The host uses the memory of a slot again only after a report with this number and with the lower limit.
 *
 * - The first report of a life has the held memory as its limit. Thus the dispatcher takes no new slot before the first order.
 * - Only an order with a newer number applies. A late order, a copy, and an order for an earlier life change nothing.
 * - After a smaller limit, each machine goes on to the end of its work. The limit comes down with the held memory. No machine starts above the target.
 * - A dispatcher that gets no answer keeps its last limit. It uses its slots and takes no more.
 *
 * The functions of this module have no clock and no effect.
 */
import { DISPATCH_CAPACITY_MAX } from "./settings.ts";
import type { SlotGrant } from "./slots.ts";

/** This constant is the most replaced stores of a host that a lease keeps. */
export const LEASE_PAST_STORES_MAX = 32;

/** This record is the number of an order. The epoch is before the sequence. */
export interface LeaseNumber {
  /** This field is the epoch of the host: it goes up at each start of the host. */
  readonly epoch: number;
  /** This field is the sequence number of the order in its epoch. */
  readonly seq: number;
  /** This optional field is the id of the store of the host. A new or a restored store has a new id, and its numbers can be smaller. */
  readonly store?: string;
}

/** This record is an order of the host: a new limit of the memory of one box. */
export interface LeaseOrder {
  /** This field is the name of the box. */
  readonly box: string;
  /** This field is the attach name of the life of the box that the order is for. */
  readonly attach: string;
  /** This field is the number of the order. */
  readonly number: LeaseNumber;
  /** This field is the new limit, in MiB. */
  readonly limitMb: number;
}

/** This record is the state of a lease. The dispatcher keeps it across a restart, thus a restart in a silence loses no slot. */
export interface SlotLease {
  /** This field is the name of the dispatcher at the host. The host names each holder of its memory a box. */
  readonly box: string;
  /** This field is the name of this life of the box. A dispatcher that lost its state takes a new name. */
  readonly attach: string;
  /** This field is the number of the last order that applied. It is `null` before the first order. */
  readonly number: LeaseNumber | null;
  /** This list has the id of each replaced store of the host, the oldest first. A late order of them does not apply. */
  readonly pastStores: readonly string[];
  /** This field is the limit of the last order, in MiB. No new machine makes the held memory larger than this value. */
  readonly targetMb: number;
  /** This field is the most memory that the machines can hold at this time, in MiB. It is above the target only while the slots come back. */
  readonly limitMb: number;
  /** This field is the count of the orders that applied in this life. */
  readonly orders: number;
}

/** This record is the report of a lease to its host. */
export interface LeaseReport {
  readonly box: string;
  readonly attach: string;
  /** This field is `attach` before the first order, `shrinking` while the limit is above the target, and `settled` in each other case. */
  readonly kind: "attach" | "shrinking" | "settled";
  readonly number: LeaseNumber | null;
  readonly limitMb: number;
  /** This field is the memory of the machines at this time, in MiB. */
  readonly heldMb: number;
}

/** This function throws for an amount of memory that is not a finite number of 0 or more. */
const amount = (value: number): number => {
  if (!Number.isFinite(value) || value < 0) throw new RangeError("An amount of memory of a lease is a finite number of 0 or more.");
  return value;
};

/** This function gives the limit: it comes down to the target with the held memory, and it does not go up. */
const lowered = (targetMb: number, limitMb: number, heldMb: number): number => Math.max(targetMb, Math.min(limitMb, amount(heldMb)));

/**
 * This function opens a lease for a dispatcher with no state. The held memory is the limit, thus the dispatcher takes no new slot.
 *
 * @param box - The name of the dispatcher at the host
 * @param attach - The new name of this life
 * @param heldMb - The memory of the machines, in MiB
 * @returns The lease
 */
export function openSlotLease(box: string, attach: string, heldMb: number): SlotLease {
  if (box === "" || attach === "") throw new RangeError("A lease has the name of its box and the name of its life.");
  return { box, attach, number: null, pastStores: [], targetMb: amount(heldMb), limitMb: heldMb, orders: 0 };
}

/**
 * This function brings the limit of a lease down to the held memory. It gives the same lease when nothing changes.
 *
 * @param lease - The lease
 * @param heldMb - The memory of the machines, in MiB
 * @returns The lease with its limit at this time
 */
export function settleSlotLease(lease: SlotLease, heldMb: number): SlotLease {
  const limitMb = lowered(lease.targetMb, lease.limitMb, heldMb);
  return limitMb === lease.limitMb ? lease : { ...lease, limitMb };
}

/** This function tells if two numbers come from two different stores. */
const otherStore = (a: LeaseNumber, b: LeaseNumber): boolean => a.store !== undefined && b.store !== undefined && a.store !== b.store;

/** This function tells if a number is newer than the last number of a lease. The numbers of two stores have no order: the first number of a new store is newer. */
const isNewer = ({ number: last, pastStores }: SlotLease, next: LeaseNumber): boolean => {
  if (next.store !== undefined && pastStores.includes(next.store)) return false;
  if (last === null || otherStore(last, next) || (last.store === undefined && next.store !== undefined)) return true;
  return next.epoch > last.epoch || (next.epoch === last.epoch && next.seq > last.seq);
};

/**
 * This function applies an order of the host to a lease. An order that is not newer, or that is for a different box or life, gives the same lease.
 *
 * @param lease - The lease
 * @param order - The order
 * @param heldMb - The memory of the machines, in MiB
 * @returns The lease after the order
 */
export function applyLeaseOrder(lease: SlotLease, order: LeaseOrder, heldMb: number): SlotLease {
  amount(order.limitMb);
  if (order.box !== lease.box || order.attach !== lease.attach || !isNewer(lease, order.number)) return lease;
  const { epoch, seq, store } = order.number;
  const replaced = lease.number !== null && otherStore(lease.number, order.number) ? lease.number.store : undefined;
  return {
    ...lease,
    number: { epoch, seq, ...(store === undefined ? {} : { store }) },
    pastStores: replaced === undefined ? lease.pastStores : [...lease.pastStores, replaced].slice(-LEASE_PAST_STORES_MAX),
    targetMb: order.limitMb,
    limitMb: lowered(order.limitMb, lease.limitMb, heldMb),
    orders: lease.orders + 1,
  };
}

/**
 * This function gives the report of a lease.
 *
 * @param lease - The lease
 * @param heldMb - The memory of the machines, in MiB
 * @returns The report
 */
export function slotLeaseReport(lease: SlotLease, heldMb: number): LeaseReport {
  const kind = lease.number === null ? "attach" : lease.limitMb > lease.targetMb ? "shrinking" : "settled";
  return { box: lease.box, attach: lease.attach, kind, number: lease.number, limitMb: lease.limitMb, heldMb: amount(heldMb) };
}

/**
 * This function gives the slots of a lease: the count of the machines that fit in the target.
 * The sequence number is the count of the orders. The numbers of a restored host can be smaller, and this count only goes up.
 *
 * @param lease - The lease
 * @param slotMb - The memory of one slot, in MiB
 * @returns The grant for the dispatcher
 */
export function slotLeaseGrant(lease: SlotLease, slotMb: number): SlotGrant {
  if (!Number.isFinite(slotMb) || slotMb <= 0) throw new RangeError("The memory of a slot is a number above 0.");
  return { epoch: 0, seq: lease.orders, slots: Math.min(DISPATCH_CAPACITY_MAX, Math.floor(lease.targetMb / slotMb)) };
}
